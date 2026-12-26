/**
 * One-time import of the old MySQL (phpMyAdmin) dump into the new Postgres schema.
 *
 *   npm run db:import -- path/to/u548760632_latestservice.sql [--reset]
 *
 * --reset deletes ALL business data first (job sheets, invoices, customers, users, partners, clients, stock, DOA,
 *         Google reviews…) and keeps the setup (company settings, roles, payment modes, units, warranties, numbering).
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { pool } from "../src/db.js";
import { parseMysqlDump, type Row } from "./mysql-dump-parser.js";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const reset = args.includes("--reset");
if (!file) {
  console.error("Usage: npm run db:import -- <dump.sql> [--reset]");
  process.exit(1);
}

// ───────── value cleaners ─────────
const s = (v: unknown) => (v === null || v === undefined ? "" : String(v).replace(/[​ ]/g, " ").trim());
const n = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const IST = "+05:30"; // the PHP app stored local (Asia/Kolkata) times
const ts = (v: unknown) => {
  const t = s(v);
  return !t || t.startsWith("0000") ? null : `${t.length === 10 ? t + " 00:00:00" : t}${IST}`;
};
const d = (v: unknown) => {
  const t = s(v).slice(0, 10);
  return !t || t.startsWith("0000") ? null : t;
};
const list = (v: unknown) => s(v).split(",").map((x) => x.trim()).filter(Boolean);
const warranty = (v: unknown) => s(v).replace(/Warrenty/gi, "Warranty").replace(/Manfacturer/gi, "Manufacturer");
/** The old terms still used the previous shop name; the website domain is left as it is. */
const rebrand = (t: string) => t.replace(/silicon\s+mobiles/gi, "SILICON SOLUTIONS").replace(/\bSM shall\b/g, "SS shall");
const DEFAULT_SLIP_TERMS =
  "I have handed over the above device for service and agree to the terms & conditions printed on the job sheet. " +
  "Please bring this slip when collecting the device.";
const paid = (v: unknown) => (s(v) === "2" ? "pending" : "paid");
const statusIn = (v: unknown, lo: number, hi: number, dflt: number) => {
  const x = Math.trunc(n(v));
  return x >= lo && x <= hi ? x : dflt;
};

async function insertMany(c: pg.PoolClient, table: string, cols: string[], rows: unknown[][]) {
  const chunk = 500;
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const params: unknown[] = [];
    const values = part
      .map((r) => `(${r.map((v) => (params.push(v), `$${params.length}`)).join(",")})`)
      .join(",");
    await c.query(`INSERT INTO ${table} (${cols.join(",")}) VALUES ${values}`, params);
  }
  return rows.length;
}

const TABLES = [
  "notifications", "lead_events", "quotations", "lead_photos", "leads",
  "service_invoice_items", "service_invoices", "sales_invoice_items", "sales_invoices", "quick_invoices",
  "jobsheet_updates", "jobsheets", "symptoms", "problems", "device_models", "brands",
  "spare_parts", "products", "enquiries", "customers", "users",
];

/** Data created in the new admin that has no legacy source: emptied by --reset, not re-imported. */
const WIPE_ONLY = [
  "partner_settlement_items", "partner_settlements", "vendor_repair_payments", "vendor_repairs",
  "purchase_items", "purchases", "stock_out_items", "stock_outs", "stock_adjustment_items", "stock_adjustments", "stock_movements",
  "jobsheet_parts", "jobsheet_notes", "dov_import_batches", "client_branches", "clients", "partners",
  "review_removal_events", "google_review_history", "google_reviews", "google_sync_logs", "google_locations", "google_accounts",
  "google_pubsub_messages", "google_mock_reviews",
];
/** One-time data upgrades in schema.sql that must run again on freshly imported rows (brand / model device types). */
const REDO_UPGRADES = ["model_device_types", "brand_device_types_v2", "model_types_from_names"];

if (!existsSync(file)) {
  console.error(`✖ File not found: ${file}\n  Give the path to the .sql file you exported from phpMyAdmin.`);
  process.exit(1);
}

// The Postgres tables must exist first.
const ready = await pool.query("SELECT to_regclass('public.jobsheets') AS t");
if (!ready.rows[0].t) {
  console.error("✖ The database tables don't exist yet. Run this first:\n\n    npm run db:schema\n");
  await pool.end();
  process.exit(1);
}

console.log(`Reading ${file} …`);
const dump = parseMysqlDump(file);
const T = (name: string): Row[] => dump.get(name) ?? [];
if (!dump.has("repairs") && !dump.has("customers")) {
  console.error(
    "✖ This doesn't look like the old MySQL export (no `repairs` or `customers` data found).\n" +
    "  In phpMyAdmin: select the old database → Export → Format: SQL → Go, then pass that .sql file.\n" +
    "  (db/schema.sql is the new Postgres schema — use it with `npm run db:schema`, not here.)"
  );
  await pool.end();
  process.exit(1);
}

const client = await pool.connect();
const report: Record<string, number | string> = {};
const warnings: string[] = [];

try {
  await client.query("BEGIN");

  const { rows: existing } = await client.query("SELECT count(*)::int AS c FROM jobsheets");
  if (existing[0].c > 0 && !reset) throw new Error("Target database already has data. Re-run with --reset to replace it.");
  if (reset) {
    // Only tables that exist in this database (an older schema may not have every module yet).
    const { rows: present } = await client.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)", [[...TABLES, ...WIPE_ONLY]]);
    const names = new Set(present.map((r) => r.tablename as string));
    const wipe = [...TABLES, ...WIPE_ONLY].filter((t) => names.has(t));
    await client.query(`TRUNCATE ${wipe.join(",")} RESTART IDENTITY CASCADE`);
    report["tables emptied"] = wipe.length;
  }

  // ── users (legacy MD5 hashes; upgraded to bcrypt on first login)
  const superAdmin = (await client.query("SELECT id FROM roles WHERE key = 'super_admin'")).rows[0]?.id ?? null;
  report.users = await insertMany(client, "users", ["id", "name", "email", "password_hash", "role_id", "is_active", "created_at"],
    T("admin_user").map((u) => [u.id, s(u.name) || s(u.admin_name), s(u.email).toLowerCase(), `md5:${s(u.password)}`, superAdmin, n(u.status) === 1, ts(u.date) ?? new Date()]));

  // ── customers (keep legacy ids)
  const customers = T("customers");
  report.customers = await insertMany(client, "customers", ["id", "title", "name", "phone", "alt_phone", "email", "address", "state", "created_at"],
    customers.map((c) => [c.id, s(c.title), s(c.customer_name) || "(no name)", s(c.customer_phone), s(c.cust_alter_phone), s(c.customer_email), s(c.customer_address), s(c.state), ts(c.date) ?? new Date()]));
  const customerByPhone = new Map<string, number>();
  for (const c of [...customers].sort((a, b) => n(a.id) - n(b.id))) {
    const p = s(c.customer_phone);
    if (p && !customerByPhone.has(p)) customerByPhone.set(p, n(c.id));
  }
  const cust = (phone: unknown) => customerByPhone.get(s(phone)) ?? null;

  // ── brands & models
  const brands = T("brands");
  const seenBrand = new Map<string, number>();
  const brandRows: unknown[][] = [];
  for (const b of brands) {
    const name = s(b.brand_name);
    if (!name || seenBrand.has(name.toLowerCase())) continue;
    seenBrand.set(name.toLowerCase(), n(b.id));
    brandRows.push([b.id, name, s(b.brand_manfacturer)]);
  }
  report.brands = await insertMany(client, "brands", ["id", "name", "manufacturer"], brandRows);
  report.device_models = await insertMany(client, "device_models", ["id", "brand_id", "name"],
    T("models").map((m) => [m.id, seenBrand.get(s(m.brand_name).toLowerCase()) ?? null, s(m.model_name)]));

  // ── problems & symptoms
  const problemId = new Map<string, number>();
  const probRows: unknown[][] = [];
  for (const p of T("problems")) {
    const name = s(p.main_issue);
    if (!name || problemId.has(name)) continue;
    problemId.set(name, n(p.id));
    probRows.push([p.id, name]);
  }
  report.problems = await insertMany(client, "problems", ["id", "name"], probRows);
  const symRows = T("sub_problems").filter((x) => problemId.has(s(x.main_issue)))
    .map((x) => [x.id, problemId.get(s(x.main_issue)), s(x.issue_code), s(x.sub_issue)]);
  report.symptoms = await insertMany(client, "symptoms", ["id", "problem_id", "code", "name"], symRows);

  // ── jobsheets (duplicate jobsheet numbers: newest keeps the number, older get a "-D<id>" suffix)
  const repairs = [...T("repairs")].sort((a, b) => n(b.id) - n(a.id));
  const patterns = new Map(T("pattern_lock").map((p) => [s(p.jobsheet_id), s(p.screenpindigits)]));
  const jobsheetByNo = new Map<string, number>();
  const jsRows: unknown[][] = [];
  for (const r of repairs) {
    let no = s(r.jobsheet_id);
    if (jobsheetByNo.has(no)) {
      warnings.push(`Duplicate jobsheet ${no} (legacy id ${r.id}) renamed to ${no}-D${r.id}`);
      no = `${no}-D${r.id}`;
    }
    jobsheetByNo.set(no, n(r.id));
    const pin = s(r.screenpin);
    const pattern = patterns.get(s(r.jobsheet_id));
    const lockType = pattern ? "pattern" : pin && !/^(n\/?a)$/i.test(pin) ? "pin" : "none";
    const lockValue = pattern ?? (lockType === "pin" ? pin : "");
    const loaner = s(r.loaneranswer).toLowerCase() === "yes";
    jsRows.push([
      r.id, no, cust(r.customer_phone), s(r.title), s(r.customer_name), s(r.customer_phone), s(r.alterphone), s(r.customer_email),
      s(r.customer_address), s(r.state), s(r.servicetype) === "WalkIn" ? "Walk-In" : s(r.servicetype), s(r.devicetype),
      s(r.devicebrand), s(r.devicemodel), s(r.imei), warranty(r.warrentytype), s(r.deviceconfig), s(r.devicecolor),
      s(r.estcost), n(r.advancepaid), d(r.expdelivery), list(r.majorproblem), list(r.majorsymptom), lockType, lockValue,
      list(r.received), loaner, loaner ? s(r.loaner_brand) : "", loaner ? s(r.loaner_imei) : "", s(r.remarks),
      s(r.technician_remarks), statusIn(r.repair_status, 1, 9, 1), statusIn(r.device_status, 1, 2, 1), n(r.invoice_status) === 1,
      s(r.rejection_reason), s(r.review_status), s(r.referrence) === "Others" && s(r.ref_other) ? s(r.ref_other) : s(r.referrence),
      ts(r.delivered_on), ts(r.created) ?? new Date(), ts(r.created) ?? new Date(),
    ]);
  }
  report.jobsheets = await insertMany(client, "jobsheets", [
    "id", "jobsheet_no", "customer_id", "title", "customer_name", "phone", "alt_phone", "email", "address", "state", "service_type",
    "device_type", "brand", "model", "imei", "warranty_type", "device_config", "device_color", "estimated_cost", "advance_paid",
    "expected_delivery", "problems", "symptoms", "lock_type", "lock_value", "accessories", "loaner_given", "loaner_brand",
    "loaner_imei", "remarks", "technician_remarks", "repair_status", "device_status", "invoiced", "rejection_reason",
    "review_status", "reference", "delivered_at", "created_at", "updated_at"], jsRows);
  const jsId = (no: unknown) => jobsheetByNo.get(s(no)) ?? null;

  // ── jobsheet status history
  const sessions = T("jobsheet_sessions").filter((x) => jsId(x.jobsheet_id));
  report.jobsheet_updates = await insertMany(client, "jobsheet_updates",
    ["id", "jobsheet_id", "repair_status", "device_status", "remarks", "technician_remarks", "created_at"],
    sessions.map((x) => [x.id, jsId(x.jobsheet_id), statusIn(x.repair_status, 1, 9, 1), statusIn(x.device_status, 1, 2, 1), s(x.remarks), s(x.technician_remarks), ts(x.session_date) ?? new Date()]));

  // ── inventory
  report.spare_parts = await insertMany(client, "spare_parts",
    ["id", "part_code", "name", "vendor", "batch_id", "brand", "model", "colour", "purchase_price", "sale_price", "warranty", "quantity", "purchase_date", "updated_at"],
    T("spare_inventory").map((x) => [x.id, s(x.part_code), s(x.Spare_type), s(x.vendor_name), s(x.spare_batch_id), s(x.Spare_brand), s(x.Spare_model), s(x.Spare_colour), n(x.Spare_purchase_price), n(x.spare_sale_price), s(x.warrenty_type) === "0" ? "" : s(x.warrenty_type), Math.trunc(n(x.spare_quantity)), d(x.spare_purchasedate), ts(x.spare_inv_updated) ?? new Date()]));
  report.products = await insertMany(client, "products",
    ["id", "name", "batch_id", "brand", "model", "colour", "purchase_price", "sale_price", "quantity", "purchase_date", "updated_at"],
    T("sale_inventory").map((x) => [x.id, s(x.product_name), s(x.batch_id), s(x.brand), s(x.model), s(x.colour), n(x.purchase_price), n(x.sale_price), Math.trunc(n(x.quantity)), d(x.purchase_date), ts(x.last_updated) ?? new Date()]));

  // ── service invoices
  const seenSvcNo = new Set<string>();
  const svc = [...T("service_invoice")].sort((a, b) => n(a.sid) - n(b.sid));
  const svcRows = svc.map((x) => {
    let no = s(x.ser_invoice_number);
    if (seenSvcNo.has(no)) { warnings.push(`Duplicate service invoice ${no} (legacy sid ${x.sid}) renamed to ${no}-D${x.sid}`); no = `${no}-D${x.sid}`; }
    seenSvcNo.add(no);
    return [x.sid, no, jsId(x.jobsheet_id), cust(x.phone_no), s(x.cc_title), s(x.ccname), s(x.phone_no), s(x.email), s(x.ccadress), s(x.ccastate),
      s(x.imei), s(x.brand), s(x.model), s(x.swap_imei_status).toLowerCase() === "yes", s(x.swap_imei), s(x.ser_serial_no), warranty(x.ser_warrenty),
      0 /* legacy service_charge was already included in item prices; storing it would double-count */, n(x.ser_discount), n(x.sub_total), n(x.sercsgt), n(x.sersgst), n(x.ser_igst), n(x.sertgst), n(x.total),
      s(x.ser_paymentmethod), paid(x.ser_payment_status), s(x.serinv_mail_option) === "yes", ts(x.created_date) ?? new Date(),
      d(x.created_date) ?? new Date()];
  });
  report.service_invoices = await insertMany(client, "service_invoices", [
    "id", "invoice_no", "jobsheet_id", "customer_id", "title", "customer_name", "phone", "email", "address", "state", "imei", "brand", "model",
    "swap_given", "swap_imei", "serial_no", "warranty", "service_charge", "discount", "subtotal", "cgst", "sgst", "igst", "total_gst", "total",
    "payment_method", "payment_status", "email_sent", "created_at", "invoice_date"], svcRows);
  const svcIds = new Set(svc.map((x) => n(x.sid)));
  const svcItems = T("service_invoice_products").filter((x) => svcIds.has(n(x.sid)));
  report.service_invoice_items = await insertMany(client, "service_invoice_items",
    ["id", "invoice_id", "name", "price", "qty", "cgst", "sgst", "total"],
    svcItems.map((x) => [x.id, x.sid, s(x.produ_name), n(x.produ_price), Math.trunc(n(x.produ_qty)) || 1, n(x.produ_icgst), n(x.produ_isgst), n(x.produ_total)]));
  const orphanSvc = T("service_invoice_products").length - svcItems.length;
  if (orphanSvc) warnings.push(`${orphanSvc} service invoice line(s) skipped: their invoice no longer exists`);

  // ── sales invoices
  const seenSaleNo = new Set<string>();
  const sales = [...T("invoice")].sort((a, b) => n(a.SID) - n(b.SID));
  report.sales_invoices = await insertMany(client, "sales_invoices", [
    "id", "invoice_no", "invoice_date", "customer_id", "title", "customer_name", "phone", "email", "address", "state", "serial_no", "warranty",
    "discount", "subtotal", "cgst", "sgst", "igst", "total_gst", "total", "payment_method", "payment_status", "email_sent", "created_at"],
    sales.map((x) => {
      let no = s(x.INVOICE_NO);
      if (seenSaleNo.has(no)) { warnings.push(`Duplicate sales invoice ${no} (legacy SID ${x.SID}) renamed to ${no}-D${x.SID}`); no = `${no}-D${x.SID}`; }
      seenSaleNo.add(no);
      return [x.SID, no, d(x.INVOICE_DATE) ?? "2000-01-01", cust(x.PHONE_NO), s(x.TITLE), s(x.CNAME), s(x.PHONE_NO), s(x.EMAIL), s(x.CADDRESS), s(x.STATE),
        s(x.SERIAL_NO), warranty(x.WARRENTY), n(x.DISCOUNT), n(x.SUB_TOTAL), n(x.CGST), n(x.SGST), n(x.IGST), n(x.TOTAL_GST), n(x.GRAND_TOTAL),
        s(x.PAYMENT_METHOD), paid(x.PAYMENT_STATUS), s(x.MAIL_OPTION) === "yes", ts(x.INVOICE_DATE) ?? new Date()];
    }));
  const saleIds = new Set(sales.map((x) => n(x.SID)));
  const saleItems = T("invoice_products").filter((x) => saleIds.has(n(x.SID)));
  report.sales_invoice_items = await insertMany(client, "sales_invoice_items",
    ["id", "invoice_id", "name", "price", "qty", "cgst", "sgst", "total"],
    saleItems.map((x) => [x.ID, x.SID, s(x.PNAME), n(x.PRICE), Math.trunc(n(x.QTY)) || 1, n(x.ICGST), n(x.ISGST), n(x.TOTAL)]));
  const orphanSale = T("invoice_products").length - saleItems.length;
  if (orphanSale) warnings.push(`${orphanSale} sales invoice line(s) skipped: their invoice no longer exists`);

  // ── quick invoices
  report.quick_invoices = await insertMany(client, "quick_invoices",
    ["id", "invoice_no", "invoice_date", "name", "phone", "address", "product", "imei", "rate", "cgst", "sgst", "amount_words", "created_at"],
    T("doinvoices").map((x) => [x.id, s(x.invoiceno), d(x.date), s(x.name), s(x.mobilenumber), s(x.address), s(x.product), s(x.imei), n(x.rate), n(x.cgst), n(x.sgst), s(x.amountwords), ts(x.date) ?? new Date()]));

  // ── enquiries
  const enqStatus: Record<string, string> = { "1": "pending", "2": "served", "3": "not_served" };
  report.enquiries = await insertMany(client, "enquiries", ["id", "name", "phone", "email", "enquiry", "approx_cost", "status", "created_at"],
    T("cust_enquiry").map((x) => [x.id, s(x.name) || "(no name)", s(x.phone), /^n\/?a$/i.test(s(x.email)) ? "" : s(x.email), s(x.enquery), n(x.approx_cost), enqStatus[s(x.status)] ?? "pending", ts(x.created) ?? new Date()]));

  // ── terms
  const terms = T("terms_conditions")[0];
  if (terms) {
    await client.query(`INSERT INTO settings (key, value) VALUES ('terms', $1)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({
        jobsheet: rebrand(s(terms.jobsheet_terms)), service: rebrand(s(terms.service_terms)), sale: rebrand(s(terms.sale_terms)),
        slip: DEFAULT_SLIP_TERMS,
      })]);
  }

  // ── move sequences past the imported ids
  for (const t of TABLES) {
    await client.query(`SELECT setval(pg_get_serial_sequence('${t}','id'), COALESCE((SELECT max(id) FROM ${t}), 0) + 1, false)`);
  }

  // ── re-run the device-type sorting of brands and models on the imported rows (same transaction)
  await client.query("DELETE FROM schema_upgrades WHERE name = ANY($1)", [REDO_UPGRADES]);
  await client.query(readFileSync(fileURLToPath(new URL("../db/schema.sql", import.meta.url)), "utf8"));
  const { rows: typed } = await client.query("SELECT count(*) FILTER (WHERE cardinality(device_types) > 0)::int AS b FROM brands");
  report["brands with device types"] = typed[0].b;

  await client.query("COMMIT");
  console.log("\n✔ Import finished\n");
  console.table(report);
  if (warnings.length) {
    console.log(`\n${warnings.length} note(s):`);
    for (const w of warnings) console.log("  • " + w);
  }
  console.log("\nSkipped on purpose: backup_customers and service_invoice_copy (old backup tables).");
} catch (e) {
  await client.query("ROLLBACK");
  console.error("✖ Import failed — nothing was written.\n", e);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
