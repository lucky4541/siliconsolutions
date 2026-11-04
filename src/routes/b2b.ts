import { z } from "zod";
import { crudRouter } from "../crud.js";
import { str } from "../lib.js";

const name = z.string().trim().min(1, "required").max(200);

/** Dealers, freelancers and account managers who bring devices in. */
export const partnersRouter = crudRouter({
  table: "partners",
  schema: z.object({
    partner_type: z.enum(["Dealer", "Freelancer", "Account Manager"]).default("Dealer"),
    company_name: name, contact_person: str, mobile: str, whatsapp: str, email: str, address: str, state: str,
    gstin: str, pan: str, remarks: str, active: z.boolean().default(true),
    commission_type: z.enum(["none", "percent", "fixed"]).default("none"),
    commission_value: z.coerce.number().min(0).max(1_000_000).default(0),
  }),
  searchCols: ["t.company_name", "t.partner_code", "t.contact_person", "t.mobile", "t.gstin"],
  filters: { partner_type: "text" },
  orderBy: "t.company_name",
  select: "t.*, (SELECT count(*) FROM jobsheets j WHERE j.partner_id = t.id) AS job_count",
});

/** Corporate clients; each has branches. */
export const clientsRouter = crudRouter({
  table: "clients",
  schema: z.object({
    client_name: name, client_type: z.enum(["Corporate", "Individual"]).default("Corporate"),
    contact_person: str, contact_no: str, email: str, address: str, state: str, gstin: str, active: z.boolean().default(true),
  }),
  searchCols: ["t.client_name", "t.contact_person", "t.contact_no", "t.gstin"],
  orderBy: "t.client_name",
  select: `t.*, (SELECT count(*) FROM client_branches b WHERE b.client_id = t.id) AS branch_count,
           (SELECT count(*) FROM jobsheets j WHERE j.client_id = t.id) AS job_count`,
});

export const branchesRouter = crudRouter({
  table: "client_branches",
  schema: z.object({
    client_id: z.coerce.number().int().positive(), branch_name: name, contact_person: str, contact_no: str, address: str, state: str,
    gst_type: z.enum(["client", "branch"]).default("client"), gstin: str, active: z.boolean().default(true),
  }),
  searchCols: ["t.branch_name", "t.contact_person", "t.contact_no"],
  filters: { client_id: "int" },
  orderBy: "t.branch_name",
  select: "t.*, c.client_name, c.gstin AS client_gstin",
  joins: "LEFT JOIN clients c ON c.id = t.client_id",
});

export const leadSourcesRouter = crudRouter({
  table: "lead_sources",
  schema: z.object({ name, sort: z.coerce.number().int().default(0) }),
  searchCols: ["t.name"],
  orderBy: "t.sort, t.name",
});
