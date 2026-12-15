import "dotenv/config";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import { authRouter, guard, need, requireAuth } from "./auth.js";
import { pool } from "./db.js";
import { HttpError } from "./lib.js";
import { dashboardRouter, mailRouter, notificationsRouter, reportsRouter, rolesRouter, settingsRouter, usersRouter } from "./routes/admin.js";
import { leadsRouter } from "./routes/leads.js";
import { publicRouter } from "./routes/public.js";
import {
  brandsRouter, bulkRouter, partSourcesRouter, enquiriesRouter, modelsRouter, problemsRouter, symptomsRouter,
} from "./routes/catalog.js";
import { customersRouter } from "./routes/customers.js";
import { salesInvoicesRouter, serviceInvoicesRouter } from "./routes/invoices.js";
import { dovRouter } from "./routes/dov.js";
import { settlementsRouter, technicianRouter, vendorRepairsRouter } from "./routes/operations.js";
import { jobsheetsRouter } from "./routes/jobsheets.js";
import { reviewsPublicRouter, reviewsRouter } from "./routes/google-reviews.js";
import { startReviewScheduler } from "./google/sync.js";
import { adjustmentsRouter, stockOutsRouter, inventoryCategoriesRouter, inventorySummaryRouter, ledgerRouter, productsRouter, purchasesRouter, sparePartsRouter } from "./routes/inventory.js";
import { branchesRouter, clientsRouter, leadSourcesRouter, partnersRouter } from "./routes/b2b.js";
import { billingServicesRouter, hsnRouter, paymentModesRouter, seriesRouter, unitsRouter, warrantiesRouter } from "./routes/billing.js";

const app = express();
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: (process.env.CORS_ORIGIN ?? "http://localhost:5173").split(",").map((s) => s.trim()) }));
app.use(express.json({ limit: "5mb" }));

app.get("/api/health", async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ ok: true });
});

app.use("/api/auth", authRouter);
app.use("/api/public/google-reviews", reviewsPublicRouter); // Google OAuth callback + Pub/Sub push
app.use("/api/public", publicRouter);

const api = express.Router();
api.use(requireAuth);
// Each area checks the role's permissions: GET needs "view", changes need "manage" (see src/permissions.ts).
api.use("/dashboard", need("dashboard.view"), dashboardRouter);
api.use("/customers", guard({ view: "customers.view", manage: "customers.manage" }), customersRouter);
api.use("/jobsheets", guard({ view: "jobsheets.view", manage: "jobsheets.manage", del: "jobsheets.delete" }), jobsheetsRouter);
const invoices = guard({ view: "invoices.view", manage: "invoices.manage", del: "invoices.delete" });
api.use("/service-invoices", invoices, serviceInvoicesRouter);
api.use("/sales-invoices", invoices, salesInvoicesRouter);
api.use("/quick-invoices", invoices, dovRouter);
api.use("/technician", need("technician.panel"), technicianRouter);
api.use("/vendor-repairs", need("vendor_repairs.manage"), vendorRepairsRouter);
api.use("/partner-settlements", need("settlements.manage"), settlementsRouter);
api.use("/mail", need("invoices.manage"), mailRouter);
const stock = guard({ view: ["inventory.view", "invoices.manage", "quotations.manage", "jobsheets.manage"], manage: "inventory.manage" });
api.use("/spare-parts", stock, sparePartsRouter);
api.use("/products", stock, productsRouter);
api.use("/inventory-categories", guard({ manage: "inventory.manage" }), inventoryCategoriesRouter);
api.use("/purchases", stock, purchasesRouter);
api.use("/stock-adjustments", stock, adjustmentsRouter);
api.use("/stock-outs", need("inventory.view"), stockOutsRouter); // posting checks inventory.manage
api.use("/stock-ledger", need("inventory.view"), ledgerRouter);
api.use("/inventory/summary", need("inventory.view"), inventorySummaryRouter);
api.use("/part-sources", guard({ manage: "inventory.manage" }), partSourcesRouter); // everyone signed in can read the list
api.use("/bulk", need("inventory.manage"), bulkRouter);
// Pick-lists are readable by everyone signed in (job sheet and lead forms use them)
const catalog = guard({ manage: "catalog.manage" });
api.use("/brands", catalog, brandsRouter);
api.use("/models", catalog, modelsRouter);
api.use("/problems", catalog, problemsRouter);
api.use("/symptoms", catalog, symptomsRouter);
api.use("/enquiries", guard({ view: "enquiries.manage", manage: "enquiries.manage" }), enquiriesRouter);
// Billing masters: everyone signed in can read them (invoice forms), admins edit them.
const billing = guard({ manage: "settings.manage" });
api.use("/hsn-codes", billing, hsnRouter);
api.use("/billing-services", billing, billingServicesRouter);
api.use("/payment-modes", billing, paymentModesRouter);
api.use("/warranties", billing, warrantiesRouter);
api.use("/units", billing, unitsRouter);
api.use("/invoice-series", billing, seriesRouter);
// Partners & corporate clients: anyone with job sheet access reads them (pickers), customer managers edit them.
const b2b = guard({ manage: "customers.manage" });
api.use("/partners", b2b, partnersRouter);
api.use("/clients", b2b, clientsRouter);
api.use("/client-branches", b2b, branchesRouter);
api.use("/lead-sources", b2b, leadSourcesRouter);
api.use("/reports", need("reports.view"), reportsRouter);
api.use("/settings", settingsRouter); // GET for everyone; PUT checks settings.manage
api.use("/users", usersRouter);       // users.manage
api.use("/roles", rolesRouter);       // users.manage
api.use("/leads", need("leads.own", "leads.view_all", "quotations.manage"), leadsRouter);
api.use("/notifications", notificationsRouter);
api.use("/google-reviews", need("reviews.view"), reviewsRouter); // changes check reviews.manage per route
app.use("/api", api);

app.use("/api", (_req, res) => res.status(404).json({ error: "Not found" }));

// Optional: serve the built React app from ../web/dist for single-server deploys.
const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));
const webDistAlt = fileURLToPath(new URL("../../../web/dist", import.meta.url)); // when running from dist/src
const dist = [webDist, webDistAlt].find((p) => existsSync(p));
if (dist) {
  app.use(express.static(dist));
  app.get(/^(?!\/api).*/, (_req, res) => res.sendFile("index.html", { root: dist }));
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message });
  const pgErr = err as { code?: string; detail?: string };
  if (pgErr?.code === "23505") return void res.status(409).json({ error: "Already exists: " + (pgErr.detail ?? "duplicate value") });
  if (pgErr?.code === "23503") return void res.status(409).json({ error: "This record is in use and can't be deleted" });
  if ((err as { type?: string })?.type === "entity.parse.failed") return void res.status(400).json({ error: "Invalid JSON" });
  console.error(err);
  res.status(500).json({ error: "Something went wrong on the server" });
});

const port = Number(process.env.PORT) || 4000;
app.listen(port, () => {
  console.log(`API ready on http://localhost:${port}`);
  startReviewScheduler();
});
