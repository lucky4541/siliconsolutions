import { Router } from "express";
import { z } from "zod";
import { crudRouter } from "../crud.js";
import { query } from "../db.js";
import { money, optDate, str } from "../lib.js";

const name = z.string().trim().min(1, "required").max(200);

export const brandsRouter = crudRouter({
  table: "brands",
  schema: z.object({ name, manufacturer: str }),
  searchCols: ["t.name", "t.manufacturer"],
  orderBy: "t.name",
  select: "t.*, (SELECT count(*) FROM device_models m WHERE m.brand_id = t.id) AS model_count, ARRAY(SELECT DISTINCT m.device_type FROM device_models m WHERE m.brand_id = t.id AND m.device_type <> '') AS device_types",
});

export const modelsRouter = crudRouter({
  table: "device_models",
  schema: z.object({ name, brand_id: z.coerce.number().int().positive(), device_type: z.string().trim().max(60).default("") }),
  searchCols: ["t.name", "b.name"],
  filters: { brand_id: "int", device_type: "text" },
  orderBy: "b.name, t.name",
  select: "t.*, b.name AS brand_name",
  joins: "LEFT JOIN brands b ON b.id = t.brand_id",
});

export const problemsRouter = crudRouter({
  table: "problems",
  schema: z.object({ name }),
  searchCols: ["t.name"],
  orderBy: "t.id",
  select: "t.*, (SELECT count(*) FROM symptoms s WHERE s.problem_id = t.id) AS symptom_count",
});

export const symptomsRouter = crudRouter({
  table: "symptoms",
  schema: z.object({ name, code: str, problem_id: z.coerce.number().int().positive() }),
  searchCols: ["t.name", "t.code", "p.name"],
  filters: { problem_id: "int" },
  orderBy: "p.id, t.id",
  select: "t.*, p.name AS problem_name",
  joins: "LEFT JOIN problems p ON p.id = t.problem_id",
});

export const enquiriesRouter = crudRouter({
  table: "enquiries",
  schema: z.object({
    name, phone: str, email: str, enquiry: str, approx_cost: money,
    status: z.enum(["pending", "served", "not_served"]).default("pending"),
  }),
  searchCols: ["t.name", "t.phone", "t.enquiry"],
  filters: { status: "text" },
  orderBy: "t.id DESC",
});

/** Bulk import rows (from an Excel upload) into spare_parts or products. */
export const bulkRouter = Router();
const bulkSchemas = {
  spare_parts: z.array(z.object({
    name, part_code: str, vendor: str, batch_id: str, brand: str, model: str, colour: str,
    purchase_price: money, sale_price: money, warranty: str, quantity: z.coerce.number().int().default(0), purchase_date: optDate,
  })).max(5000),
  products: z.array(z.object({
    name, batch_id: str, brand: str, model: str, colour: str,
    purchase_price: money, sale_price: money, quantity: z.coerce.number().int().default(0), purchase_date: optDate,
  })).max(5000),
};
bulkRouter.post("/:table", async (req, res) => {
  const table = req.params.table as keyof typeof bulkSchemas;
  const schema = bulkSchemas[table];
  if (!schema) return void res.status(404).json({ error: "Unknown table" });
  const r = schema.safeParse(req.body.rows);
  if (!r.success) {
    const i = r.error.issues[0];
    return void res.status(400).json({ error: `Row ${Number(i.path[0]) + 1}, ${i.path.slice(1).join(".")}: ${i.message}` });
  }
  const rows = r.data as Record<string, unknown>[];
  if (!rows.length) return void res.json({ inserted: 0 });
  const cols = Object.keys(schema.element.shape);
  const params: unknown[] = [];
  const values = rows.map((row) => `(${cols.map((c) => (params.push(row[c] ?? null), `$${params.length}`)).join(",")})`).join(",");
  // Imported quantities become OPENING rows in the stock ledger
  const ins = await query(`INSERT INTO ${table} (${cols.join(",")}) VALUES ${values} RETURNING id, quantity, purchase_price`, params);
  await query(
    `UPDATE ${table} SET avg_cost = purchase_price WHERE id = ANY($1::int[]) AND avg_cost IS NULL`, [ins.rows.map((r) => r.id)]);
  await query(
    `INSERT INTO stock_movements (item_kind, item_id, movement, qty, before_qty, after_qty, unit_cost, remarks, user_id)
     SELECT $1, x.id, 'OPENING', x.quantity, 0, x.quantity, x.cost, 'Imported from Excel', $3
     FROM unnest($2::int[], $4::int[], $5::numeric[]) AS x(id, quantity, cost) WHERE x.quantity <> 0`,
    [table === "spare_parts" ? "spare" : "product", ins.rows.map((r) => r.id), req.user?.id ?? null, ins.rows.map((r) => r.quantity), ins.rows.map((r) => r.purchase_price)]);
  res.json({ inserted: rows.length });
});

/** Where parts come from (Inventory → Part sources). In-use sources can be switched off but not deleted. */
const partSourceSchema = z.object({
  name, behaviour: z.enum(["stock", "purchase", "free"]).default("purchase"),
  ask_supplier: z.boolean().default(true), active: z.boolean().default(true), sort: z.coerce.number().int().default(10),
});
export const partSourcesRouter = Router();
partSourcesRouter.delete("/:id", async (req, res, next) => {
  const id = Number(req.params.id);
  const used = await query(
    `SELECT (SELECT count(*) FROM jobsheet_parts WHERE source = s.code) + (SELECT count(*) FROM service_invoice_items WHERE source = s.code AND item_type IN ('part','product'))
          + (SELECT count(*) FROM sales_invoice_items WHERE source = s.code AND item_type IN ('part','product')) AS n, s.code
     FROM part_sources s WHERE s.id = $1`, [id]);
  if (used.rows[0]?.code === "own_inventory") return void res.status(409).json({ error: "“Own inventory” is built in. You can rename it but not delete it." });
  if (Number(used.rows[0]?.n) > 0) return void res.status(409).json({ error: `This source is used on ${used.rows[0].n} part(s). Switch it off instead.` });
  next();
});
partSourcesRouter.use(crudRouter({
  table: "part_sources", schema: partSourceSchema, searchCols: ["t.name", "t.code"], orderBy: "t.sort, t.id",
  select: `t.*, (SELECT count(*) FROM jobsheet_parts p WHERE p.source = t.code)
    + (SELECT count(*) FROM service_invoice_items i WHERE i.source = t.code AND i.item_type IN ('part','product'))
    + (SELECT count(*) FROM sales_invoice_items i WHERE i.source = t.code AND i.item_type IN ('part','product')) AS used`,
}));
