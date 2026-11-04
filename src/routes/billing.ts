import { z } from "zod";
import { crudRouter } from "../crud.js";
import { money, str } from "../lib.js";

const name = z.string().trim().min(1, "required").max(200);
const rate = z.coerce.number().min(0).max(100);

/** Settings → Billing: masters used when creating invoices. */
export const hsnRouter = crudRouter({
  table: "hsn_codes",
  schema: z.object({ code: z.string().trim().min(1, "required").max(20), description: str, type: z.enum(["HSN", "SAC"]).default("HSN"), gst_rate: rate.default(18), active: z.boolean().default(true) }),
  searchCols: ["t.code", "t.description"],
  orderBy: "t.type, t.code",
});

export const billingServicesRouter = crudRouter({
  table: "billing_services",
  schema: z.object({ name, code: str, hsn: str, gst_rate: rate.default(18), rate: money, unit: z.string().trim().max(20).default("Nos"), warranty: str, active: z.boolean().default(true) }),
  searchCols: ["t.name", "t.code", "t.hsn"],
  orderBy: "t.name",
});

export const paymentModesRouter = crudRouter({
  table: "payment_modes",
  schema: z.object({ name: name.transform((s) => s.toUpperCase()), active: z.boolean().default(true), sort: z.coerce.number().int().default(0) }),
  searchCols: ["t.name"],
  orderBy: "t.sort, t.name",
});

export const warrantiesRouter = crudRouter({
  table: "warranties",
  schema: z.object({ name, days: z.coerce.number().int().min(0).max(3650).default(0), sort: z.coerce.number().int().default(0) }),
  searchCols: ["t.name"],
  orderBy: "t.sort, t.days",
});

export const unitsRouter = crudRouter({
  table: "units",
  schema: z.object({ name: z.string().trim().min(1).max(20) }),
  searchCols: ["t.name"],
  orderBy: "t.id",
});

export const seriesRouter = crudRouter({
  table: "invoice_series",
  schema: z.object({
    kind: z.enum(["service", "sales"]), name, prefix: z.string().trim().min(1, "required").max(40),
    next_number: z.coerce.number().int().min(1).default(1), digits: z.coerce.number().int().min(1).max(12).default(7),
    active: z.boolean().default(true), is_default: z.boolean().default(false),
  }),
  searchCols: ["t.name", "t.prefix"],
  filters: { kind: "text" },
  orderBy: "t.kind, t.is_default DESC, t.id",
  select: `t.*, (SELECT count(*) FROM service_invoices i WHERE i.series_id = t.id) + (SELECT count(*) FROM sales_invoices i WHERE i.series_id = t.id) AS used`,
});
