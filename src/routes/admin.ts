import bcrypt from "bcryptjs";
import { Router } from "express";
import nodemailer from "nodemailer";
import { z } from "zod";
import { forgetUser, need } from "../auth.js";
import { PERMISSIONS, PERMISSION_KEYS, has } from "../permissions.js";
import { query } from "../db.js";
import { HttpError, Where, getSetting, idParam, parse } from "../lib.js";

// ───────────────────────── Dashboard ─────────────────────────
export const dashboardRouter = Router();

dashboardRouter.get("/", async (_req, res) => {
  const [status, money, monthly, upcoming, recent, lowStock, enquiries] = await Promise.all([
    query(`SELECT repair_status, count(*) AS n FROM jobsheets GROUP BY repair_status`),
    query(`SELECT
        (SELECT COALESCE(sum(total),0) FROM service_invoices WHERE created_at >= date_trunc('month', now())) AS service_month,
        (SELECT COALESCE(sum(total),0) FROM sales_invoices WHERE invoice_date >= date_trunc('month', now())) AS sales_month,
        (SELECT COALESCE(sum(total),0) FROM service_invoices WHERE created_at::date = CURRENT_DATE) AS service_today,
        (SELECT COALESCE(sum(total),0) FROM sales_invoices WHERE invoice_date = CURRENT_DATE) AS sales_today,
        (SELECT count(*) FROM jobsheets WHERE created_at::date = CURRENT_DATE) AS jobsheets_today,
        (SELECT count(*) FROM jobsheets WHERE created_at >= date_trunc('month', now())) AS jobsheets_month,
        (SELECT count(*) FROM jobsheets WHERE device_status = 1) AS not_delivered,
        (SELECT count(*) FROM jobsheets WHERE device_status = 2) AS delivered,
        (SELECT count(*) FROM jobsheets WHERE repair_status = 5 AND device_status = 1) AS ready_for_pickup,
        (SELECT count(*) FROM jobsheets WHERE device_status = 1 AND expected_delivery < CURRENT_DATE AND repair_status NOT IN (5,6,7,9)) AS overdue,
        (SELECT count(*) FROM jobsheets WHERE repair_status = 5 AND NOT invoiced) AS completed_not_invoiced,
        (SELECT COALESCE(sum(total),0) FROM service_invoices WHERE payment_status = 'pending') +
        (SELECT COALESCE(sum(total),0) FROM sales_invoices WHERE payment_status = 'pending') AS pending_payments,
        (SELECT count(*) FROM customers) AS customers`),
    query(`WITH months AS (
             SELECT generate_series(date_trunc('month', now()) - interval '11 months', date_trunc('month', now()), interval '1 month') AS m)
           SELECT to_char(m, 'Mon YY') AS label,
             (SELECT COALESCE(sum(total),0) FROM service_invoices WHERE date_trunc('month', created_at) = m) AS service,
             (SELECT COALESCE(sum(total),0) FROM sales_invoices WHERE date_trunc('month', invoice_date) = m) AS sales,
             (SELECT count(*) FROM jobsheets WHERE date_trunc('month', created_at) = m) AS jobsheets
           FROM months ORDER BY m`),
    query(`SELECT id, jobsheet_no, customer_name, phone, brand, model, repair_status, expected_delivery
           FROM jobsheets WHERE device_status = 1 AND repair_status NOT IN (5,6,7,9) AND expected_delivery IS NOT NULL
           ORDER BY expected_delivery LIMIT 8`),
    query(`SELECT id, jobsheet_no, customer_name, brand, model, repair_status, device_status, created_at
           FROM jobsheets ORDER BY created_at DESC LIMIT 8`),
    query(`(SELECT 'spare' AS kind, id, name, quantity FROM spare_parts WHERE active AND quantity <= min_stock ORDER BY quantity LIMIT 5)
           UNION ALL (SELECT 'product', id, name, quantity FROM products WHERE active AND quantity <= min_stock ORDER BY quantity LIMIT 5)`),
    query(`SELECT count(*) AS n FROM enquiries WHERE status = 'pending'`),
  ]);
  res.json({
    statusCounts: Object.fromEntries(status.rows.map((r) => [r.repair_status, r.n])),
    ...money.rows[0],
    pendingEnquiries: enquiries.rows[0].n,
    monthly: monthly.rows,
    upcoming: upcoming.rows,
    recent: recent.rows,
    lowStock: lowStock.rows,
  });
});

// ───────────────────────── Reports ─────────────────────────
export const reportsRouter = Router();

reportsRouter.get("/payments", async (req, res) => {
  const type = req.query.type === "sales" ? "sales" : "service";
  const table = type === "sales" ? "sales_invoices" : "service_invoices";
  const dateCol = "invoice_date";
  const w = new Where();
  const from = String(req.query.from || new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10));
  const to = String(req.query.to || new Date().toISOString().slice(0, 10));
  w.add(`${dateCol} >= ?::date`, from).add(`${dateCol} < (?::date + 1)`, to);
  if (req.query.payment_method) w.add("payment_method = ?", String(req.query.payment_method));
  if (req.query.payment_status) w.add("payment_status = ?", String(req.query.payment_status));
  const [rows, byMethod, byDay, totals] = await Promise.all([
    query(`SELECT id, invoice_no, customer_name, phone, payment_method, payment_status, subtotal, total_gst, discount, total, ${dateCol} AS date
           FROM ${table} ${w.sql} ORDER BY ${dateCol} DESC, id DESC LIMIT 5000`, w.params),
    query(`SELECT COALESCE(NULLIF(payment_method,''),'—') AS method, count(*) AS count, sum(total) AS amount
           FROM ${table} ${w.sql} GROUP BY 1 ORDER BY amount DESC`, w.params),
    query(`SELECT to_char(${dateCol}::date, 'YYYY-MM-DD') AS day, sum(total) AS amount, count(*) AS count
           FROM ${table} ${w.sql} GROUP BY 1 ORDER BY 1`, w.params),
    query(`SELECT count(*) AS count, COALESCE(sum(total),0) AS amount, COALESCE(sum(total_gst),0) AS gst,
                  COALESCE(sum(subtotal),0) AS taxable, COALESCE(sum(discount),0) AS discount,
                  COALESCE(sum(total) FILTER (WHERE payment_status='pending'),0) AS pending
           FROM ${table} ${w.sql}`, w.params),
  ]);
  res.json({ from, to, type, rows: rows.rows, byMethod: byMethod.rows, byDay: byDay.rows, totals: totals.rows[0] });
});

// ───────────────────────── Settings ─────────────────────────
export const settingsRouter = Router();
const settingSchemas: Record<string, z.ZodType> = {
  company: z.object({
    name: z.string().trim().min(1), address: z.string().default(""), phone: z.string().default(""), whatsapp: z.string().default(""),
    email: z.string().default(""), website: z.string().default(""), gstin: z.string().default(""), state: z.string().default(""),
    // Public address of this app (e.g. https://service.siliconmobiles.com) used in QR codes and customer links
    appUrl: z.string().trim().default("").refine((v) => !v || /^https?:\/\/[^\s]+$/.test(v), "must start with http:// or https://"),
    // Google review link; printed as a QR code on service and sales invoices (empty = no QR)
    reviewUrl: z.string().trim().default("").refine((v) => !v || /^https?:\/\/[^\s]+$/.test(v), "must start with http:// or https://"),
    // UPI ID + payee name; printed as a "Scan to pay" QR code on service and sales invoices (empty = no QR)
    upiId: z.string().trim().default("").refine((v) => !v || /^[\w.\-]{2,256}@[a-zA-Z][\w.\-]{1,64}$/.test(v), "must look like name@bank (e.g. 9108563691@ybl)"),
    upiName: z.string().trim().max(60).default(""),
  }),
  tax: z.object({ gstRate: z.coerce.number().min(0).max(100) }),
  numbering: z.object({
    jobsheetPrefix: z.string().min(1), salesPrefix: z.string().min(1), servicePrefix: z.string().min(1),
    digits: z.coerce.number().int().min(3).max(10),
    dovPrefix: z.string().trim().max(20).default("SS/"),
  }),
  terms: z.object({ jobsheet: z.string().default(""), service: z.string().default(""), sale: z.string().default(""), slip: z.string().default("") }),
};

settingsRouter.get("/", async (_req, res) => {
  const { rows } = await query("SELECT key, value FROM settings");
  res.json(Object.fromEntries(rows.map((r) => [r.key, r.value])));
});

settingsRouter.put("/:key", need("settings.manage"), async (req, res) => {
  const key = String(req.params.key);
  const schema = settingSchemas[key];
  if (!schema) throw new HttpError(404, "Unknown setting");
  const value = parse(schema, req.body);
  await query(
    `INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify(value)]
  );
  res.json(value);
});

// ───────────────────────── Users ─────────────────────────
export const usersRouter = Router();
usersRouter.use(need("users.manage"));

const USER_COLS = `u.id, u.name, u.email, u.phone, u.role_id, u.commission_rate, u.is_active, u.created_at, r.name AS role_name, r.key AS role_key`;

usersRouter.get("/", async (_req, res) => {
  const { rows } = await query(`SELECT ${USER_COLS} FROM users u LEFT JOIN roles r ON r.id = u.role_id ORDER BY u.is_active DESC, u.name`);
  res.json({ rows, total: rows.length });
});

const userFields = {
  name: z.string().trim().min(1, "Name is required"),
  phone: z.string().trim().default(""),
  role_id: z.coerce.number().int().positive("Pick a role"),
  commission_rate: z.coerce.number().min(0).max(100).default(0),
};

async function roleOf(id: number) {
  const r = (await query("SELECT id, key, permissions FROM roles WHERE id = $1", [id])).rows[0];
  if (!r) throw new HttpError(400, "That role doesn't exist");
  return r;
}

usersRouter.post("/", async (req, res) => {
  const d = parse(z.object({ ...userFields, email: z.string().trim().toLowerCase().email("Enter a valid email"), password: z.string().min(8, "Password needs at least 8 characters") }), req.body);
  await roleOf(d.role_id);
  const exists = await query("SELECT 1 FROM users WHERE email = $1", [d.email]);
  if (exists.rows[0]) throw new HttpError(409, "A user with this email already exists");
  const { rows } = await query(
    `INSERT INTO users (name, email, phone, password_hash, role_id, commission_rate) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [d.name, d.email, d.phone, await bcrypt.hash(d.password, 10), d.role_id, d.commission_rate]
  );
  res.status(201).json((await query(`SELECT ${USER_COLS} FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = $1`, [rows[0].id])).rows[0]);
});

usersRouter.put("/:id", async (req, res) => {
  const id = idParam(req);
  const d = parse(z.object({
    name: userFields.name.optional(), phone: z.string().trim().optional(), role_id: userFields.role_id.optional(),
    commission_rate: z.coerce.number().min(0).max(100).optional(), is_active: z.boolean().optional(),
    password: z.string().min(8, "Password needs at least 8 characters").optional().or(z.literal("").transform(() => undefined)),
  }), req.body);
  if (id === req.user!.id) {
    if (d.is_active === false) throw new HttpError(400, "You can't disable your own account");
    if (d.role_id && !has((await roleOf(d.role_id)).permissions, "users.manage")) throw new HttpError(400, "You can't remove your own access to users and roles");
  }
  if (d.role_id) await roleOf(d.role_id);
  const sets: string[] = [];
  const vals: unknown[] = [id];
  const push = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  for (const k of ["name", "phone", "role_id", "commission_rate", "is_active"] as const) if (d[k] !== undefined) push(k, d[k]);
  if (d.password) push("password_hash", await bcrypt.hash(d.password, 10));
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  const { rowCount } = await query(`UPDATE users SET ${sets.join(", ")} WHERE id = $1`, vals);
  if (!rowCount) throw new HttpError(404, "User not found");
  forgetUser(id);
  res.json((await query(`SELECT ${USER_COLS} FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = $1`, [id])).rows[0]);
});

// ───────────────────────── Roles ─────────────────────────
export const rolesRouter = Router();
rolesRouter.use(need("users.manage"));

rolesRouter.get("/", async (_req, res) => {
  const { rows } = await query(
    `SELECT r.*, (SELECT count(*) FROM users u WHERE u.role_id = r.id) AS user_count FROM roles r ORDER BY r.is_system DESC, r.id`
  );
  res.json({ rows, permissions: PERMISSIONS });
});

const roleSchema = z.object({
  name: z.string().trim().min(2, "Give the role a name").max(60),
  description: z.string().trim().max(200).default(""),
  permissions: z.array(z.string()).transform((p) => [...new Set(p.filter((x) => PERMISSION_KEYS.includes(x)))]),
});

rolesRouter.post("/", async (req, res) => {
  const d = parse(roleSchema, req.body);
  const key = d.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") + "_" + Date.now().toString(36);
  const { rows } = await query("INSERT INTO roles (key, name, description, permissions) VALUES ($1,$2,$3,$4) RETURNING *", [key, d.name, d.description, d.permissions]);
  res.status(201).json(rows[0]);
});

rolesRouter.put("/:id", async (req, res) => {
  const id = idParam(req);
  const d = parse(roleSchema, req.body);
  const role = (await query("SELECT * FROM roles WHERE id = $1", [id])).rows[0];
  if (!role) throw new HttpError(404, "Role not found");
  if (role.key === "super_admin") throw new HttpError(400, "The Super admin role always has full access and can't be changed");
  if (req.user!.role?.id === id && !d.permissions.includes("users.manage")) throw new HttpError(400, "You can't remove users and roles access from your own role");
  const { rows } = await query("UPDATE roles SET name = $2, description = $3, permissions = $4 WHERE id = $1 RETURNING *", [id, d.name, d.description, d.permissions]);
  forgetUser();
  res.json(rows[0]);
});

rolesRouter.delete("/:id", async (req, res) => {
  const id = idParam(req);
  const role = (await query("SELECT r.*, (SELECT count(*) FROM users u WHERE u.role_id = r.id) AS n FROM roles r WHERE r.id = $1", [id])).rows[0];
  if (!role) throw new HttpError(404, "Role not found");
  if (role.is_system) throw new HttpError(400, "Built-in roles can't be deleted");
  if (role.n > 0) throw new HttpError(409, `Move the ${role.n} user(s) with this role to another role first`);
  await query("DELETE FROM roles WHERE id = $1", [id]);
  res.json({ ok: true });
});

// ───────────────────────── Notifications (the bell) ─────────────────────────
export const notificationsRouter = Router();

notificationsRouter.get("/", async (req, res) => {
  const [list, unread] = await Promise.all([
    query("SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50", [req.user!.id]),
    query("SELECT count(*) AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL", [req.user!.id]),
  ]);
  res.json({ rows: list.rows, unread: unread.rows[0].n });
});

notificationsRouter.post("/read-all", async (req, res) => {
  await query("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL", [req.user!.id]);
  res.json({ ok: true });
});

notificationsRouter.post("/:id/read", async (req, res) => {
  await query("UPDATE notifications SET read_at = now() WHERE id = $1 AND user_id = $2 AND read_at IS NULL", [idParam(req), req.user!.id]);
  res.json({ ok: true });
});

// ───────────────────────── Sales commissions ─────────────────────────
reportsRouter.get("/commissions", async (req, res) => {
  const from = String(req.query.from || new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10));
  const to = String(req.query.to || new Date().toISOString().slice(0, 10));
  // Revenue counts when the service invoice for a lead's job sheet is created within the range.
  const [people, rows] = await Promise.all([
    query(
      `SELECT u.id, u.name, u.commission_rate,
         (SELECT count(*) FROM leads l WHERE l.sales_user_id = u.id AND l.created_at >= $1::date AND l.created_at < $2::date + 1) AS leads,
         (SELECT count(*) FROM leads l WHERE l.sales_user_id = u.id AND l.approved_at >= $1::date AND l.approved_at < $2::date + 1) AS approved,
         (SELECT count(*) FROM leads l WHERE l.sales_user_id = u.id AND l.received_at >= $1::date AND l.received_at < $2::date + 1) AS converted,
         COALESCE((SELECT sum(si.total) FROM leads l JOIN service_invoices si ON si.jobsheet_id = l.jobsheet_id
                   WHERE l.sales_user_id = u.id AND si.created_at >= $1::date AND si.created_at < $2::date + 1), 0) AS revenue
       FROM users u JOIN roles r ON r.id = u.role_id
       WHERE 'leads.own' = ANY(r.permissions) OR EXISTS (SELECT 1 FROM leads l WHERE l.sales_user_id = u.id)
       ORDER BY u.name`, [from, to]),
    query(
      `SELECT l.id AS lead_id, l.lead_no, l.customer_name, u.name AS sales_name, u.commission_rate, j.jobsheet_no,
              si.id AS invoice_id, si.invoice_no, si.total, si.created_at
       FROM leads l JOIN users u ON u.id = l.sales_user_id
       JOIN service_invoices si ON si.jobsheet_id = l.jobsheet_id
       LEFT JOIN jobsheets j ON j.id = l.jobsheet_id
       WHERE si.created_at >= $1::date AND si.created_at < $2::date + 1
       ORDER BY si.created_at DESC`, [from, to]),
  ]);
  const r2 = (x: number) => Math.round(x * 100) / 100;
  res.json({
    from, to,
    people: people.rows.map((p) => ({ ...p, commission: r2((p.revenue * p.commission_rate) / 100) })),
    rows: rows.rows.map((x) => ({ ...x, commission: r2((x.total * x.commission_rate) / 100) })),
  });
});

/**
 * Profit per invoiced job: invoice value before GST, minus what the parts cost us
 * (own inventory and local market) and the outsourced repair cost.
 */
reportsRouter.get("/job-profit", async (req, res) => {
  const from = String(req.query.from || new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10));
  const to = String(req.query.to || new Date().toISOString().slice(0, 10));
  const { rows } = await query(
    `SELECT j.id AS jobsheet_id, j.jobsheet_no, j.customer_name, j.brand, j.model, u.name AS engineer,
            si.id AS invoice_id, si.invoice_no, si.invoice_date, si.total, si.subtotal AS revenue,
            COALESCE(p.parts_cost, 0) + COALESCE(x.parts_cost, 0) AS parts_cost, j.vendor_cost AS outsourced_cost,
            si.subtotal - COALESCE(p.parts_cost, 0) - COALESCE(x.parts_cost, 0) - j.vendor_cost AS profit,
            (p.part_count > 0 OR x.costed > 0 OR j.vendor_cost > 0) AS has_costs
     FROM service_invoices si
     JOIN jobsheets j ON j.id = si.jobsheet_id
     LEFT JOIN users u ON u.id = j.engineer_id
     LEFT JOIN LATERAL (
       SELECT sum(jp.cost * jp.qty) AS parts_cost, count(*) AS part_count
       FROM jobsheet_parts jp WHERE jp.jobsheet_id = j.id
     ) p ON true
     LEFT JOIN LATERAL (
       -- parts added straight on the invoice (not from the job sheet)
       SELECT sum(it.cost * it.qty) AS parts_cost, count(*) FILTER (WHERE it.cost > 0) AS costed
       FROM service_invoice_items it WHERE it.invoice_id = si.id AND it.job_part_id IS NULL AND it.item_type IN ('part','product')
     ) x ON true
     WHERE si.invoice_date >= $1::date AND si.invoice_date <= $2::date
     ORDER BY si.invoice_date DESC, si.id DESC LIMIT 5000`,
    [from, to]
  );
  const sum = (k: string) => Math.round(rows.reduce((a, r) => a + Number(r[k]), 0) * 100) / 100;
  res.json({
    from, to, rows,
    totals: { jobs: rows.length, revenue: sum("revenue"), parts_cost: sum("parts_cost"), outsourced_cost: sum("outsourced_cost"), profit: sum("profit") },
  });
});

// ───────────────────────── Email invoice ─────────────────────────
export const mailRouter = Router();

const inr = (n: number) => "₹" + Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s: string) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

mailRouter.post("/:type/:id", async (req, res) => {
  if (!process.env.SMTP_HOST) throw new HttpError(400, "Email isn't set up yet: add SMTP_HOST, SMTP_USER and SMTP_PASS to the server .env");
  const type = req.params.type === "sales" ? "sales" : "service";
  const table = type === "sales" ? "sales_invoices" : "service_invoices";
  const itemsTable = type === "sales" ? "sales_invoice_items" : "service_invoice_items";
  const id = idParam(req);
  const inv = (await query(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows[0];
  if (!inv) throw new HttpError(404, "Invoice not found");
  if (!inv.email) throw new HttpError(400, "This customer has no email address");
  const items = (await query(`SELECT * FROM ${itemsTable} WHERE invoice_id = $1 ORDER BY id`, [id])).rows;
  const company = await getSetting("company");

  const html = `<div style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#111">
    <h2 style="margin:0">${esc(company.name)}</h2>
    <p style="margin:4px 0;color:#555;font-size:13px">${esc(company.address)}<br>${esc(company.phone)}${company.gstin ? " · GSTIN " + esc(company.gstin) : ""}</p>
    <hr><p>Dear ${esc(inv.title)} ${esc(inv.customer_name)},</p>
    <p>Thank you for choosing us. Here is your ${type} invoice <b>${esc(inv.invoice_no)}</b>.</p>
    <table width="100%" cellpadding="6" style="border-collapse:collapse;font-size:14px">
      <tr style="background:#f3f4f6"><th align="left">Item</th><th>Qty</th><th align="right">Amount</th></tr>
      ${items.map((i) => `<tr><td>${esc(i.name)}</td><td align="center">${i.qty}</td><td align="right">${inr(i.total)}</td></tr>`).join("")}
      ${inv.service_charge ? `<tr><td>Service charge</td><td></td><td align="right">${inr(inv.service_charge)}</td></tr>` : ""}
      ${inv.discount ? `<tr><td>Discount</td><td></td><td align="right">−${inr(inv.discount)}</td></tr>` : ""}
      <tr><td colspan="2" align="right" style="color:#555">Taxable value</td><td align="right">${inr(inv.subtotal)}</td></tr>
      <tr><td colspan="2" align="right" style="color:#555">GST (incl.)</td><td align="right">${inr(inv.total_gst)}</td></tr>
      <tr><td colspan="2" align="right"><b>Total</b></td><td align="right"><b>${inr(inv.total)}</b></td></tr>
    </table>
    <p style="font-size:13px;color:#555">Payment: ${esc(inv.payment_method)} (${esc(inv.payment_status)})${inv.warranty ? " · Warranty: " + esc(inv.warranty) : ""}</p>
  </div>`;

  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587), secure: Number(process.env.SMTP_PORT) === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
  await transport.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER, to: inv.email,
    subject: `${company.name} — Invoice ${inv.invoice_no}`, html,
  });
  await query(`UPDATE ${table} SET email_sent = true WHERE id = $1`, [id]);
  res.json({ ok: true });
});
