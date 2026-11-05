import type { Request } from "express";
import type pg from "pg";
import { z } from "zod";
import { pool } from "./db.js";

type Db = Pick<pg.PoolClient, "query">;

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
  const r = schema.safeParse(data);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new HttpError(400, `${i.path.join(".") || "input"}: ${i.message}`);
  }
  return r.data;
};

export const idParam = (req: Request) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "Invalid id");
  return id;
};

/** page/pageSize from the query string */
export function paging(req: Request) {
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 25));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/** Small helper to build WHERE clauses with positional params. */
export class Where {
  parts: string[] = [];
  params: unknown[] = [];
  add(sql: string, ...values: unknown[]) {
    let s = sql;
    for (const v of values) {
      this.params.push(v);
      s = s.replace("?", `$${this.params.length}`);
    }
    this.parts.push(s);
    return this;
  }
  get sql() {
    return this.parts.length ? `WHERE ${this.parts.join(" AND ")}` : "";
  }
  next() {
    return `$${this.params.length + 1}`;
  }
}

export const str = z.string().trim().max(5000).default("");
export const money = z.coerce.number().finite().default(0);
export const optDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .nullable()
  .optional()
  .or(z.literal("").transform(() => null));

// ───────── settings ─────────
export async function getSetting<T = any>(key: string, c?: pg.PoolClient): Promise<T> {
  const db: Db = c ?? pool;
  const r = await db.query("SELECT value FROM settings WHERE key = $1", [key]);
  return (r.rows[0]?.value ?? {}) as T;
}

// ───────── GST (all prices are GST-inclusive) ─────────
const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

export interface LineIn { name: string; price: number; qty: number }
export function computeTotals(lines: LineIn[], opts: { gstRate: number; serviceCharge?: number; discount?: number; interState?: boolean }) {
  const rate = opts.gstRate / 100;
  const items = lines.map((l) => {
    const total = r2(l.price * l.qty);
    const gst = total - total / (1 + rate);
    return { ...l, total, cgst: r2(gst / 2), sgst: r2(gst / 2) };
  });
  const gross = items.reduce((a, i) => a + i.total, 0) + (opts.serviceCharge ?? 0);
  const discount = Math.min(Math.max(opts.discount ?? 0, 0), gross);
  const total = r2(gross - discount);
  const subtotal = r2(total / (1 + rate));
  const totalGst = r2(total - subtotal);
  return {
    items,
    discount: r2(discount),
    subtotal,
    total,
    total_gst: totalGst,
    cgst: opts.interState ? 0 : r2(totalGst / 2),
    sgst: opts.interState ? 0 : r2(totalGst / 2),
    igst: opts.interState ? totalGst : 0,
  };
}

// ───────── document numbering ─────────
type Kind = "jobsheet" | "sales" | "service" | "lead";
const SOURCES: Record<Kind, [string, string]> = {
  jobsheet: ["jobsheets", "jobsheet_no"],
  sales: ["sales_invoices", "invoice_no"],
  service: ["service_invoices", "invoice_no"],
  lead: ["leads", "lead_no"],
};

/** Indian financial year label, e.g. "26-27" for Apr 2026 – Mar 2027. */
export function fyLabel(d = new Date()) {
  const y = d.getFullYear() % 100;
  const start = d.getMonth() >= 3 ? y : y - 1;
  return `${String(start).padStart(2, "0")}-${String(start + 1).padStart(2, "0")}`;
}

/** Next number continues from the highest numeric suffix ever used (same as the old app). */
export async function nextNumber(kind: Kind, c?: pg.PoolClient) {
  const db: Db = c ?? pool;
  if (c) await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`number:${kind}`]);
  const [table, col] = SOURCES[kind];
  const r = await db.query(
    `SELECT COALESCE(MAX((substring(${col} from '(\\d+)(?:-D\\d+)?$'))::bigint), 0) AS n FROM ${table}`
  );
  const n = Number(r.rows[0].n) + 1;
  const cfg = await getSetting<{ jobsheetPrefix: string; salesPrefix: string; servicePrefix: string; leadPrefix?: string; digits: number }>("numbering", c);
  if (kind === "lead") return `${cfg.leadPrefix || "SS/LD/"}${String(n).padStart(5, "0")}`;
  const num = String(n).padStart(cfg.digits || 7, "0");
  if (kind === "jobsheet") return `${cfg.jobsheetPrefix}${num}`;
  if (kind === "sales") return `${cfg.salesPrefix}${num}`;
  return `${cfg.servicePrefix}${fyLabel()}/${num}`;
}

/** Find or create a customer by phone; returns its id. */
export async function upsertCustomer(
  c: pg.PoolClient,
  x: { title?: string; name: string; phone: string; alt_phone?: string; email?: string; address?: string; state?: string }
) {
  if (!x.phone) return null;
  const found = await c.query("SELECT id FROM customers WHERE phone = $1 ORDER BY id LIMIT 1", [x.phone]);
  if (found.rows[0]) return found.rows[0].id as number;
  const ins = await c.query(
    `INSERT INTO customers (title, name, phone, alt_phone, email, address, state)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [x.title ?? "", x.name, x.phone, x.alt_phone ?? "", x.email ?? "", x.address ?? "", x.state ?? ""]
  );
  return ins.rows[0].id as number;
}

/** Build "col = $n" fragments for an UPDATE from a plain object. */
export function updateSet(data: Record<string, unknown>, startAt = 1) {
  const keys = Object.keys(data);
  return {
    set: keys.map((k, i) => `${k} = $${i + startAt}`).join(", "),
    values: keys.map((k) => data[k]),
  };
}

// ───────── Line-wise GST invoices ─────────
export interface InvoiceLineIn {
  name: string; price: number; qty: number;
  discount?: number;          // per-line discount in ₹ (on the GST-inclusive amount)
  gst_rate?: number | null;   // null/undefined → default rate
}

/**
 * All prices are GST-inclusive. Each line can have its own GST rate and discount.
 * An extra invoice-level discount is shared across the lines in proportion to their amounts,
 * so every rupee of discount reduces the right GST slab.
 */
export function computeInvoice<L extends InvoiceLineIn>(lines: L[], opts: { defaultRate: number; extraDiscount?: number; roundOff?: number; interState?: boolean }) {
  const base = lines.map((l) => {
    const gross = r2(l.price * l.qty);
    const own = Math.min(Math.max(l.discount ?? 0, 0), gross);
    return { gross, own, amount: gross - own };
  });
  const sumAmount = base.reduce((a, b) => a + b.amount, 0);
  const extra = Math.min(Math.max(opts.extraDiscount ?? 0, 0), sumAmount);
  let extraLeft = r2(extra);
  const items = lines.map((l, i) => {
    const b = base[i];
    // last line takes the rounding remainder of the shared discount
    const share = i === lines.length - 1 ? extraLeft : r2(sumAmount ? (extra * b.amount) / sumAmount : 0);
    extraLeft = r2(extraLeft - share);
    const total = r2(b.amount - share);
    const rate = (l.gst_rate ?? opts.defaultRate) / 100;
    const taxable = r2(total / (1 + rate));
    const gst = r2(total - taxable);
    const half = r2(gst / 2);
    return {
      ...l, gst_rate: l.gst_rate ?? opts.defaultRate, gross: b.gross, discount: r2(b.own), share, total, taxable,
      cgst: opts.interState ? 0 : half, sgst: opts.interState ? 0 : r2(gst - half), igst: opts.interState ? gst : 0, gst,
    };
  });
  const net = r2(items.reduce((a, i) => a + i.total, 0));
  const subtotal = r2(items.reduce((a, i) => a + i.taxable, 0));
  const totalGst = r2(net - subtotal);
  const roundOff = Math.max(-5, Math.min(5, r2(opts.roundOff ?? 0)));
  const cgst = opts.interState ? 0 : r2(items.reduce((a, i) => a + i.cgst, 0));
  return {
    items,
    discount: r2(items.reduce((a, i) => a + i.discount, 0) + extra),
    extra_discount: r2(extra),
    subtotal,
    total_gst: totalGst,
    cgst,
    sgst: opts.interState ? 0 : r2(totalGst - cgst),
    igst: opts.interState ? totalGst : 0,
    round_off: roundOff,
    total: r2(net + roundOff),
  };
}

// ───────── Invoice number series (Settings → Billing → Number series) ─────────
const seriesPrefix = (prefix: string, d = new Date()) => prefix.replaceAll("{FY}", fyLabel(d));

/**
 * Next number of a series. Counting continues from the highest number already used in the series
 * (for the default series that includes invoices made before series existed), or from the
 * series' "next number" if an admin set it higher. Pass `issue` inside a transaction to reserve it.
 */
export async function seriesNumber(kind: "service" | "sales", seriesId: number | null | undefined, c?: pg.PoolClient, issue = false) {
  const db: Db = c ?? pool;
  const table = kind === "service" ? "service_invoices" : "sales_invoices";
  const s = (await db.query(
    seriesId
      ? "SELECT * FROM invoice_series WHERE id = $1 AND kind = $2"
      : "SELECT * FROM invoice_series WHERE kind = $1 AND active ORDER BY is_default DESC, id LIMIT 1",
    seriesId ? [seriesId, kind] : [kind]
  )).rows[0];
  if (!s) {
    // No series configured (very old database): fall back to the numbering settings.
    return { number: await nextNumber(kind, c), series_id: null as number | null };
  }
  if (!s.active && issue) throw new HttpError(400, `Number series "${s.name}" is switched off`);
  if (issue && c) await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`series:${s.id}`]);
  const used = await db.query(
    `SELECT COALESCE(MAX((substring(invoice_no from '(\\d+)(?:-D\\d+)?$'))::bigint), 0) AS n FROM ${table}
     WHERE series_id = $1 OR ($2 AND series_id IS NULL)`,
    [s.id, s.is_default]
  );
  const n = Math.max(Number(s.next_number), Number(used.rows[0].n) + 1);
  if (issue) await db.query("UPDATE invoice_series SET next_number = $2 WHERE id = $1", [s.id, n + 1]);
  return { number: `${seriesPrefix(s.prefix)}${String(n).padStart(s.digits, "0")}`, series_id: s.id as number };
}

// ───────── Part sources ─────────
export interface PartSource { code: string; name: string; behaviour: "stock" | "purchase" | "free"; ask_supplier: boolean; active: boolean }
export async function partSources(c?: Pick<pg.PoolClient, "query">) {
  const db: Db = c ?? pool;
  const { rows } = await db.query("SELECT code, name, behaviour, ask_supplier, active FROM part_sources");
  return new Map<string, PartSource>(rows.map((r) => [r.code, r]));
}

/** Indian mobile numbers: exactly 10 digits. Old records keep their stored value if it isn't changed. */
export function checkMobile(label: string, value: string, unchanged?: string | null, required = false) {
  const v = (value ?? "").trim();
  if (!v) { if (required) throw new HttpError(400, `${label} is required`); return; }
  if (unchanged !== undefined && unchanged !== null && v === unchanged) return;
  if (!/^\d{10}$/.test(v)) throw new HttpError(400, `${label} must be exactly 10 digits`);
}
