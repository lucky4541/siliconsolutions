import { z } from "zod";
import { crudRouter } from "../crud.js";
import { query } from "../db.js";
import { HttpError, idParam, str } from "../lib.js";

const schema = z.object({
  title: str,
  name: z.string().trim().min(1, "required").max(200),
  phone: z.string().trim().min(5, "required").max(30),
  alt_phone: str, email: str, address: str, state: str,
});

export const customersRouter = crudRouter({
  table: "customers",
  schema,
  searchCols: ["t.name", "t.phone", "t.alt_phone", "t.email"],
  orderBy: "t.id DESC",
  select: `t.*, (SELECT count(*) FROM jobsheets j WHERE j.customer_id = t.id) AS jobsheet_count`,
});

// Look up by phone (used by the job sheet / invoice forms to auto-fill)
// Matches on the last 10 digits of the mobile or alternate number, so "+91 98450…" and "98450…" are the same customer.
// Also returns the devices this number has brought in before (newest first), so the job sheet form can fill one.
customersRouter.get("/lookup/:phone", async (req, res) => {
  const ten = req.params.phone.replace(/\D/g, "").slice(-10);
  if (ten.length !== 10) return void res.json(null);
  const last10 = (col: string) => `right(regexp_replace(${col}, '\\D', '', 'g'), 10)`;
  const c = await query(
    `SELECT * FROM customers WHERE ${last10("phone")} = $1 OR ${last10("alt_phone")} = $1
     ORDER BY (${last10("phone")} = $1) DESC, id LIMIT 1`, [ten]);
  const devices = await query(
    `SELECT DISTINCT ON (key) key, device_type, brand, model, imei, identifier_type, device_config, device_color,
            jobsheet_no, created_at, times,
            customer_name, title, alt_phone, email, address, state
     FROM (
       SELECT y.*, COALESCE(NULLIF(lower(trim(y.imei)), ''), lower(trim(y.brand)) || '|' || lower(trim(y.model))) AS key,
              count(*) OVER (PARTITION BY COALESCE(NULLIF(lower(trim(y.imei)), ''), lower(trim(y.brand)) || '|' || lower(trim(y.model)))) AS times
       FROM (
         -- each job sheet's own device, plus the extra devices listed on it
         SELECT j.device_type, j.brand, j.model, j.imei, j.identifier_type, j.device_config, j.device_color, j.jobsheet_no, j.created_at,
                j.customer_name, j.title, j.alt_phone, j.email, j.address, j.state
         FROM jobsheets j WHERE (${last10("j.phone")} = $1 OR ${last10("j.alt_phone")} = $1)
         UNION ALL
         SELECT d.device_type, d.brand, d.model, d.imei, d.identifier_type, '', '', j.jobsheet_no, j.created_at,
                j.customer_name, j.title, j.alt_phone, j.email, j.address, j.state
         FROM jobsheet_devices d JOIN jobsheets j ON j.id = d.jobsheet_id
         WHERE (${last10("j.phone")} = $1 OR ${last10("j.alt_phone")} = $1)
       ) y WHERE trim(y.brand) <> ''
     ) x
     ORDER BY key, created_at DESC`, [ten]);
  const rows = devices.rows.sort((a, b) => +new Date(b.created_at) - +new Date(a.created_at)).slice(0, 200);
  const latest = rows[0];
  // No customer record (older job sheets only): use the details from the latest job sheet.
  const customer = c.rows[0] ?? (latest ? {
    name: latest.customer_name, title: latest.title, phone: ten, alt_phone: latest.alt_phone, email: latest.email,
    address: latest.address, state: latest.state,
  } : null);
  if (!customer) return void res.json(null);
  res.json({
    ...customer,
    devices: rows.map(({ key: _k, customer_name: _n, title: _t, alt_phone: _a, email: _e, address: _ad, state: _s, ...d }) => d),
  });
});

// Full profile with history
customersRouter.get("/:id/profile", async (req, res) => {
    const id = idParam(req);
    const c = await query("SELECT * FROM customers WHERE id = $1", [id]);
    if (!c.rows[0]) throw new HttpError(404, "Customer not found");
    const phone = c.rows[0].phone;
    const [jobs, svc, sales, stats] = await Promise.all([
      query(`SELECT id, jobsheet_no, brand, model, repair_status, device_status, invoiced, created_at
             FROM jobsheets WHERE customer_id = $1 OR phone = $2 ORDER BY created_at DESC LIMIT 100`, [id, phone]),
      query(`SELECT id, invoice_no, total, payment_status, created_at FROM service_invoices
             WHERE customer_id = $1 OR phone = $2 ORDER BY created_at DESC LIMIT 100`, [id, phone]),
      query(`SELECT id, invoice_no, total, payment_status, invoice_date FROM sales_invoices
             WHERE customer_id = $1 OR phone = $2 ORDER BY invoice_date DESC LIMIT 100`, [id, phone]),
      query(`SELECT
               (SELECT COALESCE(sum(total),0) FROM service_invoices WHERE customer_id = $1 OR phone = $2) +
               (SELECT COALESCE(sum(total),0) FROM sales_invoices WHERE customer_id = $1 OR phone = $2) AS lifetime_value`, [id, phone]),
    ]);
    res.json({ customer: c.rows[0], jobsheets: jobs.rows, serviceInvoices: svc.rows, salesInvoices: sales.rows, lifetimeValue: stats.rows[0].lifetime_value });
});
