import { Router } from "express";
import { z } from "zod";
import type pg from "pg";
import { query, tx } from "../db.js";
import { moveStock } from "../stock.js";
import { can } from "../auth.js";
import { notifyUsers } from "../notify.js";
import { syncLeadCompletion } from "./leads.js";

const REPAIR_LABELS: Record<number, string> = {
  1: "Open", 2: "Work in progress", 3: "Waiting for parts", 4: "Waiting for customer approval", 5: "Repair completed",
  6: "Non repairable", 7: "Customer rejected", 8: "In observation", 9: "Returned without repair",
};
import { HttpError, Where, checkMobile, idParam, money, nextNumber, optDate, paging, parse, partSources, str, updateSet, upsertCustomer } from "../lib.js";

const strList = z.array(z.string().trim()).default([]);
const CALL_TYPES = ["Direct Walk-In", "Dealer", "Freelancer", "Account Manager", "Corporate Client", "Sales Lead"] as const;

const jobsheetSchema = z.object({
  title: str,
  customer_name: z.string().trim().min(1, "Customer name is required"),
  phone: z.string().trim().min(5, "Phone is required"),
  alt_phone: str, email: str, address: str, state: str,
  service_type: str, device_type: str,
  brand: z.string().trim().min(1, "Brand is required"),
  model: str, imei: str, warranty_type: str, device_config: str, device_color: str,
  estimated_cost: str, advance_paid: money, expected_delivery: optDate,
  problems: strList, symptoms: strList,
  lock_type: z.enum(["none", "pin", "pattern"]).default("none"),
  lock_value: str,
  accessories: strList,
  loaner_given: z.boolean().default(false),
  loaner_brand: str, loaner_imei: str,
  remarks: str, technician_remarks: str, reference: str,
  identifier_type: z.enum(["IMEI", "Serial No"]).default("IMEI"),
  data_loss_consent: z.boolean().default(false),
  accessory_serials: z.record(z.string(), z.string().trim().max(100)).default({}),
  call_type: z.enum(CALL_TYPES).default("Direct Walk-In"),
  internal_note: z.string().trim().max(5000).optional(),   // saved to jobsheet_notes, not to the job sheet
  partner_id: z.coerce.number().int().positive().nullable().optional(),
  client_id: z.coerce.number().int().positive().nullable().optional(),
  client_branch_id: z.coerce.number().int().positive().nullable().optional(),
});
type JobIn = z.infer<typeof jobsheetSchema>;

/** IMEI: digits only, 15 long. Serial number: any text. */
function checkIdentifier(d: JobIn, unchanged?: string) {
  if (unchanged !== undefined && d.imei === unchanged) return; // old job sheets may hold other formats; only check new values
  if (d.identifier_type === "IMEI") {
    d.imei = d.imei.replace(/\s/g, "");
    if (d.imei && !/^\d{15}$/.test(d.imei)) throw new HttpError(400, "IMEI must be exactly 15 digits (numbers only). Choose S/N for serial numbers.");
  } else if (d.imei.length > 50) throw new HttpError(400, "Serial number is too long");
}

/**
 * Keep only the links that fit the call type and check they are real:
 * Dealer → partner; Freelancer / Account Manager → partner (+ optional client & branch); Corporate Client → client (+ branch).
 */
async function checkCallType(c: Pick<pg.PoolClient, "query">, d: JobIn) {
  const t = d.call_type;
  const needsPartner = t === "Dealer" || t === "Freelancer" || t === "Account Manager";
  const allowsClient = t === "Corporate Client" || t === "Freelancer" || t === "Account Manager";
  d.partner_id = needsPartner ? d.partner_id ?? null : null;
  d.client_id = allowsClient ? d.client_id ?? null : null;
  d.client_branch_id = d.client_id ? d.client_branch_id ?? null : null;
  if (needsPartner) {
    if (!d.partner_id) throw new HttpError(400, `Pick the ${t.toLowerCase()} for this job`);
    const p = (await c.query("SELECT partner_type FROM partners WHERE id = $1", [d.partner_id])).rows[0];
    if (!p) throw new HttpError(400, "That partner doesn't exist");
    if (p.partner_type !== t) throw new HttpError(400, `That partner is a ${p.partner_type}, not a ${t}`);
  }
  if (t === "Corporate Client" && !d.client_id) throw new HttpError(400, "Pick the corporate client for this job");
  if (d.client_branch_id) {
    const b = (await c.query("SELECT 1 FROM client_branches WHERE id = $1 AND client_id = $2", [d.client_branch_id, d.client_id])).rows[0];
    if (!b) throw new HttpError(400, "That branch doesn't belong to the chosen client");
  }
}

const REPAIR_CATEGORIES = ["Software", "Mechanical Repair", "Electromechanical Repair", "Hardware Modification", "Others"] as const;
const engineerSchema = z.object({
  diagnosis: str,
  repair_action: str,
  repair_category: z.array(z.enum(REPAIR_CATEGORIES)).default([]),
  engineer_id: z.coerce.number().int().positive().nullable().optional(),
  repair_outsourced: z.boolean().default(false),
  vendor_name: str,
  vendor_cost: money,
  final_amount: z.coerce.number().finite().min(0).nullable().optional(),
});

const partSchema = z.object({
  spare_part_id: z.coerce.number().int().positive().nullable().optional(),
  name: z.string().trim().min(1, "Part name is required").max(200),
  qty: z.coerce.number().int().min(1).default(1),
  source: z.string().trim().min(1).max(80).default("own_inventory"),
  supplier: str,
  cost: money,
  price: money,
  bill_customer: z.boolean().default(true),
  warranty: str,
  hsn: str,
  gst_rate: z.coerce.number().min(0).max(100).nullable().optional(),
});

const statusSchema = z.object({
  repair_status: z.coerce.number().int().min(1).max(9),
  device_status: z.coerce.number().int().min(1).max(2),
  remarks: str,
  technician_remarks: str,
  rejection_reason: str,
  review_status: str,
  awaiting_reason: str,
  closure_reason: str,
  ready_for_handover: z.boolean().default(false),
});

export const jobsheetsRouter = Router();

jobsheetsRouter.get("/", async (req, res) => {
  const w = new Where();
  const q = req.query;
  const search = String(q.search ?? "").trim();
  if (search) {
    const p = `%${search}%`;
    w.add(`(j.jobsheet_no ILIKE ? OR j.customer_name ILIKE ? OR j.phone ILIKE ? OR j.imei ILIKE ? OR j.model ILIKE ?
            OR EXISTS (SELECT 1 FROM partners pa WHERE pa.id = j.partner_id AND pa.company_name ILIKE ?)
            OR EXISTS (SELECT 1 FROM clients cl WHERE cl.id = j.client_id AND cl.client_name ILIKE ?))`, p, p, p, p, p, p, p);
  }
  if (q.repair_status) w.add("j.repair_status = ANY(?::smallint[])", String(q.repair_status).split(",").map(Number));
  if (q.call_type) w.add("j.call_type = ?", String(q.call_type));
  if (q.partner_id) w.add("j.partner_id = ?", Number(q.partner_id));
  if (q.client_id) w.add("j.client_id = ?", Number(q.client_id));
  if (q.device_status === "ready") w.add("j.device_status = 1 AND j.ready_for_handover");
  else if (q.device_status) w.add("j.device_status = ?", Number(q.device_status));
  if (q.invoiced === "1" || q.invoiced === "0") w.add("j.invoiced = ?", q.invoiced === "1");
  if (q.brand) w.add("j.brand = ?", String(q.brand));
  if (q.from) w.add("j.created_at >= ?::date", String(q.from));
  if (q.to) w.add("j.created_at < (?::date + 1)", String(q.to));
  if (q.ready === "1") w.add("j.device_status = 1 AND j.ready_for_handover");
  if (q.overdue === "1") w.add("j.device_status = 1 AND j.expected_delivery < CURRENT_DATE AND j.repair_status NOT IN (5,6,7,9)");

  const { page, pageSize, offset } = paging(req);
  const [{ rows }, count] = await Promise.all([
    query(`SELECT j.id, j.jobsheet_no, j.title, j.customer_name, j.phone, j.device_type, j.brand, j.model, j.imei,
                  j.repair_status, j.device_status, j.ready_for_handover, j.invoiced, j.expected_delivery, j.estimated_cost, j.created_at,
                  j.call_type, (SELECT company_name FROM partners pa WHERE pa.id = j.partner_id) AS partner_name,
                  (SELECT count(*) FROM jobsheet_notes n WHERE n.jobsheet_id = j.id)::int AS note_count,
                  (SELECT client_name FROM clients cl WHERE cl.id = j.client_id) AS client_name,
                  (SELECT si.id FROM service_invoices si WHERE si.jobsheet_id = j.id LIMIT 1) AS invoice_id
           FROM jobsheets j ${w.sql} ORDER BY j.created_at DESC, j.id DESC LIMIT ${pageSize} OFFSET ${offset}`, w.params),
    query(`SELECT count(*) AS n FROM jobsheets j ${w.sql}`, w.params),
  ]);
  res.json({ rows, total: count.rows[0].n, page, pageSize });
});

jobsheetsRouter.get("/next-number", async (_req, res) => {
  res.json({ number: await nextNumber("jobsheet") });
});

/**
 * Has this device been here before? Matches the IMEI / serial number and says whether the
 * last repair is still under its service warranty (longest warranty on that job's invoice).
 */
/**
 * Add a brand (and optionally a model under it) straight from the job sheet form.
 * Matches existing names case-insensitively, so it never creates duplicates.
 */
jobsheetsRouter.post("/catalog", async (req, res) => {
  const d = parse(z.object({ brand: z.string().trim().min(1, "Brand is required").max(100), model: z.string().trim().max(150).optional(), device_type: z.string().trim().max(60).default("") }), req.body);
  const out = await tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtext('catalog-quick-add'))");
    let brand = (await c.query("SELECT id, name FROM brands WHERE lower(name) = lower($1)", [d.brand])).rows[0];
    const brandCreated = !brand;
    if (!brand) brand = (await c.query("INSERT INTO brands (name, device_types) VALUES ($1, $2) RETURNING id, name", [d.brand, d.device_type ? [d.device_type] : []])).rows[0];
    else if (d.device_type) await c.query("UPDATE brands SET device_types = array_append(device_types, $2) WHERE id = $1 AND NOT ($2 = ANY(device_types))", [brand.id, d.device_type]);
    let model = null, modelCreated = false;
    if (d.model) {
      model = (await c.query("SELECT id, name, device_type FROM device_models WHERE brand_id = $1 AND lower(name) = lower($2)", [brand.id, d.model])).rows[0];
      if (!model) {
        model = (await c.query("INSERT INTO device_models (brand_id, name, device_type) VALUES ($1, $2, $3) RETURNING id, name, device_type", [brand.id, d.model, d.device_type])).rows[0];
        modelCreated = true;
      } else if (!model.device_type && d.device_type) {
        await c.query("UPDATE device_models SET device_type = $2 WHERE id = $1", [model.id, d.device_type]);
      }
    }
    return { brand, model, brandCreated, modelCreated };
  });
  res.status(201).json(out);
});

// ───────── Internal comments (staff only; not printed, not on tracking pages) ─────────
jobsheetsRouter.get("/:id/notes", async (req, res) => {
  const { rows } = await query(
    `SELECT n.*, u.name AS user_name FROM jobsheet_notes n LEFT JOIN users u ON u.id = n.user_id
     WHERE n.jobsheet_id = $1 ORDER BY n.pinned DESC, n.created_at DESC`, [idParam(req)]);
  res.json({ rows });
});
jobsheetsRouter.post("/:id/notes", async (req, res) => {
  const id = idParam(req);
  const d = parse(z.object({ body: z.string().trim().min(1, "Write a comment").max(5000) }), req.body);
  const js = await query("SELECT 1 FROM jobsheets WHERE id = $1", [id]);
  if (!js.rows[0]) throw new HttpError(404, "Job sheet not found");
  const { rows } = await query("INSERT INTO jobsheet_notes (jobsheet_id, user_id, body) VALUES ($1,$2,$3) RETURNING *", [id, req.user?.id ?? null, d.body]);
  res.status(201).json(rows[0]);
});
/** Edit, pin or delete a comment: the author, or anyone who can delete job sheets. */
async function ownNote(req: Parameters<typeof idParam>[0]) {
  const n = (await query("SELECT * FROM jobsheet_notes WHERE id = $1 AND jobsheet_id = $2", [Number(req.params.noteId), idParam(req)])).rows[0];
  if (!n) throw new HttpError(404, "Comment not found");
  if (n.user_id !== req.user?.id && !can(req, "jobsheets.delete")) throw new HttpError(403, "Only the person who wrote it (or an admin) can change this comment");
  return n;
}
jobsheetsRouter.put("/:id/notes/:noteId", async (req, res) => {
  const n = await ownNote(req);
  const d = parse(z.object({ body: z.string().trim().min(1).max(5000).optional(), pinned: z.boolean().optional() }), req.body);
  const { rows } = await query(
    "UPDATE jobsheet_notes SET body = COALESCE($2, body), pinned = COALESCE($3, pinned), updated_at = CASE WHEN $2::text IS NULL THEN updated_at ELSE now() END WHERE id = $1 RETURNING *",
    [n.id, d.body ?? null, d.pinned ?? null]);
  res.json(rows[0]);
});
// POST (not DELETE) so authors without the "delete job sheets" permission can remove their own comments
jobsheetsRouter.post("/:id/notes/:noteId/remove", async (req, res) => {
  const n = await ownNote(req);
  await query("DELETE FROM jobsheet_notes WHERE id = $1", [n.id]);
  res.json({ ok: true });
});

/** People who can be picked as the engineer on a job. */
jobsheetsRouter.get("/engineers", async (_req, res) => {
  const { rows } = await query(
    `SELECT u.id, u.name FROM users u JOIN roles r ON r.id = u.role_id
     WHERE u.is_active AND ('*' = ANY(r.permissions) OR 'jobsheets.manage' = ANY(r.permissions)) ORDER BY u.name`
  );
  res.json({ rows });
});

jobsheetsRouter.get("/repeat", async (req, res) => {
  const imei = String(req.query.imei ?? "").trim();
  const exclude = Number(req.query.exclude) || 0;
  if (imei.length < 5) return void res.json({ rows: [] });
  const { rows } = await query(
    `SELECT j.id, j.jobsheet_no, j.customer_name, j.phone, j.brand, j.model, j.problems, j.repair_status, j.device_status,
            j.created_at, j.delivered_at, i.id AS invoice_id, i.invoice_no, i.total AS invoice_total,
            w.days AS warranty_days, w.name AS warranty,
            CASE WHEN w.days > 0 THEN (COALESCE(j.delivered_at, i.created_at)::date + w.days) END AS warranty_until
     FROM jobsheets j
     LEFT JOIN service_invoices i ON i.jobsheet_id = j.id
     LEFT JOIN LATERAL (
       SELECT wr.name, wr.days FROM warranties wr
       WHERE wr.name = i.warranty OR wr.name IN (SELECT it.warranty FROM service_invoice_items it WHERE it.invoice_id = i.id)
       ORDER BY wr.days DESC LIMIT 1
     ) w ON true
     WHERE lower(j.imei) = lower($1) AND j.id <> $2
     ORDER BY j.created_at DESC LIMIT 10`,
    [imei, exclude]
  );
  res.json({ rows });
});

jobsheetsRouter.get("/:id", async (req, res) => {
  const id = idParam(req);
  const { rows } = await query(
    `SELECT j.*,
       (SELECT row_to_json(p) FROM (SELECT id, partner_code, partner_type, company_name, contact_person, mobile, email, address, state, gstin FROM partners WHERE id = j.partner_id) p) AS partner,
       (SELECT row_to_json(c) FROM (SELECT id, client_name, contact_person, contact_no, email, address, state, gstin FROM clients WHERE id = j.client_id) c) AS client,
       (SELECT row_to_json(b) FROM (SELECT id, branch_name, contact_person, contact_no, address, state, gst_type, gstin FROM client_branches WHERE id = j.client_branch_id) b) AS branch
     FROM jobsheets j WHERE j.id = $1`, [id]);
  if (!rows[0]) throw new HttpError(404, "Job sheet not found");
  const [updates, invoice, lead, parts, engineer] = await Promise.all([
    query(`SELECT u.*, us.name AS user_name FROM jobsheet_updates u LEFT JOIN users us ON us.id = u.user_id
           WHERE u.jobsheet_id = $1 ORDER BY u.created_at DESC, u.id DESC`, [id]),
    query("SELECT id, invoice_no, total, payment_status, created_at FROM service_invoices WHERE jobsheet_id = $1 LIMIT 1", [id]),
    rows[0].lead_id
      ? query(`SELECT l.id, l.lead_no, u.name AS sales_name,
                 (SELECT row_to_json(q) FROM (SELECT version, items, service_charge, discount, total, warranty FROM quotations
                   WHERE lead_id = l.id ORDER BY version DESC LIMIT 1) q) AS quote
               FROM leads l LEFT JOIN users u ON u.id = l.sales_user_id WHERE l.id = $1`, [rows[0].lead_id])
      : Promise.resolve({ rows: [] }),
    query(`SELECT p.*, sp.quantity AS in_stock, sp.part_code FROM jobsheet_parts p
           LEFT JOIN spare_parts sp ON sp.id = p.spare_part_id WHERE p.jobsheet_id = $1 ORDER BY p.id`, [id]),
    rows[0].engineer_id ? query("SELECT name FROM users WHERE id = $1", [rows[0].engineer_id]) : Promise.resolve({ rows: [] }),
  ]);
  res.json({
    ...rows[0], updates: updates.rows, invoice: invoice.rows[0] ?? null, lead: lead.rows[0] ?? null,
    parts: parts.rows, engineer_name: engineer.rows[0]?.name ?? null,
  });
});

jobsheetsRouter.post("/", async (req, res) => {
  const data = parse(jobsheetSchema, req.body);
  const created = await tx(async (c) => {
    checkIdentifier(data);
    checkMobile("Mobile number", data.phone, undefined, true);
    checkMobile("Alternate number", data.alt_phone);
    await checkCallType(c, data);
    const customer_id = await upsertCustomer(c, {
      title: data.title, name: data.customer_name, phone: data.phone, alt_phone: data.alt_phone,
      email: data.email, address: data.address, state: data.state,
    });
    const jobsheet_no = await nextNumber("jobsheet", c);
    const { internal_note, ...fields } = data;
    const row = { ...fields, customer_id, jobsheet_no };
    const keys = Object.keys(row);
    const { rows } = await c.query(
      `INSERT INTO jobsheets (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`,
      keys.map((k) => (row as Record<string, unknown>)[k])
    );
    await c.query(
      `INSERT INTO jobsheet_updates (jobsheet_id, repair_status, device_status, remarks, technician_remarks, user_id)
       VALUES ($1, 1, 1, $2, $3, $4)`,
      [rows[0].id, data.remarks, data.technician_remarks, req.user?.id ?? null]
    );
    if (internal_note) await c.query("INSERT INTO jobsheet_notes (jobsheet_id, user_id, body) VALUES ($1,$2,$3)", [rows[0].id, req.user?.id ?? null, internal_note]);
    return rows[0];
  });
  res.status(201).json(created);
});

jobsheetsRouter.put("/:id", async (req, res) => {
  const id = idParam(req);
  const data = parse(jobsheetSchema, req.body);
  const updated = await tx(async (c) => {
    const old = (await c.query("SELECT imei, phone, alt_phone FROM jobsheets WHERE id = $1", [id])).rows[0];
    checkIdentifier(data, old?.imei);
    checkMobile("Mobile number", data.phone, old?.phone, true);
    checkMobile("Alternate number", data.alt_phone, old?.alt_phone);
    await checkCallType(c, data);
    const customer_id = await upsertCustomer(c, {
      title: data.title, name: data.customer_name, phone: data.phone, alt_phone: data.alt_phone,
      email: data.email, address: data.address, state: data.state,
    });
    const { internal_note, ...fields } = data;
    const { set, values } = updateSet({ ...fields, customer_id }, 2);
    const { rows } = await c.query(`UPDATE jobsheets SET ${set}, updated_at = now() WHERE id = $1 RETURNING *`, [id, ...values]);
    if (!rows[0]) throw new HttpError(404, "Job sheet not found");
    if (internal_note) await c.query("INSERT INTO jobsheet_notes (jobsheet_id, user_id, body) VALUES ($1,$2,$3)", [id, req.user?.id ?? null, internal_note]);
    return rows[0];
  });
  res.json(updated);
});

jobsheetsRouter.post("/:id/status", async (req, res) => {
  const id = idParam(req);
  const s = parse(statusSchema, req.body);
  const result = await tx(async (c) => {
    const cur = await c.query("SELECT device_status, delivered_at FROM jobsheets WHERE id = $1 FOR UPDATE", [id]);
    if (!cur.rows[0]) throw new HttpError(404, "Job sheet not found");
    // delivered_at is set the first time the device is marked delivered and cleared if it goes back.
    const deliveredAt = s.device_status === 2 ? (cur.rows[0].delivered_at ?? new Date()) : null;
    // Only a closed repair can be ready for handover; reasons only apply to their own statuses.
    const closed = [5, 6, 7, 9].includes(s.repair_status);
    const ready = s.device_status === 1 && closed && s.ready_for_handover;
    const awaiting = [3, 4, 8].includes(s.repair_status) ? s.awaiting_reason : "";
    const closure = [6, 7, 9].includes(s.repair_status) ? s.closure_reason : "";
    const { rows } = await c.query(
      `UPDATE jobsheets SET repair_status = $2, device_status = $3, rejection_reason = $4, review_status = $5,
              delivered_at = $6, ready_for_handover = $7, awaiting_reason = $8, closure_reason = $9, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [id, s.repair_status, s.device_status, s.repair_status === 7 ? s.rejection_reason : "", s.review_status, deliveredAt, ready, awaiting, closure]
    );
    await c.query(
      `INSERT INTO jobsheet_updates (jobsheet_id, repair_status, device_status, remarks, technician_remarks, user_id, ready_for_handover)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, s.repair_status, s.device_status, s.remarks, s.technician_remarks, req.user?.id ?? null, ready]
    );
    // Let the sales person who brought this job in know how the repair is going.
    if (rows[0].lead_id) {
      const lead = (await c.query("SELECT id, lead_no, sales_user_id FROM leads WHERE id = $1", [rows[0].lead_id])).rows[0];
      if (lead?.sales_user_id && lead.sales_user_id !== req.user?.id) {
        const label = s.device_status === 2 ? "Delivered to the customer"
          : rows[0].ready_for_handover ? `${REPAIR_LABELS[s.repair_status]} · ready for handover` : REPAIR_LABELS[s.repair_status] ?? "Status updated";
        await notifyUsers([lead.sales_user_id], {
          title: `${rows[0].jobsheet_no}: ${label}`,
          body: `${rows[0].customer_name} · ${rows[0].brand} ${rows[0].model}${s.remarks ? ` — ${s.remarks}` : ""}`,
          link: `/leads/${lead.id}`,
        }, c);
      }
    }
    await syncLeadCompletion(c, id);
    return rows[0];
  });
  res.json(result);
});

jobsheetsRouter.delete("/:id", async (req, res) => {
  const id = idParam(req);
  const inv = await query("SELECT invoice_no FROM service_invoices WHERE jobsheet_id = $1", [id]);
  if (inv.rows[0]) throw new HttpError(409, `Delete invoice ${inv.rows[0].invoice_no} first`);
  await tx(async (c) => {
    await restorePartsStock(c, id, req.user?.id, "Job sheet deleted");
    const { rowCount } = await c.query("DELETE FROM jobsheets WHERE id = $1", [id]);
    if (!rowCount) throw new HttpError(404, "Job sheet not found");
  });
  res.json({ ok: true });
});

/**
 * Optional digital signatures: the customer's and the shop's (signed by the logged-in staff member).
 * Stored as small PNG data URLs and printed in the signature boxes of the job sheet.
 */
// Web saves a PNG; the Android app saves a simple SVG of the pen strokes (checked strictly: only an ink path, nothing else).
const SIG_SVG = /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 [\d.]+ [\d.]+" width="[\d.]+" height="[\d.]+"><path d="[ML\d .-]+" fill="none" stroke="#[0-9a-fA-F]{6}" stroke-width="[\d.]+" stroke-linecap="round" stroke-linejoin="round"\/><\/svg>$/;
const signatureSchema = z.object({
  who: z.enum(["customer", "shop"]),
  image: z.string().max(400_000, "Signature image is too large").refine((v) => {
    if (/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(v)) return true;
    const m = v.match(/^data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)$/);
    return !!m && SIG_SVG.test(Buffer.from(m[1], "base64").toString("utf8"));
  }, "Not a valid signature image"),
});
jobsheetsRouter.put("/:id/signature", async (req, res) => {
  const id = idParam(req);
  const d = parse(signatureSchema, req.body);
  const sql = d.who === "customer"
    ? "UPDATE jobsheets SET customer_signature = $2, customer_signed_at = now(), updated_at = now() WHERE id = $1 RETURNING id"
    : "UPDATE jobsheets SET shop_signature = $2, shop_signed_by = $3, shop_signed_at = now(), updated_at = now() WHERE id = $1 RETURNING id";
  const { rows } = await query(sql, d.who === "customer" ? [id, d.image] : [id, d.image, req.user?.name ?? ""]);
  if (!rows[0]) throw new HttpError(404, "Job sheet not found");
  res.json({ ok: true });
});
jobsheetsRouter.post("/:id/signature/remove", async (req, res) => {
  const id = idParam(req);
  const who = z.enum(["customer", "shop"]).parse(req.body?.who);
  await query(who === "customer"
    ? "UPDATE jobsheets SET customer_signature = NULL, customer_signed_at = NULL WHERE id = $1"
    : "UPDATE jobsheets SET shop_signature = NULL, shop_signed_by = '', shop_signed_at = NULL WHERE id = $1", [id]);
  res.json({ ok: true });
});

/** Engineer's work: diagnosis, repair done, category, engineer, outsourcing, final amount. */
jobsheetsRouter.put("/:id/engineer", async (req, res) => {
  const id = idParam(req);
  const e = parse(engineerSchema, req.body);
  const { rows } = await query(
    `UPDATE jobsheets SET diagnosis = $2, repair_action = $3, repair_category = $4,
            engineer_assigned_at = CASE WHEN engineer_id IS DISTINCT FROM $5::int THEN (CASE WHEN $5::int IS NULL THEN NULL ELSE now() END) ELSE engineer_assigned_at END,
            engineer_id = $5, repair_outsourced = $6,
            vendor_name = $7, vendor_cost = $8, final_amount = $9, updated_at = now() WHERE id = $1 RETURNING *`,
    [id, e.diagnosis, e.repair_action, e.repair_category, e.engineer_id ?? null, e.repair_outsourced,
      e.repair_outsourced ? e.vendor_name : "", e.repair_outsourced ? e.vendor_cost : 0, e.final_amount ?? null]
  );
  if (!rows[0]) throw new HttpError(404, "Job sheet not found");
  res.json(rows[0]);
});

type Tx = Parameters<Parameters<typeof tx>[0]>[0];

/** Put stock-source parts of a job back into stock (logged in the stock ledger). */
async function restorePartsStock(c: Tx, jobsheetId: number, userId?: number | null, remarks = "") {
  const js = (await c.query("SELECT jobsheet_no FROM jobsheets WHERE id = $1", [jobsheetId])).rows[0];
  const { rows } = await c.query(
    "SELECT spare_part_id, sum(qty)::int AS qty FROM jobsheet_parts WHERE jobsheet_id = $1 AND from_stock AND spare_part_id IS NOT NULL GROUP BY spare_part_id",
    [jobsheetId]
  );
  for (const r of rows) {
    await moveStock(c, "spare", r.spare_part_id, r.qty, { movement: "JOB_RETURN", refType: "jobsheet", refId: jobsheetId, refNo: js?.jobsheet_no ?? "", userId, remarks });
  }
}

/**
 * Replace the parts used on a job. Own-inventory parts are taken out of stock (old ones go back first),
 * so stock is right even before the job is invoiced. Locked once the job is invoiced.
 */
jobsheetsRouter.put("/:id/parts", async (req, res) => {
  const id = idParam(req);
  const parts = parse(z.object({ parts: z.array(partSchema).max(50) }), req.body).parts;
  const saved = await tx(async (c) => {
    const j = (await c.query("SELECT jobsheet_no, invoiced FROM jobsheets WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!j) throw new HttpError(404, "Job sheet not found");
    if (j.invoiced) throw new HttpError(409, "This job is already invoiced, so its parts can't change. Edit the invoice instead.");
    // Stock already issued to this job, per spare part
    const before = new Map<number, number>();
    for (const r of (await c.query("SELECT spare_part_id, sum(qty)::int AS qty FROM jobsheet_parts WHERE jobsheet_id = $1 AND from_stock AND spare_part_id IS NOT NULL GROUP BY 1", [id])).rows) {
      before.set(r.spare_part_id, r.qty);
    }
    await c.query("DELETE FROM jobsheet_parts WHERE jobsheet_id = $1", [id]);
    const sources = await partSources(c);
    const after = new Map<number, number>();
    for (const p of parts) {
      const src = sources.get(p.source);
      if (!src) throw new HttpError(400, `Unknown part source "${p.source}". Add it under Inventory → Part sources.`);
      const fromStock = src.behaviour === "stock";
      const spareId = p.spare_part_id ?? null;
      if (fromStock) {
        if (!spareId) throw new HttpError(400, `Pick "${p.name}" from inventory, or choose another part source`);
        const sp = (await c.query("SELECT id FROM spare_parts WHERE id = $1", [spareId])).rows[0];
        if (!sp) throw new HttpError(400, `"${p.name}" is no longer in inventory`);
        after.set(spareId, (after.get(spareId) ?? 0) + p.qty);
      }
      await c.query(
        `INSERT INTO jobsheet_parts (jobsheet_id, spare_part_id, name, qty, source, supplier, cost, price, bill_customer, warranty, hsn, gst_rate, from_stock)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [id, spareId, p.name, p.qty, p.source, src.ask_supplier ? p.supplier : "",
          src.behaviour === "free" ? 0 : p.cost, p.price, p.bill_customer, p.warranty, p.hsn, p.gst_rate ?? null, fromStock]
      );
    }
    // Move only the difference, so the stock ledger shows real issues and returns
    for (const spareId of new Set([...before.keys(), ...after.keys()])) {
      const delta = (before.get(spareId) ?? 0) - (after.get(spareId) ?? 0);
      if (!delta) continue;
      await moveStock(c, "spare", spareId, delta, {
        movement: delta < 0 ? "JOB_ISSUE" : "JOB_RETURN", refType: "jobsheet", refId: id, refNo: j.jobsheet_no,
        userId: req.user?.id, noNegative: delta < 0,
      });
    }
    return (await c.query("SELECT * FROM jobsheet_parts WHERE jobsheet_id = $1 ORDER BY id", [id])).rows;
  });
  res.json({ parts: saved });
});
