import { Router, type Request } from "express";
import type pg from "pg";
import { z } from "zod";
import { can } from "../auth.js";
import { moveStock as stockMove } from "../stock.js";
import { query, tx } from "../db.js";
import { syncLeadCompletion } from "./leads.js";
import {
  HttpError, Where, computeInvoice, fyLabel, getSetting, idParam, money, optDate, paging, parse, partSources, seriesNumber, str, upsertCustomer,
} from "../lib.js";

const ITEM_TYPES = ["service", "part", "product", "manual"] as const;
const item = z.object({
  name: z.string().trim().min(1, "Item name is required"),
  price: z.coerce.number().finite().min(0),
  qty: z.coerce.number().int().min(1).default(1),
  ref_id: z.coerce.number().int().positive().nullable().optional(), // spare_part_id / product_id
  item_type: z.enum(ITEM_TYPES).default("part"),
  hsn: str,
  gst_rate: z.coerce.number().min(0).max(100).nullable().optional(),
  discount: money,
  warranty: str,
  unit: z.string().trim().max(20).default("Nos"),
  job_part_id: z.coerce.number().int().positive().nullable().optional(),
  // Where a part came from. Only "own_inventory" takes it out of stock.
  source: z.string().trim().min(1).max(80).default("own_inventory"),
  supplier: str,
  cost: money,                            // what it cost us per unit (internal, for profit)
  device_label: z.string().trim().max(120).default(""), // which device of a multi-device job sheet this line is for
});
type ItemIn = z.infer<typeof item> & { from_stock?: boolean };

const customerFields = {
  title: str,
  customer_name: z.string().trim().min(1, "Customer name is required"),
  phone: z.string().trim().min(5, "Phone is required"),
  email: str, address: str, state: str,
};

const common = {
  ...customerFields,
  gstin: z.string().trim().toUpperCase().max(20).default(""),
  serial_no: str, warranty: str,
  discount: money,                       // old clients: invoice-level discount
  extra_discount: z.coerce.number().finite().optional(),
  round_off: money,
  series_id: z.coerce.number().int().positive().nullable().optional(),
  invoice_date: optDate,
  terms: z.string().max(10000).nullable().optional(),
  payment_method: str,
  payment_status: z.enum(["paid", "pending"]).default("paid"),
  items: z.array(item).min(1, "Add at least one item"),
};

const serviceSchema = z.object({
  ...common,
  jobsheet_id: z.coerce.number().int().positive().nullable().optional(),
  imei: str, brand: str, model: str,
  swap_given: z.boolean().default(false), swap_imei: str,
  service_charge: money,                 // old clients: becomes a "Service charge" line
});

const salesSchema = z.object(common);
type Data = z.infer<typeof serviceSchema> & z.infer<typeof salesSchema>;

interface Kind {
  table: "service_invoices" | "sales_invoices";
  items: "service_invoice_items" | "sales_invoice_items";
  stock: "spare_parts" | "products";
  ref: "spare_part_id" | "product_id";
  number: "service" | "sales";
}
const SERVICE: Kind = { table: "service_invoices", items: "service_invoice_items", stock: "spare_parts", ref: "spare_part_id", number: "service" };
const SALES: Kind = { table: "sales_invoices", items: "sales_invoice_items", stock: "products", ref: "product_id", number: "sales" };

/** Lines that move stock: inventory parts/products that were not already issued on the job sheet. */
const movesStock = (l: { from_stock?: boolean | null }) => !!l.from_stock;

/**
 * Decide which lines take stock: parts/products whose source behaves as "stock" (Inventory → Part sources),
 * unless they were already issued on the job sheet. Unknown sources are refused.
 */
async function markStockLines<T extends { item_type: string; source: string; job_part_id?: number | null; from_stock?: boolean; supplier: string; cost: number }>(c: pg.PoolClient, items: T[]) {
  const sources = await partSources(c);
  for (const it of items) {
    const isPart = it.item_type === "part" || it.item_type === "product";
    const src = sources.get(it.source);
    if (isPart && !src) throw new HttpError(400, `Unknown part source "${it.source}". Add it under Inventory → Part sources.`);
    it.from_stock = isPart && !it.job_part_id && src?.behaviour === "stock";
    if (isPart && src && !src.ask_supplier) it.supplier = "";
    if (isPart && src?.behaviour === "free") it.cost = 0;
  }
}

function linesOf(data: Data, k: Kind): ItemIn[] {
  const lines = [...data.items];
  if (k === SERVICE && data.service_charge > 0) {
    lines.push({ name: "Service charge", price: data.service_charge, qty: 1, item_type: "service", hsn: "", discount: 0, warranty: "", unit: "Nos", gst_rate: null, source: "own_inventory", supplier: "", cost: 0, device_label: "" });
  }
  return lines;
}

async function totalsFor(c: pg.PoolClient, data: Data, k: Kind) {
  const [tax, company] = await Promise.all([getSetting<{ gstRate: number }>("tax", c), getSetting<{ state: string }>("company", c)]);
  const norm = (v?: string) => (v ?? "").trim().toLowerCase();
  const interState = !!data.state && !!company.state && norm(data.state) !== norm(company.state);
  return computeInvoice(linesOf(data, k), {
    defaultRate: tax.gstRate ?? 18, extraDiscount: data.extra_discount ?? data.discount, roundOff: data.round_off, interState,
  });
}

interface InvRef { id: number; no: string; userId?: number | null }
const kindOf = (k: Kind) => (k === SERVICE ? "spare" : "product") as "spare" | "product";
const refType = (k: Kind) => (k === SERVICE ? "service_invoice" : "sales_invoice") as "service_invoice" | "sales_invoice";

/** Take invoice lines out of stock (recorded in the stock ledger). Returns the inventory id used per line. */
async function moveStock(c: pg.PoolClient, k: Kind, lines: { name: string; qty: number; ref_id?: number | null; from_stock?: boolean }[], sign: 1 | -1, ref: InvRef) {
  const resolved: (number | null)[] = [];
  for (const l of lines) {
    let id = l.ref_id ?? null;
    if (!movesStock(l)) { resolved.push(id); continue; }
    if (!id) {
      // Same fallback as the old app: match the inventory item by exact name (only if unambiguous).
      const m = await c.query(`SELECT id FROM ${k.stock} WHERE lower(name) = lower($1) LIMIT 2`, [l.name]);
      if (m.rows.length === 1) id = m.rows[0].id;
    }
    if (id) {
      await stockMove(c, kindOf(k), id, sign * l.qty, {
        movement: sign < 0 ? "INVOICE" : "INVOICE_REVERSAL", refType: refType(k), refId: ref.id, refNo: ref.no, userId: ref.userId,
      });
    }
    resolved.push(id);
  }
  return resolved;
}

/** Put an invoice's stock lines back (before editing or deleting it). */
async function restoreStock(c: pg.PoolClient, k: Kind, invoiceId: number, ref: InvRef, remarks = "") {
  const old = await c.query(`SELECT qty, from_stock, ${k.ref} AS ref_id FROM ${k.items} WHERE invoice_id = $1`, [invoiceId]);
  for (const it of old.rows) {
    if (it.ref_id && movesStock(it)) {
      await stockMove(c, kindOf(k), it.ref_id, it.qty, { movement: "INVOICE_REVERSAL", refType: refType(k), refId: ref.id, refNo: ref.no, userId: ref.userId, remarks });
    }
  }
}

async function writeItems(c: pg.PoolClient, k: Kind, invoiceId: number, items: ReturnType<typeof computeInvoice<ItemIn>>["items"], refs: (number | null)[]) {
  for (const [i, it] of items.entries()) {
    const extraCol = k === SERVICE ? ", job_part_id, device_label" : "";
    const extraVal = k === SERVICE ? ", $21, $22" : "";
    const isPart = it.item_type === "part" || it.item_type === "product";
    const params: unknown[] = [invoiceId, refs[i], it.name, it.price, it.qty, it.cgst, it.sgst, it.total,
      it.item_type, it.hsn, it.gst_rate, it.discount, it.warranty, it.unit || "Nos", it.taxable, it.igst,
      isPart ? it.source : "own_inventory", isPart ? it.supplier : "", isPart ? it.cost : 0, !!it.from_stock];
    if (k === SERVICE) params.push(it.job_part_id ?? null, (it as ItemIn).device_label ?? "");
    await c.query(
      `INSERT INTO ${k.items} (invoice_id, ${k.ref}, name, price, qty, cgst, sgst, total, item_type, hsn, gst_rate, discount, warranty, unit, taxable, igst, source, supplier, cost, from_stock${extraCol})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20${extraVal})`, params);
  }
}

/** Service invoices for a job sheet: only once the repair is closed and the device is ready or delivered. */
async function checkJobsheet(c: pg.PoolClient, jobsheetId: number, data: Data) {
  const j = (await c.query("SELECT jobsheet_no, repair_status, device_status, ready_for_handover FROM jobsheets WHERE id = $1 FOR UPDATE", [jobsheetId])).rows[0];
  if (!j) throw new HttpError(404, "Job sheet not found");
  const dup = await c.query("SELECT invoice_no FROM service_invoices WHERE jobsheet_id = $1", [jobsheetId]);
  if (dup.rows[0]) throw new HttpError(409, `This job sheet already has invoice ${dup.rows[0].invoice_no}`);
  if (![5, 6, 7, 9].includes(Number(j.repair_status)) || !(j.ready_for_handover || Number(j.device_status) === 2)) {
    throw new HttpError(409, `Job sheet ${j.jobsheet_no} isn't ready for billing yet. Close the repair and mark the device "Ready for handover" first.`);
  }
  const partIds = data.items.map((i) => i.job_part_id).filter(Boolean) as number[];
  if (partIds.length) {
    const ok = await c.query("SELECT count(*)::int AS n FROM jobsheet_parts WHERE jobsheet_id = $1 AND id = ANY($2::int[])", [jobsheetId, partIds]);
    if (ok.rows[0].n !== new Set(partIds).size) throw new HttpError(400, "Some parts don't belong to this job sheet");
  }
}

function assertUnlocked(req: Request, inv: { locked: boolean; invoice_no: string }) {
  if (inv.locked && !can(req, "invoices.unlock")) {
    throw new HttpError(423, `Invoice ${inv.invoice_no} is finalized and locked. Ask an admin to change it.`);
  }
}

function invoiceRow(data: Data, k: Kind, t: ReturnType<typeof computeInvoice>) {
  const row: Record<string, unknown> = {
    title: data.title, customer_name: data.customer_name, phone: data.phone, email: data.email, address: data.address,
    state: data.state, serial_no: data.serial_no, warranty: data.warranty, payment_method: data.payment_method,
    payment_status: data.payment_status, discount: t.discount, extra_discount: t.extra_discount, round_off: t.round_off,
    subtotal: t.subtotal, cgst: t.cgst, sgst: t.sgst, igst: t.igst, total_gst: t.total_gst, total: t.total,
    terms: data.terms ?? null, line_mode: true, gstin: data.gstin,
  };
  if (data.invoice_date) row.invoice_date = data.invoice_date;
  if (k === SERVICE) {
    Object.assign(row, {
      imei: data.imei, brand: data.brand, model: data.model, swap_given: data.swap_given,
      swap_imei: data.swap_given ? data.swap_imei : "", service_charge: 0,
    });
  }
  return row;
}

function invoiceRouter(k: Kind) {
  const r = Router();
  const schema = k === SERVICE ? serviceSchema : salesSchema;

  r.get("/", async (req, res) => {
    const w = new Where();
    const search = String(req.query.search ?? "").trim();
    if (search) {
      const p = `%${search}%`;
      w.add("(i.invoice_no ILIKE ? OR i.customer_name ILIKE ? OR i.phone ILIKE ?)", p, p, p);
    }
    if (req.query.payment_status) w.add("i.payment_status = ?", String(req.query.payment_status));
    if (req.query.payment_method) w.add("i.payment_method = ?", String(req.query.payment_method));
    if (req.query.from) w.add("i.invoice_date >= ?::date", String(req.query.from));
    if (req.query.to) w.add("i.invoice_date <= ?::date", String(req.query.to));
    const { page, pageSize, offset } = paging(req);
    const extra = k === SERVICE ? ", i.imei, i.brand, i.model, i.jobsheet_id, j.jobsheet_no" : "";
    const join = k === SERVICE ? "LEFT JOIN jobsheets j ON j.id = i.jobsheet_id" : "";
    const [{ rows }, agg] = await Promise.all([
      query(`SELECT i.id, i.invoice_no, i.title, i.customer_name, i.phone, i.total, i.total_gst, i.payment_method,
                    i.payment_status, i.created_at, i.invoice_date, i.locked ${extra}
             FROM ${k.table} i ${join} ${w.sql} ORDER BY i.invoice_date DESC, i.id DESC LIMIT ${pageSize} OFFSET ${offset}`, w.params),
      query(`SELECT count(*) AS n, COALESCE(sum(total),0) AS amount FROM ${k.table} i ${w.sql}`, w.params),
    ]);
    res.json({ rows, total: agg.rows[0].n, amount: agg.rows[0].amount, page, pageSize });
  });

  r.get("/next-number", async (req, res) => {
    const series = Number(req.query.series) || null;
    res.json(await seriesNumber(k.number, series));
  });

  r.get("/:id", async (req, res) => {
    const id = idParam(req);
    const join = k === SERVICE ? ", (SELECT jobsheet_no FROM jobsheets j WHERE j.id = i.jobsheet_id) AS jobsheet_no" : "";
    const inv = await query(`SELECT i.*, s.name AS series_name ${join} FROM ${k.table} i LEFT JOIN invoice_series s ON s.id = i.series_id WHERE i.id = $1`, [id]);
    if (!inv.rows[0]) throw new HttpError(404, "Invoice not found");
    // Service charges always come last (on screen and in print), whatever order they were added in.
    const items = await query(`SELECT *, ${k.ref} AS ref_id FROM ${k.items} WHERE invoice_id = $1
                               ORDER BY (name ~* '^\\s*service\\s*charge'), id`, [id]);
    res.json({ ...inv.rows[0], items: items.rows, can_edit: !inv.rows[0].locked || can(req, "invoices.unlock") });
  });

  r.post("/", async (req, res) => {
    const data = parse(schema, req.body) as Data;
    const created = await tx(async (c) => {
      if (k === SERVICE && data.jobsheet_id) await checkJobsheet(c, data.jobsheet_id, data);
      const t = await totalsFor(c, data, k);
      const customer_id = await upsertCustomer(c, { title: data.title, name: data.customer_name, phone: data.phone, email: data.email, address: data.address, state: data.state });
      const { number: invoice_no, series_id } = await seriesNumber(k.number, data.series_id, c, true);
      const row: Record<string, unknown> = { ...invoiceRow(data, k, t), invoice_no, series_id, customer_id, locked: true };
      if (k === SERVICE) {
        row.jobsheet_id = data.jobsheet_id ?? null;
        if (data.jobsheet_id) {
          const j = (await c.query("SELECT partner_id, client_id, client_branch_id FROM jobsheets WHERE id = $1", [data.jobsheet_id])).rows[0];
          Object.assign(row, { partner_id: j.partner_id, client_id: j.client_id, client_branch_id: j.client_branch_id });
        }
      }
      const keys = Object.keys(row);
      const { rows } = await c.query(
        `INSERT INTO ${k.table} (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`,
        keys.map((x) => row[x])
      );
      await markStockLines(c, t.items);
      const refs = await moveStock(c, k, t.items, -1, { id: rows[0].id, no: rows[0].invoice_no, userId: req.user?.id });
      await writeItems(c, k, rows[0].id, t.items, refs);
      if (k === SERVICE && data.jobsheet_id) {
        await c.query("UPDATE jobsheets SET invoiced = true, updated_at = now() WHERE id = $1", [data.jobsheet_id]);
        await syncLeadCompletion(c, data.jobsheet_id);
      }
      return rows[0];
    });
    res.status(201).json(created);
  });

  r.put("/:id", async (req, res) => {
    const id = idParam(req);
    const data = parse(schema, req.body) as Data;
    const updated = await tx(async (c) => {
      const old = await c.query(`SELECT * FROM ${k.table} WHERE id = $1 FOR UPDATE`, [id]);
      if (!old.rows[0]) throw new HttpError(404, "Invoice not found");
      assertUnlocked(req, old.rows[0]);
      if (k === SERVICE && old.rows[0].jobsheet_id) {
        const partIds = data.items.map((i) => i.job_part_id).filter(Boolean) as number[];
        const ok = await c.query("SELECT count(*)::int AS n FROM jobsheet_parts WHERE jobsheet_id = $1 AND id = ANY($2::int[])", [old.rows[0].jobsheet_id, partIds]);
        if (ok.rows[0].n !== new Set(partIds).size) throw new HttpError(400, "Some parts don't belong to this job sheet");
      } else data.items.forEach((i) => (i.job_part_id = null));
      // Put the old quantities back, then take the new ones out.
      const ref = { id, no: old.rows[0].invoice_no, userId: req.user?.id };
      await restoreStock(c, k, id, ref, "Invoice edited");
      await c.query(`DELETE FROM ${k.items} WHERE invoice_id = $1`, [id]);
      const t = await totalsFor(c, data, k);
      const row = invoiceRow(data, k, t);
      if (data.series_id && data.series_id !== old.rows[0].series_id) {
        // The number is kept; only record the chosen series if the old one was empty.
        if (!old.rows[0].series_id) row.series_id = data.series_id;
      }
      const keys = Object.keys(row);
      const { rows } = await c.query(
        `UPDATE ${k.table} SET ${keys.map((x, i) => `${x} = $${i + 2}`).join(", ")} WHERE id = $1 RETURNING *`,
        [id, ...keys.map((x) => row[x])]
      );
      await markStockLines(c, t.items);
      const refs = await moveStock(c, k, t.items, -1, ref);
      await writeItems(c, k, id, t.items, refs);
      return rows[0];
    });
    res.json(updated);
  });

  /** Payment can still be recorded on a locked invoice (e.g. pending → paid). */
  r.patch("/:id/payment", async (req, res) => {
    const id = idParam(req);
    const d = parse(z.object({ payment_status: z.enum(["paid", "pending"]), payment_method: z.string().trim().max(60).optional() }), req.body);
    const { rows } = await query(
      `UPDATE ${k.table} SET payment_status = $2, payment_method = COALESCE(NULLIF($3, ''), payment_method) WHERE id = $1 RETURNING *`,
      [id, d.payment_status, d.payment_method ?? ""]
    );
    if (!rows[0]) throw new HttpError(404, "Invoice not found");
    res.json(rows[0]);
  });

  r.post("/:id/lock", async (req, res) => {
    if (!can(req, "invoices.unlock")) throw new HttpError(403, "You don't have permission to lock or unlock invoices");
    const locked = parse(z.object({ locked: z.boolean() }), req.body).locked;
    const { rows } = await query(`UPDATE ${k.table} SET locked = $2 WHERE id = $1 RETURNING id, locked`, [idParam(req), locked]);
    if (!rows[0]) throw new HttpError(404, "Invoice not found");
    res.json(rows[0]);
  });

  r.delete("/:id", async (req, res) => {
    const id = idParam(req);
    await tx(async (c) => {
      const inv = await c.query(`SELECT * FROM ${k.table} WHERE id = $1 FOR UPDATE`, [id]);
      if (!inv.rows[0]) throw new HttpError(404, "Invoice not found");
      assertUnlocked(req, inv.rows[0]);
      await restoreStock(c, k, id, { id, no: inv.rows[0].invoice_no, userId: req.user?.id }, "Invoice deleted");
      await c.query(`DELETE FROM ${k.table} WHERE id = $1`, [id]);
      if (k === SERVICE && inv.rows[0].jobsheet_id) {
        await c.query("UPDATE jobsheets SET invoiced = false WHERE id = $1", [inv.rows[0].jobsheet_id]);
        await syncLeadCompletion(c, inv.rows[0].jobsheet_id);
      }
    });
    res.json({ ok: true });
  });

  return r;
}

export const serviceInvoicesRouter = invoiceRouter(SERVICE);
export const salesInvoicesRouter = invoiceRouter(SALES);

