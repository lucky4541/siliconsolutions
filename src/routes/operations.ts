import { Router, type Request } from "express";
import type pg from "pg";
import { z } from "zod";
import { can } from "../auth.js";
import { query, tx } from "../db.js";
import { HttpError, Where, idParam, money, optDate, paging, parse, str } from "../lib.js";

const OPEN = [1, 2, 3, 4, 8];

async function nextDocNo(c: pg.PoolClient, table: string, col: string, prefix: string) {
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`doc:${table}:${prefix}`]);
  const p = `${prefix}-${new Date().getFullYear()}-`;
  const r = await c.query(`SELECT COALESCE(MAX((substring(${col} from '(\\d+)$'))::int), 0) AS n FROM ${table} WHERE ${col} LIKE $1`, [`${p}%`]);
  return `${p}${String(Number(r.rows[0].n) + 1).padStart(4, "0")}`;
}

/** Adds an internal line (technician note, not shown to the customer) to the job sheet's timeline without changing its status. */
async function jobTimeline(c: pg.PoolClient, jobsheetId: number, remarks: string, userId?: number | null) {
  await c.query(
    `INSERT INTO jobsheet_updates (jobsheet_id, repair_status, device_status, remarks, technician_remarks, user_id, ready_for_handover, internal)
     SELECT id, repair_status, device_status, '', $2, $3, ready_for_handover, true FROM jobsheets WHERE id = $1`,
    [jobsheetId, remarks, userId ?? null]
  );
}

// ═════════════════════════ Technician panel ═════════════════════════

export const technicianRouter = Router();

const TABS: Record<string, string> = {
  today: `j.repair_status = ANY('{1,2,3,4,8}') AND j.device_status = 1 AND (j.engineer_assigned_at::date = CURRENT_DATE OR j.expected_delivery <= CURRENT_DATE OR j.created_at::date = CURRENT_DATE)`,
  active: `j.repair_status IN (1,2) AND j.device_status = 1`,
  awaiting: `j.repair_status IN (3,4,8) AND j.device_status = 1`,
  completed: `j.repair_status = 5 AND COALESCE(j.updated_at, j.created_at) >= now() - interval '30 days'`,
  rwr: `j.repair_status IN (6,7,9) AND COALESCE(j.updated_at, j.created_at) >= now() - interval '30 days'`,
};

function engineerFilter(req: Request, w: Where) {
  const e = String(req.query.engineer ?? "me");
  if (e === "all") return;
  if (e === "unassigned") { w.add("j.engineer_id IS NULL"); return; }
  w.add("j.engineer_id = ?", e === "me" ? req.user!.id : Number(e));
}

technicianRouter.get("/", async (req, res) => {
  const tab = String(req.query.tab ?? "today");
  const base = new Where();
  engineerFilter(req, base);
  const search = String(req.query.search ?? "").trim();
  if (search) { const p = `%${search}%`; base.add("(j.jobsheet_no ILIKE ? OR j.customer_name ILIKE ? OR j.phone ILIKE ? OR j.model ILIKE ? OR j.imei ILIKE ?)", p, p, p, p, p); }

  // Counts for every tab (with the same engineer + search filter) in one go.
  const countSql = Object.entries(TABS).map(([k, cond]) => `count(*) FILTER (WHERE ${cond})::int AS ${k}`).join(", ");
  const counts = (await query(
    `SELECT ${countSql},
            count(*) FILTER (WHERE j.repair_status = ANY('{1,2,3,4,8}') AND j.device_status = 1 AND j.expected_delivery < CURRENT_DATE)::int AS overdue
     FROM jobsheets j ${base.sql}`, base.params)).rows[0];
  const unassigned = (await query(
    `SELECT count(*)::int AS n FROM jobsheets j WHERE j.engineer_id IS NULL AND j.repair_status = ANY('{1,2,3,4,8}') AND j.device_status = 1`)).rows[0].n;

  const w = new Where();
  if (tab === "unassigned") {
    w.add("j.engineer_id IS NULL AND j.repair_status = ANY('{1,2,3,4,8}') AND j.device_status = 1");
    if (search) { const p = `%${search}%`; w.add("(j.jobsheet_no ILIKE ? OR j.customer_name ILIKE ? OR j.phone ILIKE ? OR j.model ILIKE ? OR j.imei ILIKE ?)", p, p, p, p, p); }
  } else {
    engineerFilter(req, w);
    if (search) { const p = `%${search}%`; w.add("(j.jobsheet_no ILIKE ? OR j.customer_name ILIKE ? OR j.phone ILIKE ? OR j.model ILIKE ? OR j.imei ILIKE ?)", p, p, p, p, p); }
    w.add(TABS[tab] ?? TABS.today);
  }
  const { page, pageSize, offset } = paging(req);
  const order = tab === "completed" || tab === "rwr"
    ? "COALESCE(j.updated_at, j.created_at) DESC"
    : "(j.expected_delivery IS NULL), j.expected_delivery, j.created_at";
  const [{ rows }, total] = await Promise.all([
    query(`SELECT j.id, j.jobsheet_no, j.customer_name, j.phone, j.device_type, j.brand, j.model, j.imei, j.problems, j.symptoms,
                  j.repair_status, j.device_status, j.ready_for_handover, j.awaiting_reason, j.closure_reason, j.rejection_reason, j.review_status,
                  j.expected_delivery, j.created_at, j.updated_at, j.engineer_id, j.engineer_assigned_at, j.diagnosis, j.estimated_cost,
                  u.name AS engineer_name,
                  (SELECT vr.vendor FROM vendor_repairs vr WHERE vr.jobsheet_id = j.id AND vr.status = 'sent' ORDER BY vr.id DESC LIMIT 1) AS at_vendor,
                  (SELECT count(*) FROM jobsheet_notes n WHERE n.jobsheet_id = j.id)::int AS note_count
           FROM jobsheets j LEFT JOIN users u ON u.id = j.engineer_id ${w.sql}
           ORDER BY ${order}, j.id LIMIT ${pageSize} OFFSET ${offset}`, w.params),
    query(`SELECT count(*)::int AS n FROM jobsheets j ${w.sql}`, w.params),
  ]);
  res.json({ rows, total: total.rows[0].n, page, pageSize, counts: { ...counts, unassigned } });
});

/** Open jobs per engineer, for the admin view. */
technicianRouter.get("/workload", async (_req, res) => {
  const { rows } = await query(
    `SELECT u.id, u.name,
            count(j.id) FILTER (WHERE j.repair_status IN (1,2) AND j.device_status = 1)::int AS active,
            count(j.id) FILTER (WHERE j.repair_status IN (3,4,8) AND j.device_status = 1)::int AS awaiting,
            count(j.id) FILTER (WHERE j.repair_status = ANY('{1,2,3,4,8}') AND j.device_status = 1 AND j.expected_delivery < CURRENT_DATE)::int AS overdue,
            count(j.id) FILTER (WHERE j.repair_status = 5 AND COALESCE(j.updated_at, j.created_at) >= now() - interval '30 days')::int AS completed,
            count(j.id) FILTER (WHERE j.repair_status IN (6,7,9) AND COALESCE(j.updated_at, j.created_at) >= now() - interval '30 days')::int AS rwr
     FROM users u JOIN roles r ON r.id = u.role_id
     LEFT JOIN jobsheets j ON j.engineer_id = u.id
     WHERE u.is_active AND ('*' = ANY(r.permissions) OR 'jobsheets.manage' = ANY(r.permissions))
     GROUP BY u.id, u.name ORDER BY (count(j.id) FILTER (WHERE j.repair_status = ANY('{1,2,3,4,8}') AND j.device_status = 1)) DESC, u.name`
  );
  res.json({ rows });
});

/** Assign / pick up / hand over a job. */
technicianRouter.post("/:id/assign", async (req, res) => {
  if (!can(req, "jobsheets.manage")) throw new HttpError(403, "You don't have permission to assign jobs");
  const id = idParam(req);
  const d = parse(z.object({ engineer_id: z.coerce.number().int().positive().nullable() }), req.body);
  const out = await tx(async (c) => {
    const cur = (await c.query("SELECT engineer_id FROM jobsheets WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!cur) throw new HttpError(404, "Job sheet not found");
    let name = "";
    if (d.engineer_id) {
      const u = (await c.query("SELECT name FROM users WHERE id = $1 AND is_active", [d.engineer_id])).rows[0];
      if (!u) throw new HttpError(400, "That engineer isn't an active user");
      name = u.name;
    }
    if (cur.engineer_id === d.engineer_id) return { changed: false };
    await c.query("UPDATE jobsheets SET engineer_id = $2, engineer_assigned_at = CASE WHEN $2::int IS NULL THEN NULL ELSE now() END, updated_at = now() WHERE id = $1", [id, d.engineer_id]);
    await jobTimeline(c, id, d.engineer_id ? (d.engineer_id === req.user?.id ? `Picked up by ${name}` : `Assigned to ${name}`) : "Engineer removed", req.user?.id);
    return { changed: true, engineer_name: name };
  });
  res.json(out);
});

// ═════════════════════════ Vendor repairs ═════════════════════════

export const vendorRepairsRouter = Router();

const vrSchema = z.object({
  jobsheet_id: z.coerce.number().int().positive().nullable().optional(),
  item_type: z.enum(["device", "part"]).default("device"),
  description: z.string().trim().min(1, "Say what is being sent").max(300),
  serial_no: z.string().trim().max(80).default(""),
  problem: str,
  vendor: z.string().trim().min(1, "Vendor is required").max(200),
  vendor_phone: z.string().trim().max(40).default(""),
  sent_date: optDate,
  expected_date: optDate,
  sent_with: z.string().trim().max(200).default(""),
  estimated_cost: money,
  remarks: str,
});

const VR_SELECT = `
  SELECT vr.*, j.jobsheet_no, j.customer_name, j.phone AS customer_phone, u.name AS user_name,
         COALESCE((SELECT sum(p.amount) FROM vendor_repair_payments p WHERE p.vendor_repair_id = vr.id), 0)::numeric(12,2) AS paid,
         (CASE WHEN vr.status = 'returned' THEN vr.final_cost ELSE 0 END
           - COALESCE((SELECT sum(p.amount) FROM vendor_repair_payments p WHERE p.vendor_repair_id = vr.id), 0))::numeric(12,2) AS due
  FROM vendor_repairs vr
  LEFT JOIN jobsheets j ON j.id = vr.jobsheet_id
  LEFT JOIN users u ON u.id = vr.user_id`;

const VR_TABS: Record<string, string> = {
  pending: "vr.status = 'sent'",
  returned: "vr.status = 'returned' AND vr.returned_date >= CURRENT_DATE - 60",
  payments: `vr.status = 'returned' AND vr.final_cost > COALESCE((SELECT sum(p.amount) FROM vendor_repair_payments p WHERE p.vendor_repair_id = vr.id), 0)`,
  history: "TRUE",
};

vendorRepairsRouter.get("/", async (req, res) => {
  const tab = String(req.query.tab ?? "pending");
  const w = new Where();
  w.add(VR_TABS[tab] ?? VR_TABS.pending);
  const search = String(req.query.search ?? "").trim();
  if (search) { const p = `%${search}%`; w.add("(vr.vr_no ILIKE ? OR vr.vendor ILIKE ? OR vr.description ILIKE ? OR vr.serial_no ILIKE ? OR j.jobsheet_no ILIKE ? OR j.customer_name ILIKE ?)", p, p, p, p, p, p); }
  if (req.query.vendor) w.add("vr.vendor = ?", String(req.query.vendor));
  if (req.query.jobsheet_id) w.add("vr.jobsheet_id = ?", Number(req.query.jobsheet_id));
  const { page, pageSize, offset } = paging(req);
  const order = tab === "pending" ? "(vr.expected_date IS NULL), vr.expected_date, vr.sent_date" : "COALESCE(vr.returned_date, vr.sent_date) DESC, vr.id DESC";
  const [{ rows }, total, counts] = await Promise.all([
    query(`${VR_SELECT} ${w.sql} ORDER BY ${order} LIMIT ${pageSize} OFFSET ${offset}`, w.params),
    query(`SELECT count(*)::int AS n FROM vendor_repairs vr LEFT JOIN jobsheets j ON j.id = vr.jobsheet_id ${w.sql}`, w.params),
    query(`SELECT count(*) FILTER (WHERE ${VR_TABS.pending})::int AS pending,
                  count(*) FILTER (WHERE vr.status = 'sent' AND vr.expected_date < CURRENT_DATE)::int AS overdue,
                  count(*) FILTER (WHERE ${VR_TABS.returned})::int AS returned,
                  count(*) FILTER (WHERE ${VR_TABS.payments})::int AS payments,
                  count(*)::int AS history,
                  COALESCE(sum(CASE WHEN vr.status = 'returned' THEN vr.final_cost ELSE 0 END), 0)
                    - COALESCE((SELECT sum(amount) FROM vendor_repair_payments), 0) AS due_total
           FROM vendor_repairs vr`),
  ]);
  res.json({ rows, total: total.rows[0].n, page, pageSize, counts: { ...counts.rows[0], due_total: Number(counts.rows[0].due_total) } });
});

/** What is out with / owed to each vendor. */
vendorRepairsRouter.get("/vendors", async (_req, res) => {
  const { rows } = await query(
    `SELECT vr.vendor,
            max(NULLIF(vr.vendor_phone, '')) AS phone,
            count(*) FILTER (WHERE vr.status = 'sent')::int AS at_vendor,
            count(*) FILTER (WHERE vr.status = 'sent' AND vr.expected_date < CURRENT_DATE)::int AS overdue,
            count(*) FILTER (WHERE vr.status = 'returned')::int AS returned,
            count(*) FILTER (WHERE vr.status = 'returned' AND vr.result = 'not_repaired')::int AS not_repaired,
            COALESCE(sum(vr.final_cost) FILTER (WHERE vr.status = 'returned'), 0)::numeric(12,2) AS billed,
            COALESCE(sum(p.paid), 0)::numeric(12,2) AS paid
     FROM vendor_repairs vr
     LEFT JOIN (SELECT vendor_repair_id, sum(amount) AS paid FROM vendor_repair_payments GROUP BY 1) p ON p.vendor_repair_id = vr.id
     WHERE vr.status <> 'cancelled'
     GROUP BY vr.vendor ORDER BY (COALESCE(sum(vr.final_cost) FILTER (WHERE vr.status = 'returned'), 0) - COALESCE(sum(p.paid), 0)) DESC, vr.vendor`
  );
  res.json({ rows: rows.map((r) => ({ ...r, due: Number(r.billed) - Number(r.paid) })) });
});

/** Vendor names already used anywhere (vendor repairs, job sheets, purchases, spare parts) for the picker. */
vendorRepairsRouter.get("/vendor-names", async (_req, res) => {
  const { rows } = await query(
    `SELECT name FROM (
       SELECT vendor AS name FROM vendor_repairs
       UNION SELECT vendor_name FROM jobsheets WHERE vendor_name <> ''
       UNION SELECT vendor FROM purchases
       UNION SELECT vendor FROM spare_parts WHERE vendor IS NOT NULL
     ) x WHERE trim(COALESCE(name, '')) <> '' ORDER BY lower(name) LIMIT 500`
  );
  res.json({ names: [...new Set(rows.map((r) => String(r.name).trim()))] });
});

vendorRepairsRouter.get("/:id", async (req, res) => {
  const id = idParam(req);
  const r = (await query(`${VR_SELECT} WHERE vr.id = $1`, [id])).rows[0];
  if (!r) throw new HttpError(404, "Vendor repair not found");
  const payments = await query(
    "SELECT p.*, u.name AS user_name FROM vendor_repair_payments p LEFT JOIN users u ON u.id = p.user_id WHERE p.vendor_repair_id = $1 ORDER BY p.pay_date, p.id", [id]);
  res.json({ ...r, payments: payments.rows });
});

/** Keep the job sheet's outsourcing fields (used by job profit) in step with its vendor repairs. */
async function syncJobVendor(c: pg.PoolClient, jobsheetId: number | null | undefined) {
  if (!jobsheetId) return;
  const agg = (await c.query(
    `SELECT string_agg(DISTINCT vendor, ', ') AS vendors,
            COALESCE(sum(CASE WHEN status = 'returned' THEN final_cost ELSE estimated_cost END), 0) AS cost, count(*)::int AS n
     FROM vendor_repairs WHERE jobsheet_id = $1 AND status <> 'cancelled'`, [jobsheetId])).rows[0];
  if (agg.n > 0) {
    await c.query("UPDATE jobsheets SET repair_outsourced = true, vendor_name = $2, vendor_cost = $3, updated_at = now() WHERE id = $1", [jobsheetId, agg.vendors, agg.cost]);
  }
}

vendorRepairsRouter.post("/", async (req, res) => {
  const d = parse(vrSchema, req.body);
  const out = await tx(async (c) => {
    if (d.jobsheet_id) {
      const j = (await c.query("SELECT id FROM jobsheets WHERE id = $1", [d.jobsheet_id])).rows[0];
      if (!j) throw new HttpError(400, "Job sheet not found");
    }
    const no = await nextDocNo(c, "vendor_repairs", "vr_no", "VR");
    const { rows } = await c.query(
      `INSERT INTO vendor_repairs (vr_no, jobsheet_id, item_type, description, serial_no, problem, vendor, vendor_phone, sent_date, expected_date, sent_with, estimated_cost, remarks, user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($9::date, CURRENT_DATE),$10,$11,$12,$13,$14) RETURNING *`,
      [no, d.jobsheet_id ?? null, d.item_type, d.description, d.serial_no, d.problem, d.vendor, d.vendor_phone, d.sent_date ?? null, d.expected_date ?? null,
        d.sent_with, d.estimated_cost, d.remarks, req.user?.id ?? null]
    );
    if (d.jobsheet_id) {
      await syncJobVendor(c, d.jobsheet_id);
      await jobTimeline(c, d.jobsheet_id, `Sent to vendor ${d.vendor} (${no})${d.problem ? ` — ${d.problem}` : ""}`, req.user?.id);
    }
    return rows[0];
  });
  res.status(201).json(out);
});

vendorRepairsRouter.put("/:id", async (req, res) => {
  const id = idParam(req);
  const d = parse(vrSchema, req.body);
  const out = await tx(async (c) => {
    const cur = (await c.query("SELECT * FROM vendor_repairs WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!cur) throw new HttpError(404, "Vendor repair not found");
    if (cur.status === "cancelled") throw new HttpError(409, "This vendor repair was cancelled");
    const { rows } = await c.query(
      `UPDATE vendor_repairs SET jobsheet_id = $2, item_type = $3, description = $4, serial_no = $5, problem = $6, vendor = $7, vendor_phone = $8,
              sent_date = COALESCE($9::date, sent_date), expected_date = $10, sent_with = $11, estimated_cost = $12, remarks = $13, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [id, d.jobsheet_id ?? null, d.item_type, d.description, d.serial_no, d.problem, d.vendor, d.vendor_phone, d.sent_date ?? null, d.expected_date ?? null,
        d.sent_with, d.estimated_cost, d.remarks]
    );
    await syncJobVendor(c, cur.jobsheet_id);
    if (d.jobsheet_id !== cur.jobsheet_id) await syncJobVendor(c, d.jobsheet_id);
    return rows[0];
  });
  res.json(out);
});

vendorRepairsRouter.post("/:id/return", async (req, res) => {
  const id = idParam(req);
  const d = parse(z.object({
    returned_date: optDate,
    result: z.enum(["repaired", "not_repaired"]),
    final_cost: money,
    vendor_bill_no: z.string().trim().max(80).default(""),
    return_remarks: str,
    paid_now: z.coerce.number().min(0).default(0),
    pay_mode: z.string().trim().max(60).default(""),
  }), req.body);
  const out = await tx(async (c) => {
    const cur = (await c.query("SELECT * FROM vendor_repairs WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!cur) throw new HttpError(404, "Vendor repair not found");
    if (cur.status === "cancelled") throw new HttpError(409, "This vendor repair was cancelled");
    if (d.paid_now > d.final_cost) throw new HttpError(400, "Payment can't be more than the vendor's charge");
    const { rows } = await c.query(
      `UPDATE vendor_repairs SET status = 'returned', result = $2, returned_date = COALESCE($3::date, CURRENT_DATE), final_cost = $4,
              vendor_bill_no = $5, return_remarks = $6, updated_at = now() WHERE id = $1 RETURNING *`,
      [id, d.result, d.returned_date ?? null, d.final_cost, d.vendor_bill_no, d.return_remarks]
    );
    if (d.paid_now > 0) {
      await c.query("INSERT INTO vendor_repair_payments (vendor_repair_id, pay_date, amount, mode, reference, user_id) VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, $4, $5, $6)",
        [id, d.returned_date ?? null, d.paid_now, d.pay_mode, d.vendor_bill_no, req.user?.id ?? null]);
    }
    if (cur.jobsheet_id) {
      await syncJobVendor(c, cur.jobsheet_id);
      const what = d.result === "repaired" ? "repaired" : "NOT repaired";
      await jobTimeline(c, cur.jobsheet_id, `Back from vendor ${cur.vendor} (${cur.vr_no}) — ${what}${d.final_cost ? `, charge ₹${d.final_cost}` : ""}${d.return_remarks ? `. ${d.return_remarks}` : ""}`, req.user?.id);
    }
    return rows[0];
  });
  res.json(out);
});

/** Undo "returned" (mistake) — back to "at vendor". */
vendorRepairsRouter.post("/:id/reopen", async (req, res) => {
  const id = idParam(req);
  const out = await tx(async (c) => {
    const cur = (await c.query("SELECT * FROM vendor_repairs WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!cur) throw new HttpError(404, "Vendor repair not found");
    const paid = (await c.query("SELECT count(*)::int AS n FROM vendor_repair_payments WHERE vendor_repair_id = $1", [id])).rows[0].n;
    if (paid) throw new HttpError(409, "Remove the payments first");
    await c.query("UPDATE vendor_repairs SET status = 'sent', result = '', returned_date = NULL, final_cost = 0, updated_at = now() WHERE id = $1", [id]);
    await syncJobVendor(c, cur.jobsheet_id);
    return { ok: true };
  });
  res.json(out);
});

vendorRepairsRouter.post("/:id/payments", async (req, res) => {
  const id = idParam(req);
  const d = parse(z.object({ pay_date: optDate, amount: z.coerce.number().positive("Enter an amount"), mode: z.string().trim().max(60).default(""), reference: z.string().trim().max(120).default("") }), req.body);
  await tx(async (c) => {
    const cur = (await c.query(`${VR_SELECT} WHERE vr.id = $1`, [id])).rows[0];
    if (!cur) throw new HttpError(404, "Vendor repair not found");
    if (cur.status !== "returned") throw new HttpError(409, "Mark it as returned (with the vendor's charge) before paying");
    if (d.amount > Number(cur.due) + 0.001) throw new HttpError(400, `Only ₹${cur.due} is due`);
    await c.query("INSERT INTO vendor_repair_payments (vendor_repair_id, pay_date, amount, mode, reference, user_id) VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, $4, $5, $6)",
      [id, d.pay_date ?? null, d.amount, d.mode, d.reference, req.user?.id ?? null]);
  });
  res.status(201).json({ ok: true });
});

/** Pay a vendor in one go: the amount is applied to their oldest unpaid repairs first. */
vendorRepairsRouter.post("/pay-vendor", async (req, res) => {
  const d = parse(z.object({ vendor: z.string().trim().min(1), amount: z.coerce.number().positive("Enter an amount"), pay_date: optDate, mode: z.string().trim().max(60).default(""), reference: z.string().trim().max(120).default("") }), req.body);
  const out = await tx(async (c) => {
    const open = (await c.query(`${VR_SELECT} WHERE vr.vendor = $1 AND vr.status = 'returned' ORDER BY vr.returned_date, vr.id FOR UPDATE OF vr`, [d.vendor])).rows
      .filter((r) => Number(r.due) > 0);
    const due = open.reduce((a, r) => a + Number(r.due), 0);
    if (d.amount > due + 0.001) throw new HttpError(400, `Only ₹${due.toFixed(2)} is due to ${d.vendor}`);
    let left = d.amount;
    let n = 0;
    for (const r of open) {
      if (left <= 0) break;
      const pay = Math.min(left, Number(r.due));
      await c.query("INSERT INTO vendor_repair_payments (vendor_repair_id, pay_date, amount, mode, reference, user_id) VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, $4, $5, $6)",
        [r.id, d.pay_date ?? null, Math.round(pay * 100) / 100, d.mode, d.reference, req.user?.id ?? null]);
      left = Math.round((left - pay) * 100) / 100;
      n++;
    }
    return { repairs: n };
  });
  res.status(201).json(out);
});

vendorRepairsRouter.delete("/:id/payments/:pid", async (req, res) => {
  const r = await query("DELETE FROM vendor_repair_payments WHERE id = $1 AND vendor_repair_id = $2", [Number(req.params.pid), idParam(req)]);
  if (!r.rowCount) throw new HttpError(404, "Payment not found");
  res.json({ ok: true });
});

vendorRepairsRouter.post("/:id/cancel", async (req, res) => {
  const id = idParam(req);
  await tx(async (c) => {
    const cur = (await c.query("SELECT * FROM vendor_repairs WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!cur) throw new HttpError(404, "Vendor repair not found");
    const paid = (await c.query("SELECT count(*)::int AS n FROM vendor_repair_payments WHERE vendor_repair_id = $1", [id])).rows[0].n;
    if (paid) throw new HttpError(409, "Remove the payments first");
    await c.query("UPDATE vendor_repairs SET status = 'cancelled', updated_at = now() WHERE id = $1", [id]);
    if (cur.jobsheet_id) {
      await syncJobVendor(c, cur.jobsheet_id);
      const left = (await c.query("SELECT count(*)::int AS n FROM vendor_repairs WHERE jobsheet_id = $1 AND status <> 'cancelled'", [cur.jobsheet_id])).rows[0].n;
      if (!left) await c.query("UPDATE jobsheets SET repair_outsourced = false, vendor_name = '', vendor_cost = 0 WHERE id = $1", [cur.jobsheet_id]);
      await jobTimeline(c, cur.jobsheet_id, `Vendor repair ${cur.vr_no} cancelled`, req.user?.id);
    }
  });
  res.json({ ok: true });
});

// ═════════════════════════ Partner settlements ═════════════════════════

export const settlementsRouter = Router();

/** Invoices whose job came through the partner (bill-to copied from the job sheet). */
const PARTNER_INVOICES = `
  SELECT 'service' AS invoice_kind, si.id, si.invoice_no, COALESCE(si.invoice_date, si.created_at::date) AS invoice_date, si.customer_name,
         si.total, si.payment_status, si.partner_id, j.jobsheet_no, j.id AS jobsheet_id, j.brand, j.model
  FROM service_invoices si LEFT JOIN jobsheets j ON j.id = si.jobsheet_id
  UNION ALL
  SELECT 'sales', s.id, s.invoice_no, COALESCE(s.invoice_date, s.created_at::date), s.customer_name, s.total, s.payment_status, s.partner_id, NULL, NULL, NULL, NULL
  FROM sales_invoices s`;

/** commission on one invoice for this partner's settings */
const COMMISSION = (inv: string, p: string) =>
  `ROUND(CASE ${p}.commission_type WHEN 'percent' THEN ${inv}.total * ${p}.commission_value / 100 WHEN 'fixed' THEN ${p}.commission_value ELSE 0 END, 2)`;

const PAID_COMMISSION = (inv: string) => `EXISTS (
  SELECT 1 FROM partner_settlement_items it JOIN partner_settlements st ON st.id = it.settlement_id
  WHERE st.kind = 'payout' AND st.status = 'done' AND it.invoice_kind = ${inv}.invoice_kind AND it.invoice_id = ${inv}.id)`;

settlementsRouter.get("/summary", async (req, res) => {
  const w = new Where();
  const search = String(req.query.search ?? "").trim();
  if (search) { const p = `%${search}%`; w.add("(pa.company_name ILIKE ? OR pa.partner_code ILIKE ? OR pa.mobile ILIKE ?)", p, p, p); }
  if (req.query.partner_type) w.add("pa.partner_type = ?", String(req.query.partner_type));
  if (req.query.only === "due") w.add("(x.receivable > 0 OR x.commission_due > 0)");
  const { rows } = await query(
    `SELECT pa.id, pa.partner_code, pa.company_name, pa.partner_type, pa.mobile, pa.commission_type, pa.commission_value, pa.active, x.*
     FROM partners pa
     CROSS JOIN LATERAL (
       SELECT
         (SELECT count(*) FROM jobsheets j WHERE j.partner_id = pa.id)::int AS jobs,
         (SELECT count(*) FROM jobsheets j WHERE j.partner_id = pa.id AND j.device_status = 1)::int AS open_jobs,
         COALESCE(sum(i.total), 0)::numeric(12,2) AS billed,
         count(i.id) FILTER (WHERE i.payment_status = 'pending')::int AS pending_count,
         COALESCE(sum(i.total) FILTER (WHERE i.payment_status = 'pending'), 0)::numeric(12,2) AS receivable,
         COALESCE(sum(${COMMISSION("i", "pa")}) FILTER (WHERE i.payment_status = 'paid' AND NOT ${PAID_COMMISSION("i")}), 0)::numeric(12,2) AS commission_due,
         (SELECT max(settle_date) FROM partner_settlements s WHERE s.partner_id = pa.id AND s.status = 'done') AS last_settled
       FROM (${PARTNER_INVOICES}) i WHERE i.partner_id = pa.id
     ) x
     ${w.sql}
     ORDER BY (x.receivable + x.commission_due) DESC, pa.company_name`, w.params
  );
  const totals = rows.reduce((a, r) => ({ receivable: a.receivable + Number(r.receivable), commission_due: a.commission_due + Number(r.commission_due), billed: a.billed + Number(r.billed) }), { receivable: 0, commission_due: 0, billed: 0 });
  res.json({ rows, totals });
});

settlementsRouter.get("/partner/:id", async (req, res) => {
  const id = idParam(req);
  const p = (await query("SELECT * FROM partners WHERE id = $1", [id])).rows[0];
  if (!p) throw new HttpError(404, "Partner not found");
  const [pending, commission, history, unbilled] = await Promise.all([
    query(`SELECT i.* FROM (${PARTNER_INVOICES}) i WHERE i.partner_id = $1 AND i.payment_status = 'pending' ORDER BY i.invoice_date, i.id`, [id]),
    query(`SELECT i.*, ${COMMISSION("i", "pa")} AS commission FROM (${PARTNER_INVOICES}) i JOIN partners pa ON pa.id = i.partner_id
           WHERE i.partner_id = $1 AND i.payment_status = 'paid' AND NOT ${PAID_COMMISSION("i")} AND pa.commission_type <> 'none'
           ORDER BY i.invoice_date, i.id`, [id]),
    query(`SELECT s.*, u.name AS user_name, (SELECT count(*) FROM partner_settlement_items it WHERE it.settlement_id = s.id)::int AS items
           FROM partner_settlements s LEFT JOIN users u ON u.id = s.user_id WHERE s.partner_id = $1 ORDER BY s.settle_date DESC, s.id DESC LIMIT 100`, [id]),
    query(`SELECT j.id, j.jobsheet_no, j.customer_name, j.brand, j.model, j.repair_status, j.device_status, j.created_at
           FROM jobsheets j WHERE j.partner_id = $1 AND NOT j.invoiced AND j.repair_status <> ALL('{6,7,9}') ORDER BY j.created_at DESC LIMIT 50`, [id]),
  ]);
  res.json({ partner: p, pending: pending.rows, commission: commission.rows.filter((r) => Number(r.commission) > 0), history: history.rows, unbilled: unbilled.rows });
});

const settleSchema = z.object({
  partner_id: z.coerce.number().int().positive(),
  kind: z.enum(["receipt", "payout"]),
  settle_date: optDate,
  invoices: z.array(z.object({ invoice_kind: z.enum(["service", "sales"]), id: z.coerce.number().int().positive() })).min(1, "Tick at least one invoice"),
  adjustment: z.coerce.number().min(0).default(0),
  mode: z.string().trim().max(60).default(""),
  reference: z.string().trim().max(120).default(""),
  remarks: str,
});

settlementsRouter.post("/", async (req, res) => {
  const d = parse(settleSchema, req.body);
  const out = await tx(async (c) => {
    const p = (await c.query("SELECT * FROM partners WHERE id = $1", [d.partner_id])).rows[0];
    if (!p) throw new HttpError(400, "Partner not found");
    const items: { kind: string; id: number; no: string; amount: number; paid: boolean }[] = [];
    for (const inv of d.invoices) {
      const table = inv.invoice_kind === "service" ? "service_invoices" : "sales_invoices";
      const r = (await c.query(`SELECT id, invoice_no, total, payment_status, partner_id FROM ${table} WHERE id = $1 FOR UPDATE`, [inv.id])).rows[0];
      if (!r || r.partner_id !== d.partner_id) throw new HttpError(400, `Invoice ${r?.invoice_no ?? inv.id} isn't billed to this partner`);
      if (d.kind === "receipt") {
        if (r.payment_status === "paid") throw new HttpError(409, `${r.invoice_no} is already paid`);
        items.push({ kind: inv.invoice_kind, id: r.id, no: r.invoice_no, amount: Number(r.total), paid: false });
      } else {
        if (r.payment_status !== "paid") throw new HttpError(409, `${r.invoice_no} isn't paid yet — commission is paid on paid invoices`);
        const dup = (await c.query(
          `SELECT st.settlement_no FROM partner_settlement_items it JOIN partner_settlements st ON st.id = it.settlement_id
           WHERE st.kind = 'payout' AND st.status = 'done' AND it.invoice_kind = $1 AND it.invoice_id = $2`, [inv.invoice_kind, r.id])).rows[0];
        if (dup) throw new HttpError(409, `Commission for ${r.invoice_no} was already paid in ${dup.settlement_no}`);
        const amt = p.commission_type === "percent" ? Math.round(Number(r.total) * Number(p.commission_value)) / 100 : p.commission_type === "fixed" ? Number(p.commission_value) : 0;
        items.push({ kind: inv.invoice_kind, id: r.id, no: r.invoice_no, amount: amt, paid: true });
      }
    }
    const gross = Math.round(items.reduce((a, i) => a + i.amount, 0) * 100) / 100;
    if (d.adjustment > gross) throw new HttpError(400, "Adjustment can't be more than the total");
    const amount = Math.round((gross - d.adjustment) * 100) / 100;
    const no = await nextDocNo(c, "partner_settlements", "settlement_no", d.kind === "receipt" ? "PRC" : "PCP");
    const s = (await c.query(
      `INSERT INTO partner_settlements (settlement_no, partner_id, kind, settle_date, gross, adjustment, amount, mode, reference, remarks, user_id)
       VALUES ($1,$2,$3,COALESCE($4::date, CURRENT_DATE),$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [no, d.partner_id, d.kind, d.settle_date ?? null, gross, d.adjustment, amount, d.mode, d.reference, d.remarks, req.user?.id ?? null]
    )).rows[0];
    for (const i of items) {
      await c.query("INSERT INTO partner_settlement_items (settlement_id, invoice_kind, invoice_id, invoice_no, amount, was_paid) VALUES ($1,$2,$3,$4,$5,$6)",
        [s.id, i.kind, i.id, i.no, i.amount, i.paid]);
      if (d.kind === "receipt") {
        const table = i.kind === "service" ? "service_invoices" : "sales_invoices";
        await c.query(`UPDATE ${table} SET payment_status = 'paid', payment_method = COALESCE(NULLIF($2, ''), payment_method) WHERE id = $1`, [i.id, d.mode]);
      }
    }
    return s;
  });
  res.status(201).json(out);
});

settlementsRouter.get("/", async (req, res) => {
  const w = new Where();
  if (req.query.partner_id) w.add("s.partner_id = ?", Number(req.query.partner_id));
  if (req.query.kind) w.add("s.kind = ?", String(req.query.kind));
  if (req.query.from) w.add("s.settle_date >= ?::date", String(req.query.from));
  if (req.query.to) w.add("s.settle_date <= ?::date", String(req.query.to));
  const { page, pageSize, offset } = paging(req);
  const [{ rows }, total] = await Promise.all([
    query(`SELECT s.*, pa.company_name, pa.partner_code, u.name AS user_name FROM partner_settlements s JOIN partners pa ON pa.id = s.partner_id
           LEFT JOIN users u ON u.id = s.user_id ${w.sql} ORDER BY s.settle_date DESC, s.id DESC LIMIT ${pageSize} OFFSET ${offset}`, w.params),
    query(`SELECT count(*)::int AS n FROM partner_settlements s ${w.sql}`, w.params),
  ]);
  res.json({ rows, total: total.rows[0].n, page, pageSize });
});

settlementsRouter.get("/:id", async (req, res) => {
  const id = idParam(req);
  const s = (await query(`SELECT s.*, u.name AS user_name FROM partner_settlements s LEFT JOIN users u ON u.id = s.user_id WHERE s.id = $1`, [id])).rows[0];
  if (!s) throw new HttpError(404, "Settlement not found");
  const [partner, items] = await Promise.all([
    query("SELECT * FROM partners WHERE id = $1", [s.partner_id]),
    query(`SELECT it.*, COALESCE(si.customer_name, sa.customer_name) AS customer_name, COALESCE(si.invoice_date, sa.invoice_date) AS invoice_date,
                  COALESCE(si.total, sa.total) AS invoice_total, j.jobsheet_no, j.brand, j.model
           FROM partner_settlement_items it
           LEFT JOIN service_invoices si ON it.invoice_kind = 'service' AND si.id = it.invoice_id
           LEFT JOIN sales_invoices sa ON it.invoice_kind = 'sales' AND sa.id = it.invoice_id
           LEFT JOIN jobsheets j ON j.id = si.jobsheet_id
           WHERE it.settlement_id = $1 ORDER BY it.id`, [id]),
  ]);
  res.json({ ...s, partner: partner.rows[0], items: items.rows });
});

settlementsRouter.post("/:id/cancel", async (req, res) => {
  const id = idParam(req);
  await tx(async (c) => {
    const s = (await c.query("SELECT * FROM partner_settlements WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!s) throw new HttpError(404, "Settlement not found");
    if (s.status === "cancelled") throw new HttpError(409, "Already cancelled");
    await c.query("UPDATE partner_settlements SET status = 'cancelled', cancelled_at = now() WHERE id = $1", [id]);
    if (s.kind === "receipt") {
      const items = (await c.query("SELECT * FROM partner_settlement_items WHERE settlement_id = $1", [id])).rows;
      for (const i of items) {
        if (i.was_paid) continue;
        const table = i.invoice_kind === "service" ? "service_invoices" : "sales_invoices";
        await c.query(`UPDATE ${table} SET payment_status = 'pending' WHERE id = $1`, [i.invoice_id]);
      }
    }
  });
  res.json({ ok: true });
});

/** Account statement: invoices on the partner's jobs (they owe) and receipts (they paid), with a running balance. */
settlementsRouter.get("/statement/:id", async (req, res) => {
  const id = idParam(req);
  const from = String(req.query.from || "1900-01-01");
  const to = String(req.query.to || "2999-12-31");
  const p = (await query("SELECT * FROM partners WHERE id = $1", [id])).rows[0];
  if (!p) throw new HttpError(404, "Partner not found");
  // Invoices paid at the counter (not through a settlement) count as billed and paid on the same day.
  const lines = `
    SELECT i.invoice_date AS d, 1 AS ord, i.invoice_no AS ref, concat_ws(' · ', i.customer_name, NULLIF(concat_ws(' ', i.brand, i.model), ''), i.jobsheet_no) AS particulars,
           i.total AS debit, 0::numeric AS credit
    FROM (${PARTNER_INVOICES}) i WHERE i.partner_id = $1
    UNION ALL
    SELECT i.invoice_date, 2, i.invoice_no, 'Paid at counter', 0, i.total
    FROM (${PARTNER_INVOICES}) i WHERE i.partner_id = $1 AND i.payment_status = 'paid'
      AND NOT EXISTS (SELECT 1 FROM partner_settlement_items it JOIN partner_settlements st ON st.id = it.settlement_id
                      WHERE st.kind = 'receipt' AND st.status = 'done' AND it.invoice_kind = i.invoice_kind AND it.invoice_id = i.id)
    UNION ALL
    SELECT s.settle_date, 3, s.settlement_no, concat_ws(' · ', 'Payment received', NULLIF(s.mode, ''), NULLIF(s.reference, '')), 0, s.amount
    FROM partner_settlements s WHERE s.partner_id = $1 AND s.kind = 'receipt' AND s.status = 'done'
    UNION ALL
    SELECT s.settle_date, 4, s.settlement_no, 'Settlement discount / short payment', 0, s.adjustment
    FROM partner_settlements s WHERE s.partner_id = $1 AND s.kind = 'receipt' AND s.status = 'done' AND s.adjustment > 0`;
  const [opening, rows, payouts] = await Promise.all([
    query(`SELECT COALESCE(sum(debit - credit), 0) AS bal FROM (${lines}) l WHERE l.d < $2::date`, [id, from]),
    query(`SELECT * FROM (${lines}) l WHERE l.d BETWEEN $2::date AND $3::date AND (l.debit <> 0 OR l.credit <> 0) ORDER BY l.d, l.ref, l.ord`, [id, from, to]),
    query(`SELECT settle_date, settlement_no, amount, mode, reference FROM partner_settlements WHERE partner_id = $1 AND kind = 'payout' AND status = 'done'
           AND settle_date BETWEEN $2::date AND $3::date ORDER BY settle_date`, [id, from, to]),
  ]);
  let bal = Number(opening.rows[0].bal);
  const out = rows.rows.map((r) => { bal += Number(r.debit) - Number(r.credit); return { ...r, balance: Math.round(bal * 100) / 100 }; });
  res.json({ partner: p, from: req.query.from || null, to: req.query.to || null, opening: Number(opening.rows[0].bal), lines: out, closing: Math.round(bal * 100) / 100, payouts: payouts.rows });
});

