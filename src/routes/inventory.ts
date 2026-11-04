import { Router } from "express";
import type pg from "pg";
import { z } from "zod";
import { can } from "../auth.js";
import { crudRouter } from "../crud.js";
import { query, tx } from "../db.js";
import { HttpError, Where, idParam, money, optDate, paging, parse, str } from "../lib.js";
import { KIND_TABLE, moveStock, newAverage, removeFromAverage, type ItemKind } from "../stock.js";

type Db = Pick<pg.PoolClient, "query">;
const name = z.string().trim().min(1, "required").max(200);
const kindParam = z.enum(["spare", "product"]);
const optRate = z.preprocess((v) => (v === "" ? null : v), z.coerce.number().min(0).max(100).nullable().optional());

// ───────── Categories ─────────
export const inventoryCategoriesRouter = Router();
inventoryCategoriesRouter.delete("/:id", async (req, res, next) => {
  const n = await query(
    "SELECT (SELECT count(*) FROM spare_parts WHERE category_id = $1) + (SELECT count(*) FROM products WHERE category_id = $1) AS n", [idParam(req)]);
  if (Number(n.rows[0].n) > 0) return void res.status(409).json({ error: `${n.rows[0].n} item(s) use this category. Move them or switch the category off.` });
  next();
});
inventoryCategoriesRouter.use(crudRouter({
  table: "inventory_categories",
  schema: z.object({
    name, code: z.string().trim().toUpperCase().max(8).default(""), hsn: str, gst_rate: optRate, active: z.boolean().default(true),
  }),
  searchCols: ["t.name", "t.code"],
  orderBy: "t.name",
  select: `t.*, (SELECT count(*) FROM spare_parts s WHERE s.category_id = t.id) + (SELECT count(*) FROM products p WHERE p.category_id = t.id) AS item_count`,
}));

// ───────── Part codes: BRAND-001-CAT ─────────
const brandCodeOf = (name: string) => (name.replace(/[^a-z]/gi, "").slice(0, 3) || "GEN").toUpperCase();

async function makePartCode(c: Db, brand: string, categoryId: number | null | undefined) {
  if (!brand.trim()) return "";
  const b = (await c.query("SELECT id, code FROM brands WHERE lower(name) = lower($1)", [brand.trim()])).rows[0];
  let code = (b?.code || "").trim().toUpperCase();
  if (!code) {
    code = brandCodeOf(brand);
    if (b) await c.query("UPDATE brands SET code = $2 WHERE id = $1", [b.id, code]);
  }
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`partcode:${code}`]);
  // Continue after the highest number already used with this brand code, so imported codes never clash.
  const used = await c.query(
    `SELECT COALESCE(MAX((substring(part_code from '^' || $1 || '-(\\d+)'))::int), 0) AS n FROM
       (SELECT part_code FROM spare_parts UNION ALL SELECT part_code FROM products) x`, [code]);
  const seq = (await c.query(
    `INSERT INTO brand_sequences (brand, last_seq) VALUES ($1, $2 + 1)
     ON CONFLICT (brand) DO UPDATE SET last_seq = GREATEST(brand_sequences.last_seq, $2) + 1 RETURNING last_seq`,
    [code, Number(used.rows[0].n)]
  )).rows[0].last_seq;
  const cat = categoryId ? (await c.query("SELECT code FROM inventory_categories WHERE id = $1", [categoryId])).rows[0]?.code : "";
  return `${code}-${String(seq).padStart(3, "0")}${cat ? `-${cat}` : ""}`;
}

// ───────── Items (spare parts / products) ─────────
const itemFields = {
  name, part_code: str, category_id: z.coerce.number().int().positive().nullable().optional(),
  brand: str, model: str, model_number: str, colour: str, batch_id: str,
  purchase_price: money, sale_price: money, min_stock: z.coerce.number().int().min(0).default(2),
  purchase_date: optDate, hsn: str, gst_rate: optRate, active: z.boolean().default(true),
};
const itemSchemas = {
  spare: z.object({ ...itemFields, vendor: str, warranty: str, quantity: z.coerce.number().int().min(0).default(0) }),
  product: z.object({ ...itemFields, quantity: z.coerce.number().int().min(0).default(0) }),
};

function itemsRouter(kind: ItemKind) {
  const r = Router();
  const table = KIND_TABLE[kind];

  r.get("/", async (req, res) => {
    const w = new Where();
    const q = req.query;
    const search = String(q.search ?? "").trim();
    if (search) {
      const p = `%${search}%`;
      w.add(`(t.name ILIKE ? OR t.part_code ILIKE ? OR t.brand ILIKE ? OR t.model ILIKE ? OR t.model_number ILIKE ? OR c.name ILIKE ?${kind === "spare" ? " OR t.vendor ILIKE ?" : ""})`,
        ...Array(kind === "spare" ? 7 : 6).fill(p));
    }
    if (q.category_id) w.add("t.category_id = ?", Number(q.category_id));
    if (q.brand) w.add("lower(t.brand) = lower(?)", String(q.brand));
    if (q.stock === "out") w.add("t.quantity <= 0");
    if (q.stock === "low") w.add("t.quantity > 0 AND t.quantity <= t.min_stock");
    if (q.stock === "in") w.add("t.quantity > 0");
    if (q.active === "1") w.add("t.active");
    if (q.active === "0") w.add("NOT t.active");
    const all = q.all === "1";
    const { page, pageSize, offset } = paging(req);
    const base = `FROM ${table} t LEFT JOIN inventory_categories c ON c.id = t.category_id ${w.sql}`;
    const [{ rows }, agg] = await Promise.all([
      query(`SELECT t.*, c.name AS category_name ${base} ORDER BY ${q.sort === "stock" ? "t.quantity" : "t.id DESC"} ${all ? "" : `LIMIT ${pageSize} OFFSET ${offset}`}`, w.params),
      query(`SELECT count(*) AS n, COALESCE(sum(GREATEST(t.quantity,0) * COALESCE(t.avg_cost, t.purchase_price)),0) AS value ${base}`, w.params),
    ]);
    res.json({ rows, total: agg.rows[0].n, value: agg.rows[0].value, page, pageSize: all ? agg.rows[0].n : pageSize });
  });

  r.get("/:id", async (req, res) => {
    const { rows } = await query(`SELECT t.*, c.name AS category_name FROM ${table} t LEFT JOIN inventory_categories c ON c.id = t.category_id WHERE t.id = $1`, [idParam(req)]);
    if (!rows[0]) throw new HttpError(404, "Item not found");
    res.json(rows[0]);
  });

  r.post("/", async (req, res) => {
    const d = parse(itemSchemas[kind], req.body) as Record<string, any>;
    const row = await tx(async (c) => {
      if (d.category_id && (!d.hsn || d.gst_rate == null)) {
        const cat = (await c.query("SELECT hsn, gst_rate FROM inventory_categories WHERE id = $1", [d.category_id])).rows[0];
        if (cat) { d.hsn ||= cat.hsn; d.gst_rate ??= cat.gst_rate; }
      }
      if (!d.part_code) d.part_code = await makePartCode(c, d.brand, d.category_id);
      const opening = d.quantity;
      const data: Record<string, any> = { ...d, quantity: 0, avg_cost: d.purchase_price || null };
      const keys = Object.keys(data);
      const ins = (await c.query(
        `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING id`,
        keys.map((k) => data[k])
      )).rows[0];
      if (opening) await moveStock(c, kind, ins.id, opening, { movement: "OPENING", unitCost: d.purchase_price, remarks: "Opening stock", userId: req.user?.id });
      return (await c.query(`SELECT * FROM ${table} WHERE id = $1`, [ins.id])).rows[0];
    });
    res.status(201).json(row);
  });

  /** Give part codes to items that have none (needed for barcode labels). */
  r.post("/assign-codes", async (req, res) => {
    if (!can(req, "inventory.manage")) throw new HttpError(403, "You don't have permission to do this");
    const ids = parse(z.object({ ids: z.array(z.coerce.number().int().positive()).max(2000) }), req.body).ids;
    const updated = await tx(async (c) => {
      const rows = (await c.query(`SELECT id, brand, category_id FROM ${table} WHERE id = ANY($1::int[]) AND trim(part_code) = '' ORDER BY id`, [ids])).rows;
      for (const r of rows) {
        const code = await makePartCode(c, r.brand?.trim() || "General", r.category_id);
        await c.query(`UPDATE ${table} SET part_code = $2, updated_at = now() WHERE id = $1`, [r.id, code]);
      }
      return rows.length;
    });
    res.json({ updated });
  });

  /** Quantity can't be typed over here: use a purchase or a stock adjustment, so every change is in the ledger. */
  r.put("/:id", async (req, res) => {
    const d = parse(itemSchemas[kind].partial(), req.body) as Record<string, any>;
    const sent = new Set(Object.keys(req.body ?? {}));
    delete d.quantity;
    const data = Object.fromEntries(Object.entries(d).filter(([k]) => sent.has(k)));
    if (!Object.keys(data).length) throw new HttpError(400, "Nothing to update");
    const keys = Object.keys(data);
    const { rows } = await query(
      `UPDATE ${table} SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1 RETURNING *`,
      [idParam(req), ...keys.map((k) => data[k])]
    );
    if (!rows[0]) throw new HttpError(404, "Item not found");
    res.json(rows[0]);
  });

  r.delete("/:id", async (req, res) => {
    const id = idParam(req);
    const used = await query(
      kind === "spare"
        ? `SELECT (SELECT count(*) FROM jobsheet_parts WHERE spare_part_id = $1) + (SELECT count(*) FROM service_invoice_items WHERE spare_part_id = $1)
               + (SELECT count(*) FROM purchase_items WHERE item_kind = 'spare' AND item_id = $1) AS n`
        : `SELECT (SELECT count(*) FROM sales_invoice_items WHERE product_id = $1) + (SELECT count(*) FROM purchase_items WHERE item_kind = 'product' AND item_id = $1) AS n`,
      [id]);
    if (Number(used.rows[0].n) > 0) throw new HttpError(409, "This item is used on job sheets, invoices or purchases. Switch it off (Active = No) instead of deleting.");
    const { rowCount } = await query(`DELETE FROM ${table} WHERE id = $1`, [id]);
    if (!rowCount) throw new HttpError(404, "Item not found");
    await query("DELETE FROM stock_movements WHERE item_kind = $1 AND item_id = $2", [kind, id]);
    res.json({ ok: true });
  });

  return r;
}
export const sparePartsRouter = itemsRouter("spare");
export const productsRouter = itemsRouter("product");

// ───────── Numbering: PUR-2026-0001, ADJ-2026-0001 ─────────
async function nextDocNo(c: Db, table: "purchases" | "stock_adjustments", col: string, prefix: string) {
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`doc:${table}`]);
  const p = `${prefix}-${new Date().getFullYear()}-`;
  const r = await c.query(`SELECT COALESCE(MAX((substring(${col} from '(\\d+)$'))::int), 0) AS n FROM ${table} WHERE ${col} LIKE $1`, [`${p}%`]);
  return `${p}${String(Number(r.rows[0].n) + 1).padStart(4, "0")}`;
}

// ───────── Purchases (stock in) ─────────
const purchaseSchema = z.object({
  purchase_date: optDate, vendor: z.string().trim().min(1, "Vendor is required").max(200),
  vendor_invoice_no: str, vendor_invoice_date: optDate, remarks: str,
  items: z.array(z.object({
    item_kind: kindParam.default("spare"),
    item_id: z.coerce.number().int().positive().nullable().optional(),
    // a new item created inside the purchase
    new_item: z.object({ name, brand: str, model: str, category_id: z.coerce.number().int().positive().nullable().optional(), min_stock: z.coerce.number().int().min(0).default(2) }).optional(),
    qty: z.coerce.number().int().min(1),
    cost: money, sale_price: money, vendor_warranty: str,
  })).min(1, "Add at least one item"),
});
type PurchaseIn = z.infer<typeof purchaseSchema>;

async function applyPurchase(c: pg.PoolClient, purchaseId: number, purchaseNo: string, d: PurchaseIn, userId?: number) {
  let total = 0;
  for (const it of d.items) {
    const table = KIND_TABLE[it.item_kind];
    let itemId = it.item_id ?? null;
    if (!itemId) {
      if (!it.new_item) throw new HttpError(400, "Pick an item or add a new one");
      const n = it.new_item;
      const dup = (await c.query(`SELECT id FROM ${table} WHERE lower(name) = lower($1) AND lower(brand) = lower($2) AND lower(model) = lower($3)`, [n.name, n.brand, n.model])).rows[0];
      if (dup) itemId = dup.id;
      else {
        const cat = n.category_id ? (await c.query("SELECT hsn, gst_rate FROM inventory_categories WHERE id = $1", [n.category_id])).rows[0] : null;
        const code = await makePartCode(c, n.brand, n.category_id);
        itemId = (await c.query(
          `INSERT INTO ${table} (name, brand, model, category_id, min_stock, part_code, purchase_price, sale_price, avg_cost, quantity, hsn, gst_rate${it.item_kind === "spare" ? ", vendor" : ""})
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,0,$9,$10${it.item_kind === "spare" ? ", $11" : ""}) RETURNING id`,
          [n.name, n.brand, n.model, n.category_id ?? null, n.min_stock, code, it.cost, it.sale_price, cat?.hsn ?? "", cat?.gst_rate ?? null, ...(it.item_kind === "spare" ? [d.vendor] : [])]
        )).rows[0].id;
      }
    }
    const cur = (await c.query(`SELECT id, name, quantity, avg_cost FROM ${table} WHERE id = $1 FOR UPDATE`, [itemId])).rows[0];
    if (!cur) throw new HttpError(400, "An item in this purchase no longer exists");
    const avg = newAverage(Number(cur.quantity), cur.avg_cost == null ? null : Number(cur.avg_cost), it.qty, it.cost);
    await c.query(
      `UPDATE ${table} SET avg_cost = $2, purchase_price = $3, sale_price = CASE WHEN $4 > 0 THEN $4 ELSE sale_price END,
              purchase_date = COALESCE($5::date, purchase_date) WHERE id = $1`,
      [itemId, avg, it.cost, it.sale_price, d.purchase_date ?? null]
    );
    await moveStock(c, it.item_kind, itemId!, it.qty, { movement: "PURCHASE", refType: "purchase", refId: purchaseId, refNo: purchaseNo, unitCost: it.cost, remarks: d.vendor, userId });
    const line = Math.round(it.qty * it.cost * 100) / 100;
    total += line;
    await c.query(
      `INSERT INTO purchase_items (purchase_id, item_kind, item_id, name, qty, cost, sale_price, vendor_warranty, total) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [purchaseId, it.item_kind, itemId, cur.name, it.qty, it.cost, it.sale_price, it.vendor_warranty, line]
    );
  }
  await c.query("UPDATE purchases SET total = $2 WHERE id = $1", [purchaseId, Math.round(total * 100) / 100]);
}

/** Take a purchase's stock back out (edit or delete). Refused if those units were already used. */
async function reversePurchase(c: pg.PoolClient, purchaseId: number, purchaseNo: string, why: string, userId?: number) {
  const ret = (await c.query("SELECT out_no FROM stock_outs WHERE purchase_id = $1 AND status = 'done' LIMIT 1", [purchaseId])).rows[0];
  if (ret) throw new HttpError(409, `${purchaseNo} has a purchase return (${ret.out_no}). Cancel the return first.`);
  const items = (await c.query("SELECT * FROM purchase_items WHERE purchase_id = $1", [purchaseId])).rows;
  for (const it of items) {
    const table = KIND_TABLE[it.item_kind as ItemKind];
    const cur = (await c.query(`SELECT id, name, quantity, avg_cost FROM ${table} WHERE id = $1 FOR UPDATE`, [it.item_id])).rows[0];
    if (!cur) continue;
    if (Number(cur.quantity) < it.qty) {
      throw new HttpError(409, `Can't ${why === "Purchase deleted" ? "delete" : "change"} ${purchaseNo}: only ${cur.quantity} of “${cur.name}” left in stock, ${it.qty} were bought. Some were already used — use a stock adjustment instead.`);
    }
    const avg = removeFromAverage(Number(cur.quantity), cur.avg_cost == null ? null : Number(cur.avg_cost), it.qty, Number(it.cost));
    await c.query(`UPDATE ${table} SET avg_cost = $2 WHERE id = $1`, [it.item_id, avg]);
    await moveStock(c, it.item_kind, it.item_id, -it.qty, { movement: "PURCHASE_REVERSAL", refType: "purchase", refId: purchaseId, refNo: purchaseNo, unitCost: Number(it.cost), remarks: why, userId });
  }
  await c.query("DELETE FROM purchase_items WHERE purchase_id = $1", [purchaseId]);
}

export const purchasesRouter = Router();
purchasesRouter.get("/", async (req, res) => {
  const w = new Where();
  const search = String(req.query.search ?? "").trim();
  if (search) { const p = `%${search}%`; w.add("(p.purchase_no ILIKE ? OR p.vendor ILIKE ? OR p.vendor_invoice_no ILIKE ?)", p, p, p); }
  if (req.query.from) w.add("p.purchase_date >= ?::date", String(req.query.from));
  if (req.query.to) w.add("p.purchase_date <= ?::date", String(req.query.to));
  if (req.query.vendor) w.add("p.vendor = ?", String(req.query.vendor));
  const { page, pageSize, offset } = paging(req);
  const [{ rows }, agg] = await Promise.all([
    query(`SELECT p.*, u.name AS user_name, (SELECT count(*) FROM purchase_items i WHERE i.purchase_id = p.id) AS item_count,
                  (SELECT COALESCE(sum(qty),0) FROM purchase_items i WHERE i.purchase_id = p.id) AS total_qty
           FROM purchases p LEFT JOIN users u ON u.id = p.user_id ${w.sql}
           ORDER BY p.purchase_date DESC, p.id DESC LIMIT ${pageSize} OFFSET ${offset}`, w.params),
    query(`SELECT count(*) AS n, COALESCE(sum(total),0) AS amount FROM purchases p ${w.sql}`, w.params),
  ]);
  res.json({ rows, total: agg.rows[0].n, amount: agg.rows[0].amount, page, pageSize });
});
purchasesRouter.get("/vendors", async (_req, res) => {
  const { rows } = await query(`SELECT vendor AS name, count(*) AS n FROM purchases GROUP BY vendor
                                UNION SELECT DISTINCT vendor, 0 FROM spare_parts WHERE vendor <> '' ORDER BY 2 DESC, 1 LIMIT 300`);
  res.json({ rows: [...new Map(rows.map((r) => [r.name.toLowerCase(), r])).values()] });
});
purchasesRouter.get("/next-number", async (_req, res) => {
  const r = await tx((c) => nextDocNo(c, "purchases", "purchase_no", "PUR"));
  res.json({ number: r });
});
purchasesRouter.get("/:id", async (req, res) => {
  const id = idParam(req);
  const p = (await query("SELECT p.*, u.name AS user_name FROM purchases p LEFT JOIN users u ON u.id = p.user_id WHERE p.id = $1", [id])).rows[0];
  if (!p) throw new HttpError(404, "Purchase not found");
  const items = await query(
    `SELECT i.*, COALESCE(s.part_code, pr.part_code) AS part_code, COALESCE(s.quantity, pr.quantity) AS in_stock,
            COALESCE(s.brand, pr.brand) AS brand, COALESCE(s.model, pr.model) AS model
     FROM purchase_items i
     LEFT JOIN spare_parts s ON i.item_kind = 'spare' AND s.id = i.item_id
     LEFT JOIN products pr ON i.item_kind = 'product' AND pr.id = i.item_id
     WHERE i.purchase_id = $1 ORDER BY i.id`, [id]);
  res.json({ ...p, items: items.rows });
});
purchasesRouter.post("/", async (req, res) => {
  const d = parse(purchaseSchema, req.body);
  const out = await tx(async (c) => {
    const no = await nextDocNo(c, "purchases", "purchase_no", "PUR");
    const p = (await c.query(
      `INSERT INTO purchases (purchase_no, purchase_date, vendor, vendor_invoice_no, vendor_invoice_date, remarks, user_id)
       VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, $4, $5, $6, $7) RETURNING *`,
      [no, d.purchase_date ?? null, d.vendor, d.vendor_invoice_no, d.vendor_invoice_date ?? null, d.remarks, req.user?.id ?? null]
    )).rows[0];
    await applyPurchase(c, p.id, no, d, req.user?.id);
    return p;
  });
  res.status(201).json(out);
});
purchasesRouter.put("/:id", async (req, res) => {
  const id = idParam(req);
  const d = parse(purchaseSchema, req.body);
  await tx(async (c) => {
    const p = (await c.query("SELECT * FROM purchases WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!p) throw new HttpError(404, "Purchase not found");
    await reversePurchase(c, id, p.purchase_no, "Purchase edited", req.user?.id);
    await c.query(
      `UPDATE purchases SET purchase_date = COALESCE($2::date, purchase_date), vendor = $3, vendor_invoice_no = $4, vendor_invoice_date = $5, remarks = $6 WHERE id = $1`,
      [id, d.purchase_date ?? null, d.vendor, d.vendor_invoice_no, d.vendor_invoice_date ?? null, d.remarks]
    );
    await applyPurchase(c, id, p.purchase_no, d, req.user?.id);
  });
  res.json({ id });
});
purchasesRouter.delete("/:id", async (req, res) => {
  if (!can(req, "inventory.manage")) throw new HttpError(403, "You don't have permission to do this");
  const id = idParam(req);
  await tx(async (c) => {
    const p = (await c.query("SELECT * FROM purchases WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!p) throw new HttpError(404, "Purchase not found");
    await reversePurchase(c, id, p.purchase_no, "Purchase deleted", req.user?.id);
    await c.query("DELETE FROM purchases WHERE id = $1", [id]);
  });
  res.json({ ok: true });
});

// ───────── Stock adjustments (physical count) ─────────
export const ADJUSTMENT_REASONS = ["Physical count", "Damaged", "Missing / lost", "Inventory error", "Returned to vendor", "Other"];
export const adjustmentsRouter = Router();
adjustmentsRouter.get("/", async (req, res) => {
  const w = new Where();
  const search = String(req.query.search ?? "").trim();
  if (search) { const p = `%${search}%`; w.add("(a.adj_no ILIKE ? OR a.reason ILIKE ? OR a.remarks ILIKE ? OR EXISTS (SELECT 1 FROM stock_adjustment_items i WHERE i.adjustment_id = a.id AND i.name ILIKE ?))", p, p, p, p); }
  const { page, pageSize, offset } = paging(req);
  const [{ rows }, count] = await Promise.all([
    query(`SELECT a.*, u.name AS user_name, (SELECT count(*) FROM stock_adjustment_items i WHERE i.adjustment_id = a.id) AS item_count,
                  (SELECT COALESCE(sum(difference),0) FROM stock_adjustment_items i WHERE i.adjustment_id = a.id) AS net
           FROM stock_adjustments a LEFT JOIN users u ON u.id = a.user_id ${w.sql}
           ORDER BY a.adj_date DESC, a.id DESC LIMIT ${pageSize} OFFSET ${offset}`, w.params),
    query(`SELECT count(*) AS n FROM stock_adjustments a ${w.sql}`, w.params),
  ]);
  res.json({ rows, total: count.rows[0].n, page, pageSize, reasons: ADJUSTMENT_REASONS });
});
adjustmentsRouter.get("/:id", async (req, res) => {
  const id = idParam(req);
  const a = (await query("SELECT a.*, u.name AS user_name FROM stock_adjustments a LEFT JOIN users u ON u.id = a.user_id WHERE a.id = $1", [id])).rows[0];
  if (!a) throw new HttpError(404, "Adjustment not found");
  const items = await query("SELECT * FROM stock_adjustment_items WHERE adjustment_id = $1 ORDER BY id", [id]);
  res.json({ ...a, items: items.rows });
});
adjustmentsRouter.post("/", async (req, res) => {
  const d = parse(z.object({
    adj_date: optDate, reason: z.string().trim().min(1, "Pick a reason"), remarks: str,
    items: z.array(z.object({ item_kind: kindParam.default("spare"), item_id: z.coerce.number().int().positive(), counted_qty: z.coerce.number().int().min(0) })).min(1, "Add at least one item"),
  }), req.body);
  const keys = d.items.map((i) => `${i.item_kind}:${i.item_id}`);
  if (new Set(keys).size !== keys.length) throw new HttpError(400, "The same item is listed twice");
  const out = await tx(async (c) => {
    const no = await nextDocNo(c, "stock_adjustments", "adj_no", "ADJ");
    const a = (await c.query(
      "INSERT INTO stock_adjustments (adj_no, adj_date, reason, remarks, user_id) VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, $4, $5) RETURNING *",
      [no, d.adj_date ?? null, d.reason, d.remarks, req.user?.id ?? null]
    )).rows[0];
    let changed = 0;
    for (const it of d.items) {
      const cur = (await c.query(`SELECT id, name, quantity, avg_cost FROM ${KIND_TABLE[it.item_kind]} WHERE id = $1 FOR UPDATE`, [it.item_id])).rows[0];
      if (!cur) throw new HttpError(400, "An item in this adjustment no longer exists");
      const diff = it.counted_qty - Number(cur.quantity);
      await c.query(
        "INSERT INTO stock_adjustment_items (adjustment_id, item_kind, item_id, name, system_qty, counted_qty, difference) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [a.id, it.item_kind, it.item_id, cur.name, cur.quantity, it.counted_qty, diff]
      );
      if (diff) {
        changed++;
        await moveStock(c, it.item_kind, it.item_id, diff, {
          movement: "ADJUSTMENT", refType: "adjustment", refId: a.id, refNo: no, unitCost: cur.avg_cost, remarks: [d.reason, d.remarks].filter(Boolean).join(" · "), userId: req.user?.id,
        });
      }
    }
    return { ...a, changed };
  });
  res.status(201).json(out);
});

// ───────── Stock ledger ─────────
export const ledgerRouter = Router();
ledgerRouter.get("/", async (req, res) => {
  const w = new Where();
  const q = req.query;
  if (q.kind) w.add("m.item_kind = ?", String(q.kind));
  if (q.item_id) w.add("m.item_id = ?", Number(q.item_id));
  if (q.movement) w.add("m.movement = ANY(?::text[])", String(q.movement).split(","));
  if (q.from) w.add("m.created_at >= ?::date", String(q.from));
  if (q.to) w.add("m.created_at < (?::date + 1)", String(q.to));
  const search = String(q.search ?? "").trim();
  if (search) {
    const p = `%${search}%`;
    w.add("(COALESCE(s.name, pr.name) ILIKE ? OR COALESCE(s.part_code, pr.part_code) ILIKE ? OR m.ref_no ILIKE ? OR m.remarks ILIKE ? OR u.name ILIKE ?)", p, p, p, p, p);
  }
  const { page, pageSize, offset } = paging(req);
  const base = `FROM stock_movements m
    LEFT JOIN spare_parts s ON m.item_kind = 'spare' AND s.id = m.item_id
    LEFT JOIN products pr ON m.item_kind = 'product' AND pr.id = m.item_id
    LEFT JOIN users u ON u.id = m.user_id ${w.sql}`;
  const [{ rows }, count] = await Promise.all([
    query(`SELECT m.*, COALESCE(s.name, pr.name) AS item_name, COALESCE(s.part_code, pr.part_code) AS part_code,
                  COALESCE(s.brand, pr.brand) AS brand, COALESCE(s.model, pr.model) AS model, u.name AS user_name
           ${base} ORDER BY m.created_at DESC, m.id DESC LIMIT ${pageSize} OFFSET ${offset}`, w.params),
    query(`SELECT count(*) AS n, COALESCE(sum(m.qty) FILTER (WHERE m.qty > 0),0) AS qty_in, COALESCE(-sum(m.qty) FILTER (WHERE m.qty < 0),0) AS qty_out ${base}`, w.params),
  ]);
  res.json({ rows, total: count.rows[0].n, qty_in: count.rows[0].qty_in, qty_out: count.rows[0].qty_out, page, pageSize });
});

// ───────── Overview ─────────
export const inventorySummaryRouter = Router();
inventorySummaryRouter.get("/", async (_req, res) => {
  const per = (t: string, kind: ItemKind) => `
    SELECT '${kind}' AS kind, count(*) FILTER (WHERE active) AS items,
           count(*) FILTER (WHERE active AND quantity <= 0) AS out_of_stock,
           count(*) FILTER (WHERE active AND quantity < 0) AS negative,
           count(*) FILTER (WHERE active AND quantity > 0 AND quantity <= min_stock) AS low_stock,
           COALESCE(sum(GREATEST(quantity,0)), 0) AS units,
           COALESCE(sum(GREATEST(quantity,0) * COALESCE(avg_cost, purchase_price)), 0) AS value
    FROM ${t}`;
  const [totals, low, dead, byCat, recent, month] = await Promise.all([
    query(`${per("spare_parts", "spare")} UNION ALL ${per("products", "product")}`),
    query(`(SELECT 'spare' AS kind, id, name, part_code, brand, model, quantity, min_stock FROM spare_parts WHERE active AND quantity <= min_stock)
           UNION ALL (SELECT 'product', id, name, part_code, brand, model, quantity, min_stock FROM products WHERE active AND quantity <= min_stock)
           ORDER BY quantity, name LIMIT 15`),
    // Dead stock: items in stock that haven't gone out in 90 days
    query(`SELECT * FROM (
             SELECT 'spare' AS kind, s.id, s.name, s.part_code, s.quantity, s.quantity * COALESCE(s.avg_cost, s.purchase_price) AS value,
                    (SELECT max(created_at) FROM stock_movements m WHERE m.item_kind = 'spare' AND m.item_id = s.id AND m.qty < 0) AS last_out,
                    COALESCE((SELECT max(created_at) FROM stock_movements m WHERE m.item_kind = 'spare' AND m.item_id = s.id AND m.movement = 'PURCHASE'), s.purchase_date, s.created_at) AS last_in
             FROM spare_parts s WHERE s.active AND s.quantity > 0
             UNION ALL
             SELECT 'product', p.id, p.name, p.part_code, p.quantity, p.quantity * COALESCE(p.avg_cost, p.purchase_price),
                    (SELECT max(created_at) FROM stock_movements m WHERE m.item_kind = 'product' AND m.item_id = p.id AND m.qty < 0),
                    COALESCE((SELECT max(created_at) FROM stock_movements m WHERE m.item_kind = 'product' AND m.item_id = p.id AND m.movement = 'PURCHASE'), p.purchase_date, p.created_at)
             FROM products p WHERE p.active AND p.quantity > 0) x
           -- in stock for 90+ days without anything going out
           WHERE COALESCE(last_out, last_in) < now() - interval '90 days' ORDER BY value DESC LIMIT 10`),
    query(`SELECT COALESCE(c.name, 'No category') AS category, count(*) AS items,
                  COALESCE(sum(GREATEST(t.quantity,0) * COALESCE(t.avg_cost, t.purchase_price)), 0) AS value
           FROM (SELECT category_id, quantity, avg_cost, purchase_price FROM spare_parts WHERE active
                 UNION ALL SELECT category_id, quantity, avg_cost, purchase_price FROM products WHERE active) t
           LEFT JOIN inventory_categories c ON c.id = t.category_id GROUP BY 1 ORDER BY 3 DESC`),
    query(`SELECT m.*, COALESCE(s.name, pr.name) AS item_name, u.name AS user_name FROM stock_movements m
           LEFT JOIN spare_parts s ON m.item_kind = 'spare' AND s.id = m.item_id
           LEFT JOIN products pr ON m.item_kind = 'product' AND pr.id = m.item_id
           LEFT JOIN users u ON u.id = m.user_id WHERE m.movement <> 'OPENING' ORDER BY m.created_at DESC, m.id DESC LIMIT 10`),
    query(`SELECT COALESCE(sum(total),0) AS purchased, count(*) AS purchases FROM purchases WHERE purchase_date >= date_trunc('month', CURRENT_DATE)`),
  ]);
  res.json({ totals: totals.rows, low: low.rows, dead: dead.rows, byCategory: byCat.rows, recent: recent.rows, month: month.rows[0] });
});

// ───────── Stock out: purchase returns and material out ─────────
export const MATERIAL_OUT_REASONS = ["Internal use / shop use", "Sent to another branch", "Sent to vendor for repair", "Scrap / damaged", "Sample / demo", "Given free to customer", "Other"];
export const RETURN_REASONS = ["Defective / not working", "Wrong part supplied", "Damaged in transit", "Excess quantity", "Price issue", "Other"];

const stockOutSchema = z.object({
  kind: z.enum(["purchase_return", "material_out"]),
  out_date: optDate,
  party: str,
  purchase_id: z.coerce.number().int().positive().nullable().optional(),
  reason: z.string().trim().min(1, "Pick a reason"),
  reference: str, remarks: str,
  items: z.array(z.object({
    item_kind: kindParam.default("spare"),
    item_id: z.coerce.number().int().positive(),
    qty: z.coerce.number().int().min(1),
    cost: z.coerce.number().min(0).optional(),        // returns: price the vendor credits; default = purchase cost or average cost
  })).min(1, "Add at least one item"),
});

/** How many of each item from a purchase are still returnable (bought − already returned on active returns). */
async function returnableFromPurchase(c: Db, purchaseId: number, excludeOutId = 0) {
  const { rows } = await c.query(
    `SELECT i.item_kind, i.item_id, sum(i.qty)::int AS bought, max(i.cost) AS cost,
            COALESCE((SELECT sum(oi.qty) FROM stock_out_items oi JOIN stock_outs o ON o.id = oi.stock_out_id
                      WHERE o.purchase_id = $1 AND o.status = 'done' AND o.id <> $2 AND oi.item_kind = i.item_kind AND oi.item_id = i.item_id), 0)::int AS returned
     FROM purchase_items i WHERE i.purchase_id = $1 GROUP BY i.item_kind, i.item_id`, [purchaseId, excludeOutId]);
  return new Map(rows.map((r) => [`${r.item_kind}:${r.item_id}`, r]));
}

export const stockOutsRouter = Router();
stockOutsRouter.get("/", async (req, res) => {
  const w = new Where();
  if (req.query.kind) w.add("o.kind = ?", String(req.query.kind));
  if (req.query.purchase_id) w.add("o.purchase_id = ?", Number(req.query.purchase_id));
  if (req.query.from) w.add("o.out_date >= ?::date", String(req.query.from));
  if (req.query.to) w.add("o.out_date <= ?::date", String(req.query.to));
  const search = String(req.query.search ?? "").trim();
  if (search) {
    const p = `%${search}%`;
    w.add("(o.out_no ILIKE ? OR o.party ILIKE ? OR o.reason ILIKE ? OR o.reference ILIKE ? OR EXISTS (SELECT 1 FROM stock_out_items i WHERE i.stock_out_id = o.id AND i.name ILIKE ?))", p, p, p, p, p);
  }
  const { page, pageSize, offset } = paging(req);
  const [{ rows }, agg] = await Promise.all([
    query(`SELECT o.*, u.name AS user_name, p.purchase_no,
                  (SELECT count(*) FROM stock_out_items i WHERE i.stock_out_id = o.id) AS item_count,
                  (SELECT COALESCE(sum(qty),0) FROM stock_out_items i WHERE i.stock_out_id = o.id) AS total_qty
           FROM stock_outs o LEFT JOIN users u ON u.id = o.user_id LEFT JOIN purchases p ON p.id = o.purchase_id ${w.sql}
           ORDER BY o.out_date DESC, o.id DESC LIMIT ${pageSize} OFFSET ${offset}`, w.params),
    query(`SELECT count(*) AS n, COALESCE(sum(total) FILTER (WHERE status = 'done'),0) AS amount FROM stock_outs o ${w.sql}`, w.params),
  ]);
  res.json({ rows, total: agg.rows[0].n, amount: agg.rows[0].amount, page, pageSize, reasons: { purchase_return: RETURN_REASONS, material_out: MATERIAL_OUT_REASONS } });
});

/** What can still be returned from one purchase (for the "Return items" button on a purchase). */
stockOutsRouter.get("/returnable/:id", async (req, res) => {
  const id = idParam(req);
  const p = (await query("SELECT id, purchase_no, vendor FROM purchases WHERE id = $1", [id])).rows[0];
  if (!p) throw new HttpError(404, "Purchase not found");
  const map = await returnableFromPurchase({ query: (q: string, v?: unknown[]) => query(q, v) } as Db, id);
  const items = await query(
    `SELECT i.item_kind, i.item_id, i.name, COALESCE(s.quantity, pr.quantity) AS in_stock, COALESCE(s.part_code, pr.part_code) AS part_code
     FROM (SELECT DISTINCT ON (item_kind, item_id) item_kind, item_id, name FROM purchase_items WHERE purchase_id = $1) i
     LEFT JOIN spare_parts s ON i.item_kind = 'spare' AND s.id = i.item_id
     LEFT JOIN products pr ON i.item_kind = 'product' AND pr.id = i.item_id`, [id]);
  res.json({
    purchase: p,
    items: items.rows.map((i) => {
      const r = map.get(`${i.item_kind}:${i.item_id}`);
      return { ...i, bought: r?.bought ?? 0, returned: r?.returned ?? 0, cost: r?.cost ?? 0, returnable: Math.max(0, (r?.bought ?? 0) - (r?.returned ?? 0)) };
    }),
  });
});

stockOutsRouter.get("/:id", async (req, res) => {
  const id = idParam(req);
  const o = (await query(
    `SELECT o.*, u.name AS user_name, p.purchase_no FROM stock_outs o LEFT JOIN users u ON u.id = o.user_id
     LEFT JOIN purchases p ON p.id = o.purchase_id WHERE o.id = $1`, [id])).rows[0];
  if (!o) throw new HttpError(404, "Not found");
  const items = await query(
    `SELECT i.*, COALESCE(s.part_code, pr.part_code) AS part_code, COALESCE(s.quantity, pr.quantity) AS in_stock
     FROM stock_out_items i LEFT JOIN spare_parts s ON i.item_kind = 'spare' AND s.id = i.item_id
     LEFT JOIN products pr ON i.item_kind = 'product' AND pr.id = i.item_id WHERE i.stock_out_id = $1 ORDER BY i.id`, [id]);
  res.json({ ...o, items: items.rows });
});

stockOutsRouter.post("/", async (req, res) => {
  if (!can(req, "inventory.manage")) throw new HttpError(403, "You don't have permission to do this");
  const d = parse(stockOutSchema, req.body);
  const isReturn = d.kind === "purchase_return";
  if (isReturn && !d.party && !d.purchase_id) throw new HttpError(400, "Enter the vendor you're returning to");
  if (!isReturn) d.purchase_id = null;
  const out = await tx(async (c) => {
    let party = d.party;
    let allowed: Awaited<ReturnType<typeof returnableFromPurchase>> | null = null;
    if (isReturn && d.purchase_id) {
      const p = (await c.query("SELECT vendor FROM purchases WHERE id = $1", [d.purchase_id])).rows[0];
      if (!p) throw new HttpError(400, "That purchase doesn't exist");
      party ||= p.vendor;
      allowed = await returnableFromPurchase(c, d.purchase_id);
    }
    const no = await nextOutNo(c, isReturn ? "PRT" : "MOUT");
    const o = (await c.query(
      `INSERT INTO stock_outs (out_no, kind, out_date, party, purchase_id, reason, reference, remarks, user_id)
       VALUES ($1,$2,COALESCE($3::date, CURRENT_DATE),$4,$5,$6,$7,$8,$9) RETURNING *`,
      [no, d.kind, d.out_date ?? null, party, d.purchase_id ?? null, d.reason, d.reference, d.remarks, req.user?.id ?? null]
    )).rows[0];
    let total = 0;
    const seen = new Map<string, number>();
    for (const it of d.items) {
      const k = `${it.item_kind}:${it.item_id}`;
      seen.set(k, (seen.get(k) ?? 0) + it.qty);
      if (allowed) {
        const a = allowed.get(k);
        if (!a) throw new HttpError(400, "An item isn't on that purchase");
        if (seen.get(k)! > a.bought - a.returned) throw new HttpError(409, `Only ${a.bought - a.returned} can still be returned from this purchase for one of the items`);
      }
      const table = KIND_TABLE[it.item_kind];
      const cur = (await c.query(`SELECT id, name, quantity, avg_cost, purchase_price FROM ${table} WHERE id = $1 FOR UPDATE`, [it.item_id])).rows[0];
      if (!cur) throw new HttpError(400, "An item no longer exists");
      const avg = cur.avg_cost == null ? Number(cur.purchase_price) : Number(cur.avg_cost);
      const cost = isReturn ? (it.cost ?? (allowed?.get(k)?.cost != null ? Number(allowed.get(k)!.cost) : avg)) : avg;
      if (isReturn) {
        // Returned at the price paid: take that value back out of the average cost
        const next = removeFromAverage(Number(cur.quantity), avg, it.qty, cost);
        await c.query(`UPDATE ${table} SET avg_cost = $2 WHERE id = $1`, [it.item_id, next]);
      }
      await moveStock(c, it.item_kind, it.item_id, -it.qty, {
        movement: isReturn ? "PURCHASE_RETURN" : "MATERIAL_OUT", refType: "stock_out", refId: o.id, refNo: no, unitCost: cost,
        remarks: [party, d.reason].filter(Boolean).join(" · "), userId: req.user?.id, noNegative: true,
      });
      const line = Math.round(it.qty * cost * 100) / 100;
      total += line;
      await c.query("INSERT INTO stock_out_items (stock_out_id, item_kind, item_id, name, qty, cost, total) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [o.id, it.item_kind, it.item_id, cur.name, it.qty, cost, line]);
    }
    await c.query("UPDATE stock_outs SET total = $2 WHERE id = $1", [o.id, Math.round(total * 100) / 100]);
    return { ...o, total };
  });
  res.status(201).json(out);
});

/** Cancel: put the stock back (kept for the record, shown as cancelled). */
stockOutsRouter.post("/:id/cancel", async (req, res) => {
  if (!can(req, "inventory.manage")) throw new HttpError(403, "You don't have permission to do this");
  const id = idParam(req);
  await tx(async (c) => {
    const o = (await c.query("SELECT * FROM stock_outs WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!o) throw new HttpError(404, "Not found");
    if (o.status === "cancelled") throw new HttpError(409, `${o.out_no} is already cancelled`);
    for (const it of (await c.query("SELECT * FROM stock_out_items WHERE stock_out_id = $1", [id])).rows) {
      const table = KIND_TABLE[it.item_kind as ItemKind];
      const cur = (await c.query(`SELECT quantity, avg_cost FROM ${table} WHERE id = $1 FOR UPDATE`, [it.item_id])).rows[0];
      if (!cur) continue;
      if (o.kind === "purchase_return") {
        const next = newAverage(Number(cur.quantity), cur.avg_cost == null ? null : Number(cur.avg_cost), it.qty, Number(it.cost));
        await c.query(`UPDATE ${table} SET avg_cost = $2 WHERE id = $1`, [it.item_id, next]);
      }
      await moveStock(c, it.item_kind, it.item_id, it.qty, {
        movement: "OUT_CANCELLED", refType: "stock_out", refId: id, refNo: o.out_no, unitCost: Number(it.cost), remarks: "Cancelled", userId: req.user?.id,
      });
    }
    await c.query("UPDATE stock_outs SET status = 'cancelled', cancelled_at = now() WHERE id = $1", [id]);
  });
  res.json({ ok: true });
});

async function nextOutNo(c: Db, prefix: "PRT" | "MOUT") {
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`doc:stock_outs:${prefix}`]);
  const p = `${prefix}-${new Date().getFullYear()}-`;
  const r = await c.query(`SELECT COALESCE(MAX((substring(out_no from '(\\d+)$'))::int), 0) AS n FROM stock_outs WHERE out_no LIKE $1`, [`${p}%`]);
  return `${p}${String(Number(r.rows[0].n) + 1).padStart(4, "0")}`;
}
