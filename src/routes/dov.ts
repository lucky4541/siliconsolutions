import { Router, type Request } from "express";
import type pg from "pg";
import { z } from "zod";
import { can } from "../auth.js";
import { query, tx } from "../db.js";
import { HttpError, Where, fyLabel, getSetting, idParam, optDate, paging, parse, str } from "../lib.js";

/**
 * DOV (device) invoices — one handset per invoice, price includes GST.
 * Created one at a time from the panel or in bulk from an Excel sheet
 * (same columns as the old app: invoiceno, date, name, mobilenumber, address, product, imei, rate, …).
 */
export const dovRouter = Router();

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

export function amountInWords(amount: number) {
  const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve",
    "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  const two = (n: number) => (n < 20 ? ones[n] : `${tens[Math.floor(n / 10)]} ${ones[n % 10]}`.trim());
  const three = (n: number) => (n >= 100 ? `${ones[Math.floor(n / 100)]} Hundred ${two(n % 100)}`.trim() : two(n));
  const rupees = Math.floor(Math.abs(amount));
  const paise = Math.round((Math.abs(amount) - rupees) * 100);
  if (rupees === 0 && paise === 0) return "Rupees Zero Only";
  const parts: string[] = [];
  const crore = Math.floor(rupees / 1e7), lakh = Math.floor((rupees % 1e7) / 1e5), thousand = Math.floor((rupees % 1e5) / 1e3), rest = rupees % 1e3;
  if (crore) parts.push(`${two(crore)} Crore`);
  if (lakh) parts.push(`${two(lakh)} Lakh`);
  if (thousand) parts.push(`${two(thousand)} Thousand`);
  if (rest) parts.push(three(rest));
  let s = parts.length ? `Rupees ${parts.join(" ")}` : "Rupees";
  if (paise) s += ` and ${two(paise)} Paise`;
  return `${s} Only`;
}

/** rate is GST-inclusive for the whole line (qty × unit price). */
function taxes(rate: number, gstRate: number) {
  const taxable = r2(rate / (1 + gstRate / 100));
  const gst = r2(rate - taxable);
  const half = r2(gst / 2);
  return { cgst: half, sgst: r2(gst - half) };
}

const dovSchema = z.object({
  invoice_no: z.string().trim().min(1, "Invoice number is required").max(60),
  invoice_date: optDate,
  name: z.string().trim().min(1, "Customer name is required").max(200),
  phone: z.string().trim().max(40).default(""),
  address: str,
  product: z.string().trim().min(1, "Product is required").max(300),
  imei: z.string().trim().max(120).default(""),
  hsn: z.string().trim().max(20).default("85171290"),
  qty: z.coerce.number().int().min(1).max(999).default(1),
  rate: z.coerce.number().finite().positive("Amount must be more than 0"),
  gst_rate: z.coerce.number().min(0).max(40).optional(),
  payment_mode: z.string().trim().max(60).default(""),
  remarks: str,
});
type Dov = z.infer<typeof dovSchema>;

async function defaultGst() {
  const tax = await getSetting<{ gstRate: number }>("tax").catch(() => null);
  return Number(tax?.gstRate ?? 18);
}

async function duplicate(c: pg.PoolClient | null, no: string, exceptId?: number) {
  const sql = "SELECT id FROM quick_invoices WHERE lower(invoice_no) = lower($1) AND ($2::int IS NULL OR id <> $2) LIMIT 1";
  const r = c ? await c.query(sql, [no, exceptId ?? null]) : await query(sql, [no, exceptId ?? null]);
  return r.rows.length > 0;
}

function values(d: Dov, gst: number) {
  const t = taxes(d.rate, gst);
  return [d.invoice_no, d.invoice_date ?? null, d.name, d.phone, d.address, d.product, d.imei, d.hsn || "85171290", d.qty, d.rate, gst, t.cgst, t.sgst,
    amountInWords(d.rate), d.payment_mode, d.remarks];
}
const COLS = "invoice_no, invoice_date, name, phone, address, product, imei, hsn, qty, rate, gst_rate, cgst, sgst, amount_words, payment_mode, remarks";

function filters(req: Request) {
  const w = new Where();
  const q = req.query;
  const search = String(q.search ?? "").trim();
  if (search) { const p = `%${search}%`; w.add("(q.invoice_no ILIKE ? OR q.name ILIKE ? OR q.phone ILIKE ? OR q.product ILIKE ? OR q.imei ILIKE ?)", p, p, p, p, p); }
  if (q.from) w.add("q.invoice_date >= ?::date", String(q.from));
  if (q.to) w.add("q.invoice_date <= ?::date", String(q.to));
  if (q.source === "panel" || q.source === "import") w.add("q.source = ?", q.source);
  if (q.batch_id) w.add("q.batch_id = ?", Number(q.batch_id));
  return w;
}

dovRouter.get("/", async (req, res) => {
  const w = filters(req);
  const { page, pageSize, offset } = paging(req);
  const [{ rows }, sum] = await Promise.all([
    query(`SELECT q.*, u.name AS user_name FROM quick_invoices q LEFT JOIN users u ON u.id = q.user_id ${w.sql}
           ORDER BY q.invoice_date DESC NULLS LAST, q.id DESC LIMIT ${pageSize} OFFSET ${offset}`, w.params),
    query(`SELECT count(*)::int AS n, COALESCE(sum(rate),0) AS amount, COALESCE(sum(cgst + sgst),0) AS gst FROM quick_invoices q ${w.sql}`, w.params),
  ]);
  res.json({ rows, total: sum.rows[0].n, page, pageSize, summary: { amount: Number(sum.rows[0].amount), gst: Number(sum.rows[0].gst) } });
});

/** All ids matching the current filters — for "select all N" bulk print / delete. */
dovRouter.get("/ids", async (req, res) => {
  const w = filters(req);
  const { rows } = await query(`SELECT q.id FROM quick_invoices q ${w.sql} ORDER BY q.invoice_date DESC NULLS LAST, q.id DESC LIMIT 2000`, w.params);
  res.json({ ids: rows.map((r) => r.id) });
});

/** Continues from the highest number used this financial year: SS/26-27/0001, SS/26-27/0002 … */
dovRouter.get("/next-number", async (_req, res) => {
  const cfg = await getSetting<{ dovPrefix?: string }>("numbering").catch(() => null);
  const prefix = `${cfg?.dovPrefix || "SS/"}${fyLabel()}/`;
  const r = await query(
    `SELECT COALESCE(MAX((substring(invoice_no from '(\\d+)$'))::int), 0) AS n FROM quick_invoices WHERE invoice_no LIKE $1`,
    [`${prefix}%`]
  );
  res.json({ number: `${prefix}${String(Number(r.rows[0].n) + 1).padStart(4, "0")}` });
});

dovRouter.get("/batches", async (_req, res) => {
  const { rows } = await query(
    `SELECT b.*, u.name AS user_name, (SELECT count(*)::int FROM quick_invoices q WHERE q.batch_id = b.id) AS live
     FROM dov_import_batches b LEFT JOIN users u ON u.id = b.user_id ORDER BY b.id DESC LIMIT 30`
  );
  res.json(rows);
});

dovRouter.get("/print", async (req, res) => {
  const ids = String(req.query.ids ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 2000);
  if (!ids.length) throw new HttpError(400, "Pick at least one invoice");
  const { rows } = await query("SELECT * FROM quick_invoices WHERE id = ANY($1::int[]) ORDER BY invoice_date NULLS LAST, invoice_no", [ids]);
  res.json(rows);
});

dovRouter.get("/:id", async (req, res) => {
  const { rows } = await query("SELECT * FROM quick_invoices WHERE id = $1", [idParam(req)]);
  if (!rows[0]) throw new HttpError(404, "Invoice not found");
  res.json(rows[0]);
});

dovRouter.post("/", async (req, res) => {
  const d = parse(dovSchema, req.body);
  if (await duplicate(null, d.invoice_no)) throw new HttpError(409, `Invoice number ${d.invoice_no} already exists`);
  const gst = d.gst_rate ?? (await defaultGst());
  const v = values(d, gst);
  const { rows } = await query(
    `INSERT INTO quick_invoices (${COLS}, source, user_id)
     VALUES ($1,COALESCE($2::date, CURRENT_DATE),$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'panel',$17) RETURNING *`,
    [...v, req.user?.id ?? null]
  );
  res.status(201).json(rows[0]);
});

dovRouter.put("/:id", async (req, res) => {
  const id = idParam(req);
  const d = parse(dovSchema, req.body);
  if (await duplicate(null, d.invoice_no, id)) throw new HttpError(409, `Invoice number ${d.invoice_no} already exists`);
  const gst = d.gst_rate ?? (await defaultGst());
  const { rows } = await query(
    `UPDATE quick_invoices SET (${COLS}, updated_at) =
       ($1,COALESCE($2::date, invoice_date, CURRENT_DATE),$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, now())
     WHERE id = $17 RETURNING *`,
    [...values(d, gst), id]
  );
  if (!rows[0]) throw new HttpError(404, "Invoice not found");
  res.json(rows[0]);
});

dovRouter.delete("/:id", async (req, res) => {
  await query("DELETE FROM quick_invoices WHERE id = $1", [idParam(req)]);
  res.json({ ok: true });
});

dovRouter.post("/bulk-delete", async (req, res) => {
  if (!can(req, "invoices.delete")) throw new HttpError(403, "You don't have permission to delete invoices");
  const ids = z.array(z.coerce.number().int().positive()).min(1).max(2000).parse(req.body?.ids);
  const r = await query("DELETE FROM quick_invoices WHERE id = ANY($1::int[])", [ids]);
  res.json({ deleted: r.rowCount });
});

dovRouter.delete("/batches/:id", async (req, res) => {
  if (!can(req, "invoices.delete")) throw new HttpError(403, "You don't have permission to delete invoices");
  const id = idParam(req);
  const n = await tx(async (c) => {
    const r = await c.query("DELETE FROM quick_invoices WHERE batch_id = $1", [id]);
    await c.query("DELETE FROM dov_import_batches WHERE id = $1", [id]);
    return r.rowCount;
  });
  res.json({ deleted: n });
});

/**
 * Excel import. The browser reads the sheet and sends rows; with dry_run the server only checks them
 * (missing fields, duplicates in the file or the database) so the preview can show what will happen.
 * GST and amount in words are always worked out here from the rate, like the sheet's formulas.
 */
const importSchema = z.object({
  file_name: z.string().max(255).default(""),
  dry_run: z.boolean().default(false),
  rows: z.array(z.record(z.string(), z.unknown())).min(1, "The sheet has no rows").max(2000, "Import up to 2000 rows at a time"),
});

dovRouter.post("/import", async (req, res) => {
  const body = parse(importSchema, req.body);
  const gst = await defaultGst();
  const seen = new Set<string>();
  const nos = body.rows.map((r) => String(r.invoice_no ?? "").trim()).filter(Boolean);
  const existing = new Set(
    (await query("SELECT lower(invoice_no) AS n FROM quick_invoices WHERE lower(invoice_no) = ANY($1::text[])", [nos.map((n) => n.toLowerCase())])).rows.map((r) => r.n)
  );
  const checked = body.rows.map((raw, i) => {
    const r = dovSchema.safeParse({ ...raw, gst_rate: raw.gst_rate === "" || raw.gst_rate == null ? undefined : raw.gst_rate });
    if (!r.success) return { row: i + 2, status: "error" as const, message: r.error.issues.map((x) => x.message).join("; ") };
    const key = r.data.invoice_no.toLowerCase();
    if (existing.has(key)) return { row: i + 2, status: "duplicate" as const, message: "Already in the system", data: r.data };
    if (seen.has(key)) return { row: i + 2, status: "duplicate" as const, message: "Repeated in this file", data: r.data };
    seen.add(key);
    return { row: i + 2, status: "ok" as const, data: r.data, ...taxes(r.data.rate, r.data.gst_rate ?? gst) };
  });
  const ok = checked.filter((c) => c.status === "ok");
  const summary = { ok: ok.length, duplicate: checked.filter((c) => c.status === "duplicate").length, error: checked.filter((c) => c.status === "error").length };
  if (body.dry_run) return res.json({ summary, rows: checked.map(({ data, ...rest }) => ({ ...rest, invoice_no: data?.invoice_no })) });
  if (!ok.length) throw new HttpError(400, "Nothing to import — every row is a duplicate or has an error");

  const result = await tx(async (c) => {
    const b = (await c.query(
      "INSERT INTO dov_import_batches (file_name, rows, skipped, user_id) VALUES ($1,$2,$3,$4) RETURNING id",
      [body.file_name, ok.length, checked.length - ok.length, req.user?.id ?? null]
    )).rows[0];
    const ids: number[] = [];
    for (const row of ok) {
      const d = row.data!;
      const ins = await c.query(
        `INSERT INTO quick_invoices (${COLS}, source, batch_id, user_id)
         VALUES ($1,COALESCE($2::date, CURRENT_DATE),$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'import',$17,$18) RETURNING id`,
        [...values(d, d.gst_rate ?? gst), b.id, req.user?.id ?? null]
      );
      ids.push(ins.rows[0].id);
    }
    return { batch_id: b.id, ids };
  });
  res.status(201).json({ summary, ...result });
});
