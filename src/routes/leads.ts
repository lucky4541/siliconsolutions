import { randomBytes } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import { can } from "../auth.js";
import { pool, query, tx } from "../db.js";
import {
  HttpError, Where, checkMobile, computeTotals, getSetting, idParam, money, nextNumber, optDate, paging, parse, str, upsertCustomer,
} from "../lib.js";
import { leadEvent, notifyPermission, notifyUsers } from "../notify.js";

/*
 * Sales lead → quotation → customer approval → sales approval → pickup → job sheet.
 *
 *   new ─(admin quotes)→ quoted ─(sales shares link)→ shared ─(customer)→ customer_approved ─(sales approves)→ approved
 *                                                             ├→ customer_rejected                                │
 *                                                             └→ revision ─(admin re-quotes)→ quoted …           pickup
 *   any open state ─(close)→ closed                                                         (admin receives) → in_service
 *   in_service ─(job sheet delivered + invoiced, or "mark completed" after delivery)→ completed
 */

type Db = Pick<import("pg").PoolClient, "query">;

/**
 * Close the lead automatically once its job sheet is delivered AND invoiced.
 * Called after job sheet status changes and after service invoices are created or deleted.
 */
export async function syncLeadCompletion(db: Db, jobsheetId: number | null | undefined) {
  if (!jobsheetId) return;
  const r = (await db.query(
    `SELECT l.id, l.lead_no, l.status, l.sales_user_id, l.customer_name, j.jobsheet_no, j.device_status, j.invoiced
     FROM leads l JOIN jobsheets j ON j.id = l.jobsheet_id WHERE j.id = $1`, [jobsheetId]
  )).rows[0];
  if (!r) return;
  const done = r.device_status === 2 && r.invoiced;
  if (r.status === "in_service" && done) {
    await db.query("UPDATE leads SET status = 'completed', completed_at = now(), updated_at = now() WHERE id = $1", [r.id]);
    await leadEvent(db, r.id, "completed", `Job completed: ${r.jobsheet_no} delivered and invoiced`, { name: "System" });
    await notifyUsers([r.sales_user_id], { title: `Completed · ${r.lead_no}`, body: `${r.customer_name}'s repair is delivered and invoiced`, link: `/leads/${r.id}` }, db);
  } else if (r.status === "completed" && !r.invoiced && r.device_status !== 2) {
    // Undo only when the job really went back (e.g. invoice deleted and device not delivered)
    await db.query("UPDATE leads SET status = 'in_service', completed_at = NULL, updated_at = now() WHERE id = $1", [r.id]);
    await leadEvent(db, r.id, "reopened", "Job reopened at the service center", { name: "System" });
  }
}

export const LEAD_STATUSES = ["new", "quoted", "shared", "customer_approved", "customer_rejected", "revision", "approved", "pickup", "in_service", "completed", "closed"] as const;
type Status = (typeof LEAD_STATUSES)[number];

const inr = (n: number) => "₹" + Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const seesAll = (req: Request) => can(req, "leads.view_all") || can(req, "quotations.manage");
const actor = (req: Request) => ({ id: req.user!.id, name: req.user!.name });

/** Load a lead the current user is allowed to see (sales people only see their own). */
async function loadLead(req: Request, id: number, db: Pick<import("pg").PoolClient, "query"> = pool) {
  const { rows } = await db.query("SELECT * FROM leads WHERE id = $1", [id]);
  const lead = rows[0];
  if (!lead) throw new HttpError(404, "Lead not found");
  if (!seesAll(req) && lead.sales_user_id !== req.user!.id) throw new HttpError(404, "Lead not found");
  return lead;
}

/** The sales person who owns the lead, or anyone who prepares quotations, may act on its behalf. */
function assertOwnerOrAdmin(req: Request, lead: { sales_user_id: number | null }) {
  if (lead.sales_user_id === req.user!.id || can(req, "quotations.manage")) return;
  throw new HttpError(403, "Only the sales person for this lead can do this");
}

function assertStatus(lead: { status: Status }, allowed: Status[], message: string) {
  if (!allowed.includes(lead.status)) throw new HttpError(409, message);
}

const photo = z.string().regex(/^data:image\/(jpeg|png|webp);base64,/, "must be an image").max(1_500_000, "photo is too large");

const leadSchema = z.object({
  title: str,
  customer_name: z.string().trim().min(1, "Customer name is required"),
  phone: z.string().trim().min(5, "Customer phone is required"),
  alt_phone: str, email: str, address: str, state: str,
  device_type: str,
  brand: z.string().trim().min(1, "Brand is required"),
  model: str, imei: str, device_color: str,
  problems: z.array(z.string().trim()).default([]),
  symptoms: z.array(z.string().trim()).default([]),
  description: z.string().trim().min(1, "Describe the problem"),
  expected_price: z.coerce.number().min(0).nullable().optional(),
});

export const leadsRouter = Router();

// ───────── list + counts ─────────
leadsRouter.get("/", async (req, res) => {
  const w = new Where();
  if (!seesAll(req)) w.add("l.sales_user_id = ?", req.user!.id);
  else if (req.query.sales_user_id) w.add("l.sales_user_id = ?", Number(req.query.sales_user_id));
  const search = String(req.query.search ?? "").trim();
  if (search) {
    const p = `%${search}%`;
    w.add("(l.lead_no ILIKE ? OR l.customer_name ILIKE ? OR l.phone ILIKE ? OR l.model ILIKE ? OR l.brand ILIKE ?)", p, p, p, p, p);
  }
  // counts per status ignore the status filter itself, so tabs always show their numbers
  const countWhere = new Where();
  countWhere.parts = [...w.parts];
  countWhere.params = [...w.params];
  if (req.query.status) w.add("l.status = ANY(?::text[])", String(req.query.status).split(","));

  const { page, pageSize, offset } = paging(req);
  const all = req.query.all === "1";
  const [{ rows }, total, counts] = await Promise.all([
    query(`SELECT l.id, l.lead_no, l.title, l.customer_name, l.phone, l.brand, l.model, l.device_type, l.status, l.problems, l.symptoms,
                  l.created_at, l.updated_at, l.jobsheet_id, l.pickup_mode, u.name AS sales_name,
                  q.total AS quote_total, q.version AS quote_version, q.status AS quote_status,
                  j.jobsheet_no, j.repair_status
           FROM leads l
           LEFT JOIN users u ON u.id = l.sales_user_id
           LEFT JOIN LATERAL (SELECT total, version, status FROM quotations WHERE lead_id = l.id ORDER BY version DESC LIMIT 1) q ON true
           LEFT JOIN jobsheets j ON j.id = l.jobsheet_id
           ${w.sql} ORDER BY l.updated_at DESC, l.id DESC ${all ? "LIMIT 500" : `LIMIT ${pageSize} OFFSET ${offset}`}`, w.params),
    query(`SELECT count(*) AS n FROM leads l ${w.sql}`, w.params),
    query(`SELECT l.status, count(*) AS n FROM leads l ${countWhere.sql} GROUP BY l.status`, countWhere.params),
  ]);
  res.json({ rows, total: total.rows[0].n, page, pageSize, counts: Object.fromEntries(counts.rows.map((r) => [r.status, r.n])) });
});

/** People who can own leads — for filters and for assigning a lead. */
leadsRouter.get("/sales-people", async (req, res) => {
  if (!seesAll(req)) return void res.json([{ id: req.user!.id, name: req.user!.name }]);
  const { rows } = await query(
    `SELECT u.id, u.name, u.phone, u.commission_rate FROM users u JOIN roles r ON r.id = u.role_id
     WHERE u.is_active AND ('leads.own' = ANY(r.permissions)) ORDER BY u.name`
  );
  res.json(rows);
});

// ───────── create ─────────
leadsRouter.post("/", async (req, res) => {
  if (!can(req, "leads.own") && !can(req, "quotations.manage")) throw new HttpError(403, "You can't create leads");
  const data = parse(leadSchema.extend({
    photos: z.array(photo).max(6, "up to 6 photos").default([]),
    sales_user_id: z.coerce.number().int().positive().optional(),
  }), req.body);
  checkMobile("Mobile number", data.phone, undefined, true);
  checkMobile("Alternate number", data.alt_phone);
  // Sales people always own what they create; admins may create on behalf of a sales person.
  const owner = can(req, "quotations.manage") && data.sales_user_id ? data.sales_user_id : req.user!.id;
  const lead = await tx(async (c) => {
    const lead_no = await nextNumber("lead", c);
    const { photos, sales_user_id: _ignored, ...fields } = data;
    const row: Record<string, unknown> = { ...fields, lead_no, sales_user_id: owner, expected_price: fields.expected_price ?? null };
    const keys = Object.keys(row);
    const { rows } = await c.query(
      `INSERT INTO leads (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`,
      keys.map((k) => row[k])
    );
    for (const p of photos) await c.query("INSERT INTO lead_photos (lead_id, data) VALUES ($1,$2)", [rows[0].id, p]);
    await leadEvent(c, rows[0].id, "created", "Lead created", actor(req));
    await notifyPermission("quotations.manage", {
      title: `New lead ${lead_no}`,
      body: `${req.user!.name}: ${data.customer_name} · ${data.brand} ${data.model} — needs a quotation`,
      link: `/leads/${rows[0].id}`,
    }, { except: req.user!.id, db: c });
    return rows[0];
  });
  res.status(201).json(lead);
});

/**
 * Repair progress of the job sheet a lead turned into. This is the only way a sales person sees a job sheet:
 * just the one created from their own lead, and without internal technician notes.
 */
async function jobTracking(jobsheetId: number) {
  const js = await query(
    `SELECT j.id, j.jobsheet_no, j.repair_status, j.device_status, j.ready_for_handover, j.invoiced, j.expected_delivery, j.delivered_at,
            j.estimated_cost, j.rejection_reason, j.created_at, j.updated_at,
            si.invoice_no, si.total AS invoice_total, si.payment_status, si.created_at AS invoiced_at
     FROM jobsheets j LEFT JOIN service_invoices si ON si.jobsheet_id = j.id
     WHERE j.id = $1 LIMIT 1`,
    [jobsheetId]
  );
  if (!js.rows[0]) return { rows: [] };
  const updates = await query(
    `SELECT repair_status, device_status, ready_for_handover, remarks, created_at FROM jobsheet_updates
     WHERE jobsheet_id = $1 ORDER BY created_at DESC, id DESC`,
    [jobsheetId]
  );
  return { rows: [{ ...js.rows[0], updates: updates.rows }] };
}

// ───────── detail ─────────
leadsRouter.get("/:id", async (req, res) => {
  const lead = await loadLead(req, idParam(req));
  const [sales, photos, quotes, events, jobsheet] = await Promise.all([
    query("SELECT id, name, phone, email FROM users WHERE id = $1", [lead.sales_user_id]),
    query("SELECT id, data, created_at FROM lead_photos WHERE lead_id = $1 ORDER BY id", [lead.id]),
    query(`SELECT q.*, u.name AS created_by_name FROM quotations q LEFT JOIN users u ON u.id = q.created_by
           WHERE q.lead_id = $1 ORDER BY q.version DESC`, [lead.id]),
    query("SELECT * FROM lead_events WHERE lead_id = $1 ORDER BY created_at DESC, id DESC", [lead.id]),
    lead.jobsheet_id ? jobTracking(lead.jobsheet_id) : Promise.resolve({ rows: [] }),
  ]);
  res.json({ ...lead, sales: sales.rows[0] ?? null, photos: photos.rows, quotations: quotes.rows, events: events.rows, jobsheet: jobsheet.rows[0] ?? null });
});

// ───────── edit details ─────────
leadsRouter.put("/:id", async (req, res) => {
  const id = idParam(req);
  const lead = await loadLead(req, id);
  if (can(req, "quotations.manage")) assertStatus(lead, ["new", "quoted", "shared", "customer_approved", "customer_rejected", "revision", "approved", "pickup"], "This lead can no longer be edited");
  else {
    assertOwnerOrAdmin(req, lead);
    assertStatus(lead, ["new", "revision"], "You can edit a lead only before it's quoted or when a revision is asked");
  }
  const data = parse(leadSchema, req.body);
  const keys = Object.keys(data) as (keyof typeof data)[];
  const { rows } = await query(
    `UPDATE leads SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1 RETURNING *`,
    [id, ...keys.map((k) => data[k] ?? null)]
  );
  await leadEvent(pool, id, "edited", "Lead details updated", actor(req));
  res.json(rows[0]);
});

leadsRouter.post("/:id/photos", async (req, res) => {
  const lead = await loadLead(req, idParam(req));
  assertOwnerOrAdmin(req, lead);
  const { data } = parse(z.object({ data: photo }), req.body);
  const count = await query("SELECT count(*) AS n FROM lead_photos WHERE lead_id = $1", [lead.id]);
  if (count.rows[0].n >= 6) throw new HttpError(400, "A lead can have up to 6 photos");
  const { rows } = await query("INSERT INTO lead_photos (lead_id, data) VALUES ($1,$2) RETURNING id, data, created_at", [lead.id, data]);
  res.status(201).json(rows[0]);
});

leadsRouter.delete("/:id/photos/:photoId", async (req, res) => {
  const lead = await loadLead(req, idParam(req));
  assertOwnerOrAdmin(req, lead);
  await query("DELETE FROM lead_photos WHERE id = $1 AND lead_id = $2", [Number(req.params.photoId), lead.id]);
  res.json({ ok: true });
});

// ───────── 1. Admin prepares a quotation ─────────
const quoteSchema = z.object({
  items: z.array(z.object({
    name: z.string().trim().min(1, "Item name is required"),
    price: z.coerce.number().min(0),
    qty: z.coerce.number().int().min(1).default(1),
    ref_id: z.coerce.number().int().positive().nullable().optional(),
  })).min(1, "Add at least one item"),
  service_charge: money,
  discount: money,
  valid_until: optDate,
  ready_in_days: z.coerce.number().int().min(0).max(365).nullable().optional(),
  warranty: str,
  note: str,
});

leadsRouter.post("/:id/quotations", async (req, res) => {
  if (!can(req, "quotations.manage")) throw new HttpError(403, "Only admins can prepare quotations");
  const id = idParam(req);
  const data = parse(quoteSchema, req.body);
  const quote = await tx(async (c) => {
    const lead = (await c.query("SELECT * FROM leads WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!lead) throw new HttpError(404, "Lead not found");
    assertStatus(lead, ["new", "revision", "quoted", "shared", "customer_rejected"], "This lead already has an approved quotation");
    const [tax, company] = await Promise.all([getSetting<{ gstRate: number }>("tax", c), getSetting<{ state: string }>("company", c)]);
    const interState = !!lead.state && !!company.state && lead.state.trim().toLowerCase() !== company.state.trim().toLowerCase();
    const t = computeTotals(data.items, { gstRate: tax.gstRate ?? 18, serviceCharge: data.service_charge, discount: data.discount, interState });
    await c.query("UPDATE quotations SET status = 'superseded' WHERE lead_id = $1 AND status IN ('active','revision','customer_rejected')", [id]);
    const version = Number((await c.query("SELECT COALESCE(MAX(version),0) + 1 AS v FROM quotations WHERE lead_id = $1", [id])).rows[0].v);
    const items = t.items.map((it, i) => ({ name: it.name, price: it.price, qty: it.qty, total: it.total, ref_id: data.items[i].ref_id ?? null }));
    const { rows } = await c.query(
      `INSERT INTO quotations (lead_id, version, items, service_charge, discount, subtotal, cgst, sgst, igst, total_gst, total,
                               valid_until, ready_in_days, warranty, note, public_token, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
      [id, version, JSON.stringify(items), data.service_charge, t.discount, t.subtotal, t.cgst, t.sgst, t.igst, t.total_gst, t.total,
       data.valid_until ?? null, data.ready_in_days ?? null, data.warranty, data.note, randomBytes(18).toString("base64url"), req.user!.id]
    );
    await c.query("UPDATE leads SET status = 'quoted', updated_at = now() WHERE id = $1", [id]);
    await leadEvent(c, id, "quoted", `Quotation v${version} prepared: ${inr(t.total)}`, actor(req));
    await notifyUsers([lead.sales_user_id], {
      title: `Quotation ready · ${lead.lead_no}`,
      body: `${lead.customer_name}: ${inr(t.total)}. Share the link with the customer for approval.`,
      link: `/leads/${id}`,
    }, c);
    return rows[0];
  });
  res.status(201).json(quote);
});

// ───────── 2. Sales person shares the link with the customer ─────────
leadsRouter.post("/:id/share", async (req, res) => {
  const id = idParam(req);
  const lead = await loadLead(req, id);
  assertOwnerOrAdmin(req, lead);
  assertStatus(lead, ["quoted", "shared"], "There's no quotation waiting to be shared");
  if (lead.status === "quoted") {
    await query("UPDATE leads SET status = 'shared', updated_at = now() WHERE id = $1", [id]);
    await leadEvent(pool, id, "shared", "Quotation link sent to the customer", actor(req));
  }
  res.json({ ok: true });
});

// ───────── 3. Sales person decides (after the customer replied) ─────────
leadsRouter.post("/:id/decision", async (req, res) => {
  const id = idParam(req);
  const { action, note } = parse(z.object({ action: z.enum(["approve", "revision", "close"]), note: str }), req.body);
  const result = await tx(async (c) => {
    const lead = await loadLead(req, id, c);
    assertOwnerOrAdmin(req, lead);
    const who = req.user!.name;
    if (action === "approve") {
      assertStatus(lead, ["customer_approved"], "Waiting for the customer to approve the quotation on their link");
      await c.query("UPDATE leads SET status = 'approved', approved_at = now(), updated_at = now() WHERE id = $1", [id]);
      await leadEvent(c, id, "approved", note ? `Deal approved: ${note}` : "Deal approved and sent to the service center", actor(req));
      await notifyPermission("quotations.manage", {
        title: `Deal approved · ${lead.lead_no}`,
        body: `${who} approved ${lead.customer_name}'s repair. Arrange the device pickup.`,
        link: `/leads/${id}`,
      }, { except: req.user!.id, db: c });
    } else if (action === "revision") {
      assertStatus(lead, ["quoted", "shared", "customer_approved", "customer_rejected"], "This lead can't be sent back for revision now");
      if (!note) throw new HttpError(400, "Say what should change in the quotation");
      await c.query("UPDATE quotations SET status = 'revision' WHERE lead_id = $1 AND status IN ('active','customer_approved','customer_rejected')", [id]);
      await c.query("UPDATE leads SET status = 'revision', updated_at = now() WHERE id = $1", [id]);
      await leadEvent(c, id, "revision", `Revision asked: ${note}`, actor(req));
      await notifyPermission("quotations.manage", {
        title: `Revision asked · ${lead.lead_no}`, body: `${who}: ${note}`, link: `/leads/${id}`,
      }, { except: req.user!.id, db: c });
    } else {
      assertStatus(lead, ["new", "quoted", "shared", "customer_approved", "customer_rejected", "revision", "approved", "pickup"], "This lead is already closed or in service");
      if (!note) throw new HttpError(400, "Give a reason for closing the lead");
      await c.query("UPDATE leads SET status = 'closed', close_reason = $2, updated_at = now() WHERE id = $1", [id, note]);
      await leadEvent(c, id, "closed", `Lead closed: ${note}`, actor(req));
      await notifyPermission("quotations.manage", {
        title: `Lead closed · ${lead.lead_no}`, body: `${who}: ${note}`, link: `/leads/${id}`,
      }, { except: req.user!.id, db: c });
      if (lead.sales_user_id !== req.user!.id) {
        await notifyUsers([lead.sales_user_id], { title: `Lead closed · ${lead.lead_no}`, body: note, link: `/leads/${id}` }, c);
      }
    }
    return (await c.query("SELECT * FROM leads WHERE id = $1", [id])).rows[0];
  });
  res.json(result);
});

// ───────── 4. Pickup ─────────
leadsRouter.post("/:id/pickup", async (req, res) => {
  const id = idParam(req);
  const { mode, note } = parse(z.object({ mode: z.enum(["sales", "customer"]), note: str }), req.body);
  const lead = await loadLead(req, id);
  assertOwnerOrAdmin(req, lead);
  assertStatus(lead, ["approved", "pickup"], "The deal needs to be approved before pickup");
  await query("UPDATE leads SET status = 'pickup', pickup_mode = $2, pickup_note = $3, updated_at = now() WHERE id = $1", [id, mode, note]);
  const message = mode === "sales" ? `Device picked up by ${req.user!.name}` : "Customer will bring the device to the service center";
  await leadEvent(pool, id, "pickup", note ? `${message} · ${note}` : message, actor(req));
  await notifyPermission("quotations.manage", { title: `${lead.lead_no}: ${message}`, body: lead.customer_name, link: `/leads/${id}` }, { except: req.user!.id });
  res.json({ ok: true });
});

// ───────── 5. Admin receives the device → job sheet ─────────
leadsRouter.post("/:id/receive", async (req, res) => {
  if (!can(req, "quotations.manage")) throw new HttpError(403, "Only admins can receive devices from leads");
  const id = idParam(req);
  const extra = parse(z.object({
    imei: str, device_color: str, device_config: str, accessories: z.array(z.string()).default(["Transceiver"]),
    lock_type: z.enum(["none", "pin", "pattern"]).default("none"), lock_value: str,
    advance_paid: money, expected_delivery: optDate, technician_remarks: str,
  }), req.body);
  const out = await tx(async (c) => {
    const lead = (await c.query("SELECT * FROM leads WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!lead) throw new HttpError(404, "Lead not found");
    assertStatus(lead, ["approved", "pickup"], "Only approved leads can be received");
    const quote = (await c.query("SELECT * FROM quotations WHERE lead_id = $1 ORDER BY version DESC LIMIT 1", [id])).rows[0];
    const sales = (await c.query("SELECT name FROM users WHERE id = $1", [lead.sales_user_id])).rows[0];
    const customer_id = await upsertCustomer(c, {
      title: lead.title, name: lead.customer_name, phone: lead.phone, alt_phone: lead.alt_phone,
      email: lead.email, address: lead.address, state: lead.state,
    });
    const jobsheet_no = await nextNumber("jobsheet", c);
    const expected = extra.expected_delivery ?? (quote?.ready_in_days != null
      ? new Date(Date.now() + quote.ready_in_days * 864e5).toISOString().slice(0, 10) : null);
    const js = (await c.query(
      `INSERT INTO jobsheets (jobsheet_no, customer_id, title, customer_name, phone, alt_phone, email, address, state,
         service_type, device_type, brand, model, imei, device_color, device_config, warranty_type, estimated_cost, advance_paid,
         expected_delivery, problems, symptoms, accessories, lock_type, lock_value, remarks, technician_remarks, reference, lead_id, call_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30) RETURNING *`,
      [jobsheet_no, customer_id, lead.title, lead.customer_name, lead.phone, lead.alt_phone, lead.email, lead.address, lead.state,
       lead.pickup_mode === "sales" ? "Pickup" : "Walk-In", lead.device_type, lead.brand, lead.model, extra.imei || lead.imei,
       extra.device_color || lead.device_color, extra.device_config, "No Warranty", quote ? String(quote.total) : "",
       extra.advance_paid, expected, lead.problems, lead.symptoms ?? [], extra.accessories, extra.lock_type, extra.lock_value,
       `${lead.description}${quote ? `\nApproved quotation ${lead.lead_no} v${quote.version}: ${inr(quote.total)}` : ""}`,
       extra.technician_remarks, `Sales: ${sales?.name ?? "—"} (${lead.lead_no})`, id, "Sales Lead"]
    )).rows[0];
    await c.query(
      `INSERT INTO jobsheet_updates (jobsheet_id, repair_status, device_status, remarks, technician_remarks, user_id)
       VALUES ($1, 1, 1, $2, $3, $4)`, [js.id, `Received from sales lead ${lead.lead_no}`, extra.technician_remarks, req.user!.id]
    );
    await c.query("UPDATE leads SET status = 'in_service', jobsheet_id = $2, received_at = now(), received_by = $3, updated_at = now() WHERE id = $1",
      [id, js.id, req.user!.id]);
    await leadEvent(c, id, "received", `Device received · job sheet ${jobsheet_no} created`, actor(req));
    await notifyUsers([lead.sales_user_id], {
      title: `Device received · ${lead.lead_no}`, body: `Job sheet ${jobsheet_no} created for ${lead.customer_name}`, link: `/leads/${id}`,
    }, c);
    return { jobsheet_id: js.id, jobsheet_no };
  });
  res.json(out);
});

// ───────── 6. Mark completed (when there's no invoice, e.g. returned without repair) ─────────
leadsRouter.post("/:id/complete", async (req, res) => {
  const id = idParam(req);
  const { note } = parse(z.object({ note: str }), req.body);
  const lead = await loadLead(req, id);
  assertOwnerOrAdmin(req, lead);
  assertStatus(lead, ["in_service"], "Only leads in service can be completed");
  const js = (await query("SELECT jobsheet_no, device_status FROM jobsheets WHERE id = $1", [lead.jobsheet_id])).rows[0];
  if (!js || js.device_status !== 2) throw new HttpError(409, "The device hasn't been delivered to the customer yet");
  await query("UPDATE leads SET status = 'completed', completed_at = now(), updated_at = now() WHERE id = $1", [id]);
  await leadEvent(pool, id, "completed", note ? `Marked completed: ${note}` : `Marked completed (${js.jobsheet_no} delivered)`, actor(req));
  if (lead.sales_user_id !== req.user!.id) {
    await notifyUsers([lead.sales_user_id], { title: `Completed · ${lead.lead_no}`, body: lead.customer_name, link: `/leads/${id}` });
  }
  res.json({ ok: true });
});

leadsRouter.delete("/:id", async (req, res) => {
  if (!can(req, "quotations.manage")) throw new HttpError(403, "Only admins can delete leads");
  const id = idParam(req);
  const lead = await loadLead(req, id);
  if (["in_service", "completed"].includes(lead.status)) throw new HttpError(409, "This lead already has a job sheet and can't be deleted");
  await query("DELETE FROM leads WHERE id = $1", [id]);
  res.json({ ok: true });
});
