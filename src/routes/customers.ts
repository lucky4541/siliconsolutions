import { z } from "zod";
import { crudRouter } from "../crud.js";
import { query } from "../db.js";
import { HttpError, idParam, str } from "../lib.js";

const schema = z.object({
  title: str,
  name: z.string().trim().min(1, "required").max(200),
  phone: z.string().trim().min(5, "required").max(30),
  alt_phone: str, email: str, address: str, state: str,
});

export const customersRouter = crudRouter({
  table: "customers",
  schema,
  searchCols: ["t.name", "t.phone", "t.alt_phone", "t.email"],
  orderBy: "t.id DESC",
  select: `t.*, (SELECT count(*) FROM jobsheets j WHERE j.customer_id = t.id) AS jobsheet_count`,
});

// Look up by phone (used by the job sheet / invoice forms to auto-fill)
customersRouter.get("/lookup/:phone", async (req, res) => {
  const { rows } = await query("SELECT * FROM customers WHERE phone = $1 ORDER BY id LIMIT 1", [req.params.phone.trim()]);
  res.json(rows[0] ?? null);
});

// Full profile with history
customersRouter.get("/:id/profile", async (req, res) => {
    const id = idParam(req);
    const c = await query("SELECT * FROM customers WHERE id = $1", [id]);
    if (!c.rows[0]) throw new HttpError(404, "Customer not found");
    const phone = c.rows[0].phone;
    const [jobs, svc, sales, stats] = await Promise.all([
      query(`SELECT id, jobsheet_no, brand, model, repair_status, device_status, invoiced, created_at
             FROM jobsheets WHERE customer_id = $1 OR phone = $2 ORDER BY created_at DESC LIMIT 100`, [id, phone]),
      query(`SELECT id, invoice_no, total, payment_status, created_at FROM service_invoices
             WHERE customer_id = $1 OR phone = $2 ORDER BY created_at DESC LIMIT 100`, [id, phone]),
      query(`SELECT id, invoice_no, total, payment_status, invoice_date FROM sales_invoices
             WHERE customer_id = $1 OR phone = $2 ORDER BY invoice_date DESC LIMIT 100`, [id, phone]),
      query(`SELECT
               (SELECT COALESCE(sum(total),0) FROM service_invoices WHERE customer_id = $1 OR phone = $2) +
               (SELECT COALESCE(sum(total),0) FROM sales_invoices WHERE customer_id = $1 OR phone = $2) AS lifetime_value`, [id, phone]),
    ]);
    res.json({ customer: c.rows[0], jobsheets: jobs.rows, serviceInvoices: svc.rows, salesInvoices: sales.rows, lifetimeValue: stats.rows[0].lifetime_value });
});
