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
/** Where else the job is registered (brand service portals) — its job number there goes in ref_jobsheet_no. */
const BOOKED_IN = ["Nothing", "HMD", "Others"] as const;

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
  booked_in: z.union([z.enum(BOOKED_IN), z.literal("")]).default(""),
  booked_in_name: z.string().trim().max(60, "Brand / partner name is too long").default(""),
  ref_jobsheet_no: z.string().trim().max(60, "Reference job no. is too long").default(""),
});
/** Not booked anywhere → no portal name or reference. A portal name only goes with "Others". */
function normBooked<T extends { booked_in: string; booked_in_name: string; ref_jobsheet_no: string }>(j: T): T {
  if (!j.booked_in) return { ...j, booked_in_name: "", ref_jobsheet_no: "" };
  if (j.booked_in === "Others" && !j.booked_in_name) throw new HttpError(400, "Enter the brand or partner for “Others” under Booked in");
  return j.booked_in === "Others" ? j : { ...j, booked_in_name: "" };
}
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
    w.add(`(j.jobsheet_no ILIKE ? OR j.ref_jobsheet_no ILIKE ? OR j.customer_name ILIKE ? OR j.phone ILIKE ? OR j.imei ILIKE ? OR j.model ILIKE ?
      OR EXISTS (SELECT 1 FROM jobsheet_devices d WHERE d.jobsheet_id = j.id AND (d.imei ILIKE ? OR d.model ILIKE ? OR d.ref_jobsheet_no ILIKE ?))
            OR EXISTS (SELECT 1 FROM partners pa WHERE pa.id = j.partner_id AND pa.company_name ILIKE ?)
            OR EXISTS (SELECT 1 FROM clients cl WHERE cl.id = j.client_id AND cl.client_name ILIKE ?))`, p, p, p, p, p, p, p, p, p, p, p);
  }
  if (q.repair_status) w.add("j.repair_status = ANY(?::smallint[])", String(q.repair_status).split(",").map(Number));
  if (q.call_type) w.add("j.call_type = ?", String(q.call_type));
  if (q.partner_id) w.add("j.partner_id = ?", Number(q.partner_id));
  if (q.client_id) w.add("j.client_id = ?", Number(q.client_id));
  if (q.device_status === "ready") w.add("j.device_status = 1 AND j.ready_for_handover");
  else if (q.device_status) w.add("j.device_status = ?", Number(q.device_status));
  if (q.invoiced === "1" || q.invoiced === "0") w.add("j.invoiced = ?", q.invoiced === "1");
  if (q.brand) w.add("j.brand = ?", String(q.brand));
  if (q.booked_in) w.add("j.booked_in = ?", String(q.booked_in));
  if (q.from) w.add("j.created_at >= ?::date", String(q.from));
  if (q.to) w.add("j.created_at < (?::date + 1)", String(q.to));
  if (q.ready === "1") w.add("j.device_status = 1 AND j.ready_for_handover");
  if (q.overdue === "1") w.add("j.device_status = 1 AND j.expected_delivery < CURRENT_DATE AND j.repair_status NOT IN (5,6,7,9)");

  const { page, pageSize, offset } = paging(req);
  const [{ rows }, count] = await Promise.all([
    query(`SELECT j.id, j.jobsheet_no, j.title, j.customer_name, j.phone, j.device_type, j.brand, j.model, j.imei,
                  j.repair_status, j.device_status, j.ready_for_handover, j.invoiced, j.expected_delivery, j.estimated_cost, j.created_at,
                  j.call_type, j.booked_in, j.booked_in_name, j.ref_jobsheet_no,
                  (SELECT count(*) FROM jobsheet_devices d WHERE d.jobsheet_id = j.id)::int AS extra_devices, (SELECT company_name FROM partners pa WHERE pa.id = j.partner_id) AS partner_name,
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
    `SELECT j.id, j.jobsheet_no, j.customer_name, j.phone,
            COALESCE(dv.brand, j.brand) AS brand, COALESCE(dv.model, j.model) AS model, COALESCE(dv.problems, j.problems) AS problems,
            COALESCE(dv.device_type, j.device_type) AS device_type, COALESCE(dv.identifier_type, j.identifier_type) AS identifier_type,
            CASE WHEN dv.id IS NULL THEN j.device_config ELSE '' END AS device_config, CASE WHEN dv.id IS NULL THEN j.device_color ELSE '' END AS device_color,
            j.repair_status, j.device_status, dv.position AS device_position,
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
     LEFT JOIN LATERAL (
       SELECT d.* FROM jobsheet_devices d WHERE d.jobsheet_id = j.id AND lower(d.imei) = lower($1) AND lower(j.imei) <> lower($1) LIMIT 1
     ) dv ON true
     WHERE (lower(j.imei) = lower($1) OR dv.id IS NOT NULL) AND j.id <> $2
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
    parts: parts.rows, engineer_name: engineer.rows[0]?.name ?? null, devices: await devicesOf({ query }, id),
  });
});

/** Insert one job sheet (with its customer, first timeline entry and optional internal note). Used by the form and the Excel import. */
async function createJobsheet(c: Tx, input: JobIn, userId: number | null, receivedOn?: string | null) {
  const data = normBooked(input);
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
  // An imported job keeps the day it was received (time of day = now, so same-day jobs stay in order).
  const row: Record<string, unknown> = { ...fields, customer_id, jobsheet_no };
  const keys = Object.keys(row);
  const values = keys.map((k) => row[k]);
  const cols = [...keys], params = keys.map((_, i) => `$${i + 1}`);
  if (receivedOn) { cols.push("created_at"); values.push(receivedOn); params.push(`($${values.length}::date + localtime)::timestamptz`); }
  const { rows } = await c.query(`INSERT INTO jobsheets (${cols.join(",")}) VALUES (${params.join(",")}) RETURNING *`, values);
  await c.query(
    `INSERT INTO jobsheet_updates (jobsheet_id, repair_status, device_status, remarks, technician_remarks, user_id, created_at)
     VALUES ($1, 1, 1, $2, $3, $4, $5)`,
    [rows[0].id, data.remarks, data.technician_remarks, userId, rows[0].created_at]
  );
  if (internal_note) await c.query("INSERT INTO jobsheet_notes (jobsheet_id, user_id, body) VALUES ($1,$2,$3)", [rows[0].id, userId, internal_note]);
  return rows[0];
}

/** More devices handed over on the same visit: listed under this job sheet (device 1 is the job sheet's own device). */
const extraDeviceSchema = z.object({
  id: z.coerce.number().int().positive().optional(),
  device_type: str, brand: z.string().trim().min(1, "Brand is required for every device"), model: str,
  identifier_type: z.enum(["IMEI", "Serial No"]).default("IMEI"), imei: str,
  problems: strList, remarks: str, ref_jobsheet_no: z.string().trim().max(60).default(""),
});
type ExtraDevice = z.infer<typeof extraDeviceSchema>;
const extraDevices = z.array(extraDeviceSchema).max(19, "Add up to 20 devices on one job sheet");
const createSchema = jobsheetSchema.extend({ extra_devices: extraDevices.default([]) });
// Edits only touch the devices when the list is sent (older app versions don't send it).
const updateSchema = jobsheetSchema.extend({ extra_devices: extraDevices.optional() });

/**
 * Save the extra devices of a job sheet: update those with an id, add new ones, remove the ones left out.
 * A device's own repair status is kept when its details are edited.
 */
async function saveDevices(c: Tx, jobId: number, devices: ExtraDevice[]) {
  for (const [i, d] of devices.entries()) {
    if (d.identifier_type === "IMEI") {
      d.imei = d.imei.replace(/\s/g, "");
      if (d.imei && !/^\d{15}$/.test(d.imei)) throw new HttpError(400, `Device ${i + 2}: IMEI must be exactly 15 digits. Choose S/N for serial numbers.`);
    } else if (d.imei.length > 50) throw new HttpError(400, `Device ${i + 2}: serial number is too long`);
  }
  const keep = devices.filter((d) => d.id).map((d) => d.id!);
  await c.query("DELETE FROM jobsheet_devices WHERE jobsheet_id = $1 AND NOT (id = ANY($2::int[]))", [jobId, keep]);
  for (const [i, d] of devices.entries()) {
    const v = [d.device_type, d.brand, d.model, d.identifier_type, d.imei, d.problems, d.remarks, d.ref_jobsheet_no, i + 2];
    const upd = d.id ? await c.query(
      `UPDATE jobsheet_devices SET device_type=$3, brand=$4, model=$5, identifier_type=$6, imei=$7, problems=$8, remarks=$9, ref_jobsheet_no=$10, position=$11
       WHERE id = $1 AND jobsheet_id = $2`, [d.id, jobId, ...v]) : null;
    if (!upd?.rowCount) {
      await c.query(
        `INSERT INTO jobsheet_devices (jobsheet_id, device_type, brand, model, identifier_type, imei, problems, remarks, ref_jobsheet_no, position)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [jobId, ...v]);
    }
  }
}
const devicesOf = (c: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> }, jobId: number) => c.query(
  `SELECT d.*, u.name AS status_user_name FROM jobsheet_devices d LEFT JOIN users u ON u.id = d.status_user_id
   WHERE d.jobsheet_id = $1 ORDER BY d.position, d.id`, [jobId]).then((r) => r.rows);

jobsheetsRouter.post("/", async (req, res) => {
  const { extra_devices, ...data } = parse(createSchema, req.body);
  const created = await tx(async (c) => {
    const job = await createJobsheet(c, data, req.user?.id ?? null);
    await saveDevices(c, job.id, extra_devices.map(({ id: _id, ...d }) => d));
    return { ...job, devices: await devicesOf(c, job.id) };
  });
  res.status(201).json(created);
});

// ───────── Excel import ─────────
// The browser reads the sheet and sends one object per row (keys = the template's columns). With dry_run the server only
// checks the rows and says what would happen; without it, every good row becomes a job sheet in one transaction.
const IMPORT_SERVICE_TYPES = ["Walk-In", "Pickup", "On-Site", "Repeated"];
const IMPORT_DEVICE_TYPES = ["Smart Phone", "Featured Phone", "Tablet", "Laptop", "Smart Watch", "Others"];
const IMPORT_WARRANTY = ["No Warranty", "Manufacturer", "Service"];
const importSchema = z.object({
  file_name: z.string().trim().max(200).default(""),
  dry_run: z.boolean().default(false),
  rows: z.array(z.record(z.string(), z.unknown())).min(1, "The sheet has no rows").max(2000, "Import up to 2000 rows at a time"),
});
const cell = (v: unknown) => (v == null ? "" : String(v).trim());
const key = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
/** Match a value to one of the allowed options, ignoring case, spaces and punctuation ("smartphone" → "Smart Phone"). */
const pick = (v: string, options: readonly string[], aliases: Record<string, string> = {}) => {
  if (!v) return "";
  const k = key(v);
  return options.find((o) => key(o) === k) ?? aliases[k] ?? null;
};
const list = (v: string) => v.split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);
const tenDigits = (v: string) => { const d = v.replace(/\D/g, ""); return d.length === 12 && d.startsWith("91") ? d.slice(2) : d.length === 11 && d.startsWith("0") ? d.slice(1) : d; };

jobsheetsRouter.post("/import", async (req, res) => {
  const body = parse(importSchema, req.body);
  const [partners, clients, brands] = await Promise.all([
    query("SELECT id, partner_type, company_name, mobile FROM partners"),
    query("SELECT id, client_name FROM clients"),
    query("SELECT name FROM brands"),
  ]);
  const brandName = new Map(brands.rows.map((b) => [key(b.name), b.name as string]));
  const seenImei = new Set<string>();
  const imeis = body.rows.map((r) => cell(r.imei).replace(/\s/g, "")).filter(Boolean);
  // A device that already has an unfinished job sheet is most likely a duplicate row.
  const openJobs = new Map(
    (await query(
      `SELECT j.imei, j.jobsheet_no FROM jobsheets j
       WHERE j.imei = ANY($1::text[]) AND COALESCE((SELECT u.repair_status FROM jobsheet_updates u WHERE u.jobsheet_id = j.id ORDER BY u.id DESC LIMIT 1), 1) NOT IN (5,6,7,9)
         AND j.delivered_at IS NULL`,
      [imeis]
    )).rows.map((r) => [r.imei, r.jobsheet_no])
  );

  const checked = body.rows.map((raw, i) => {
    const row = i + 2; // row 1 is the heading row
    const g = (k: string) => cell(raw[k]);
    const problems: string[] = [];
    const call_type = pick(g("call_type"), CALL_TYPES, { walkin: "Direct Walk-In", direct: "Direct Walk-In", corporate: "Corporate Client", client: "Corporate Client", am: "Account Manager" }) || "Direct Walk-In";
    if (call_type === null || call_type === "Sales Lead") problems.push(`"${g("call_type")}" is not a known way the job came in (use Direct Walk-In, Dealer, Freelancer, Account Manager or Corporate Client)`);
    const ct = (call_type ?? "Direct Walk-In") as JobIn["call_type"];

    let partner_id: number | null = null, client_id: number | null = null;
    const partnerName = g("partner");
    if (ct === "Dealer" || ct === "Freelancer" || ct === "Account Manager") {
      if (!partnerName) problems.push(`Partner is required for ${ct} jobs`);
      else {
        const pk = key(partnerName), pm = tenDigits(partnerName);
        const p = partners.rows.find((x) => x.partner_type === ct && (key(x.company_name) === pk || (pm.length === 10 && tenDigits(x.mobile ?? "") === pm)));
        if (p) partner_id = p.id; else problems.push(`No ${ct.toLowerCase()} named "${partnerName}" (add them under Partners & clients first)`);
      }
    }
    const clientName = g("client");
    if (clientName && (ct === "Corporate Client" || ct === "Freelancer" || ct === "Account Manager")) {
      const cl = clients.rows.find((x) => key(x.client_name) === key(clientName));
      if (cl) client_id = cl.id; else problems.push(`No client named "${clientName}" (add it under Partners & clients first)`);
    } else if (ct === "Corporate Client") problems.push("Client is required for Corporate Client jobs");

    const service = pick(g("service_type"), IMPORT_SERVICE_TYPES, { walkin: "Walk-In", onsite: "On-Site", pickup: "Pickup", repeat: "Repeated" });
    if (service === null) problems.push(`Service type "${g("service_type")}" is not one of ${IMPORT_SERVICE_TYPES.join(", ")}`);
    const device = pick(g("device_type"), IMPORT_DEVICE_TYPES, { mobile: "Smart Phone", phone: "Smart Phone", smartphones: "Smart Phone", featurephone: "Featured Phone", watch: "Smart Watch", tab: "Tablet" });
    if (device === null) problems.push(`Device type "${g("device_type")}" is not one of ${IMPORT_DEVICE_TYPES.join(", ")}`);
    const warranty = pick(g("warranty_type"), IMPORT_WARRANTY, { no: "No Warranty", none: "No Warranty", nowarranty: "No Warranty", inwarranty: "Manufacturer", manufacturerwarranty: "Manufacturer", servicewarranty: "Service" });
    if (warranty === null) problems.push(`Warranty "${g("warranty_type")}" is not one of ${IMPORT_WARRANTY.join(", ")}`);
    // Nothing / HMD, or any other portal name → "Others" with that name.
    const bookedRaw = g("booked_in");
    const bookedKnown = bookedRaw ? pick(bookedRaw, BOOKED_IN, { hmdglobal: "HMD", nokia: "HMD", cmf: "Nothing", other: "Others", none: "" }) : "";
    const bookedIn = bookedKnown ?? "Others";
    const bookedName = bookedKnown === null ? bookedRaw : "";
    if (bookedIn === "Others" && !bookedName) problems.push("Booked in “Others” needs the brand or partner — write the name itself in that column");
    const t = g("title").toLowerCase().replace(/[\s.]/g, "");
    const title = ({ mr: "Mr.", mrs: "Mrs.", ms: "Ms.", miss: "Ms.", "m/s": "M/S.", messrs: "M/S." } as Record<string, string>)[t] ?? "";

    const imei = g("imei").replace(/\s/g, "");
    const identifier_type: JobIn["identifier_type"] = !imei || /^\d+$/.test(imei) ? "IMEI" : "Serial No";
    const brandIn = g("brand");
    const date = (k: string) => { const v = g(k); if (!v) return null; if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v; problems.push(`${k === "received_on" ? "Received date" : "Expected delivery"} "${v}" is not a date`); return null; };
    const received_on = date("received_on");
    if (received_on && received_on > new Date().toISOString().slice(0, 10)) problems.push("Received date is in the future");
    const advance = g("advance_paid").replace(/[₹,\s]/g, "");
    if (advance && !Number.isFinite(Number(advance))) problems.push(`Advance paid "${g("advance_paid")}" is not a number`);

    const parsed = jobsheetSchema.safeParse({
      title, customer_name: g("customer_name"), phone: tenDigits(g("phone")), alt_phone: tenDigits(g("alt_phone")),
      email: g("email"), address: g("address"), state: g("state"),
      service_type: service || (ct === "Direct Walk-In" ? "Walk-In" : "Pickup"), device_type: device || "Smart Phone",
      brand: brandName.get(key(brandIn)) ?? brandIn, model: g("model"), imei, identifier_type,
      warranty_type: warranty || "No Warranty", device_config: g("device_config"), device_color: g("device_color"),
      estimated_cost: g("estimated_cost"), advance_paid: advance || 0, expected_delivery: date("expected_delivery"),
      problems: list(g("problems")), symptoms: list(g("symptoms")), accessories: list(g("accessories")),
      remarks: g("remarks"), reference: g("reference"), internal_note: g("internal_note") || undefined,
      call_type: ct, partner_id, client_id, booked_in: bookedIn || "", booked_in_name: bookedName, ref_jobsheet_no: g("ref_jobsheet_no"),
    });
    if (!parsed.success) problems.push(...parsed.error.issues.map((x) => x.message));
    const phone = tenDigits(g("phone")), alt = tenDigits(g("alt_phone"));
    if (g("phone") && !/^\d{10}$/.test(phone)) problems.push(`Mobile number "${g("phone")}" must be 10 digits`);
    if (alt && !/^\d{10}$/.test(alt)) problems.push(`Alternate number "${g("alt_phone")}" must be 10 digits`);
    if (identifier_type === "IMEI" && imei && !/^\d{15}$/.test(imei)) problems.push(`IMEI "${imei}" must be exactly 15 digits (or put letters for a serial number)`);
    const base = { row, customer_name: g("customer_name"), phone: g("phone"), device: [brandIn, g("model")].filter(Boolean).join(" "), imei };
    if (problems.length || !parsed.success) return { ...base, status: "error" as const, message: problems.join("; ") };
    if (imei && seenImei.has(imei)) return { ...base, status: "duplicate" as const, message: "Same IMEI / serial is repeated in this file" };
    if (imei && openJobs.has(imei)) return { ...base, status: "duplicate" as const, message: `Already has an open job sheet (${openJobs.get(imei)})` };
    if (imei) seenImei.add(imei);
    const isNewBrand = !brandName.has(key(brandIn));
    return { ...base, status: "ok" as const, message: isNewBrand ? `New brand "${brandIn}" (not in Brands & models yet)` : undefined, data: parsed.data, received_on };
  });

  const ok = checked.filter((c) => c.status === "ok");
  const summary = { ok: ok.length, duplicate: checked.filter((c) => c.status === "duplicate").length, error: checked.filter((c) => c.status === "error").length };
  const strip = checked.map(({ data, received_on, ...rest }: any) => rest);
  if (body.dry_run) return res.json({ summary, rows: strip });
  if (!ok.length) throw new HttpError(400, "Nothing to import: every row is a duplicate or has an error");

  const created = await tx(async (c) => {
    const out: { id: number; jobsheet_no: string }[] = [];
    for (const r of ok) {
      try {
        const j = await createJobsheet(c, r.data!, req.user?.id ?? null, r.received_on);
        out.push({ id: j.id, jobsheet_no: j.jobsheet_no });
      } catch (e) {
        throw new HttpError(400, `Row ${r.row}: ${(e as Error).message.replace(/\.$/, "")}. Nothing was imported.`);
      }
    }
    return out;
  });
  res.status(201).json({ summary, created });
});

jobsheetsRouter.put("/:id", async (req, res) => {
  const id = idParam(req);
  const { extra_devices, ...parsed } = parse(updateSchema, req.body);
  const data = normBooked(parsed);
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
    if (extra_devices) await saveDevices(c, id, extra_devices);
    return { ...rows[0], devices: await devicesOf(c, id) };
  });
  res.json(updated);
});

/** Optional status for one of the extra devices (null = follows the job sheet's status again). Logged on the job's timeline. */
const deviceStatusSchema = z.object({
  repair_status: z.coerce.number().int().min(1).max(9).nullable(),
  note: z.string().trim().max(500).default(""),
});
jobsheetsRouter.post("/:id/devices/:deviceId/status", async (req, res) => {
  const id = idParam(req);
  const deviceId = Number(req.params.deviceId);
  if (!Number.isInteger(deviceId) || deviceId <= 0) throw new HttpError(400, "Invalid device");
  const s = parse(deviceStatusSchema, req.body);
  const result = await tx(async (c) => {
    const { rows } = await c.query(
      `UPDATE jobsheet_devices SET repair_status = $3, status_note = $4, status_updated_at = now(), status_user_id = $5
       WHERE id = $2 AND jobsheet_id = $1 RETURNING *`, [id, deviceId, s.repair_status, s.repair_status ? s.note : "", req.user?.id ?? null]);
    const d = rows[0];
    if (!d) throw new HttpError(404, "Device not found on this job sheet");
    const job = (await c.query("SELECT repair_status, device_status, ready_for_handover FROM jobsheets WHERE id = $1", [id])).rows[0];
    const what = `Device ${d.position} · ${[d.brand, d.model].filter(Boolean).join(" ")}: ${s.repair_status ? REPAIR_LABELS[s.repair_status] : "follows the job status"}`;
    await c.query(
      `INSERT INTO jobsheet_updates (jobsheet_id, repair_status, device_status, remarks, technician_remarks, user_id, ready_for_handover)
       VALUES ($1,$2,$3,$4,'',$5,$6)`,
      [id, job.repair_status, job.device_status, s.note ? `${what} — ${s.note}` : what, req.user?.id ?? null, job.ready_for_handover]);
    return devicesOf(c, id);
  });
  res.json({ devices: result });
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
