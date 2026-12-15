import { Router } from "express";
import { z } from "zod";
import { pool, query, tx } from "../db.js";
import { HttpError, getSetting, parse, str } from "../lib.js";
import { leadEvent, notifyPermission, notifyUsers } from "../notify.js";

/**
 * No login: the customer opens the quotation link the sales person sent on WhatsApp.
 * The long random token in the URL is the only key.
 */
export const publicRouter = Router();

const inr = (n: number) => "₹" + Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });

async function findQuote(token: string) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) throw new HttpError(404, "This quotation link isn't valid");
  const { rows } = await query(
    `SELECT q.*, l.lead_no, l.status AS lead_status, l.title, l.customer_name, l.brand, l.model, l.device_type, l.problems,
            l.description, l.sales_user_id, u.name AS sales_name, u.phone AS sales_phone
     FROM quotations q JOIN leads l ON l.id = q.lead_id LEFT JOIN users u ON u.id = l.sales_user_id
     WHERE q.public_token = $1`,
    [token]
  );
  if (!rows[0]) throw new HttpError(404, "This quotation link isn't valid");
  return rows[0];
}

const expired = (q: { valid_until: string | null }) => !!q.valid_until && q.valid_until < new Date().toISOString().slice(0, 10);

publicRouter.get("/quote/:token", async (req, res) => {
  const q = await findQuote(req.params.token);
  if (!q.viewed_at) {
    await query("UPDATE quotations SET viewed_at = now() WHERE id = $1", [q.id]);
    await leadEvent(pool, q.lead_id, "viewed", `Customer opened quotation v${q.version}`, { name: "Customer" });
    await notifyUsers([q.sales_user_id], { title: `${q.lead_no}: customer opened the quotation`, body: q.customer_name, link: `/leads/${q.lead_id}` });
  }
  const [company, terms] = await Promise.all([getSetting("company"), getSetting("terms")]);
  res.json({
    company: { name: company.name, address: company.address, phone: company.phone, whatsapp: company.whatsapp, website: company.website, gstin: company.gstin },
    terms: terms.service ?? "",
    quote: {
      lead_no: q.lead_no, version: q.version, title: q.title, customer_name: q.customer_name, brand: q.brand, model: q.model,
      device_type: q.device_type, problems: q.problems, description: q.description, items: q.items, service_charge: q.service_charge,
      discount: q.discount, subtotal: q.subtotal, cgst: q.cgst, sgst: q.sgst, igst: q.igst, total_gst: q.total_gst, total: q.total,
      valid_until: q.valid_until, ready_in_days: q.ready_in_days, warranty: q.warranty, note: q.note, created_at: q.created_at,
      status: q.status, customer_note: q.customer_note, customer_decided_at: q.customer_decided_at,
      sales_name: q.sales_name, sales_phone: q.sales_phone,
      expired: expired(q),
      // A decision is possible only on the latest quotation, while the lead is waiting on the customer.
      can_decide: q.status === "active" && ["quoted", "shared"].includes(q.lead_status) && !expired(q),
    },
  });
});

publicRouter.post("/quote/:token/decision", async (req, res) => {
  const { action, note } = parse(z.object({ action: z.enum(["approve", "reject", "revision"]), note: str }), req.body);
  if (action !== "approve" && !note) throw new HttpError(400, action === "revision" ? "Tell us what you'd like changed" : "Tell us why, so we can help");
  await tx(async (c) => {
    const q = await findQuote(req.params.token);
    const lead = (await c.query("SELECT status FROM leads WHERE id = $1 FOR UPDATE", [q.lead_id])).rows[0];
    if (q.status !== "active" || !["quoted", "shared"].includes(lead.status)) throw new HttpError(409, "This quotation has already been answered");
    if (expired(q)) throw new HttpError(409, "This quotation has expired. Please contact us for a new one.");
    const quoteStatus = action === "approve" ? "customer_approved" : action === "reject" ? "customer_rejected" : "revision";
    const leadStatus = action === "approve" ? "customer_approved" : action === "reject" ? "customer_rejected" : "revision";
    await c.query("UPDATE quotations SET status = $2, customer_note = $3, customer_decided_at = now() WHERE id = $1", [q.id, quoteStatus, note]);
    await c.query("UPDATE leads SET status = $2, updated_at = now() WHERE id = $1", [q.lead_id, leadStatus]);
    const text = action === "approve" ? `Customer approved quotation v${q.version} (${inr(q.total)})`
      : action === "reject" ? `Customer declined quotation v${q.version}` : `Customer asked for changes to v${q.version}`;
    await leadEvent(c, q.lead_id, `customer_${action}`, note ? `${text}: ${note}` : text, { name: "Customer" });
    const link = `/leads/${q.lead_id}`;
    await notifyUsers([q.sales_user_id], {
      title: `${q.lead_no}: ${action === "approve" ? "customer approved" : action === "reject" ? "customer declined" : "customer wants changes"}`,
      body: action === "approve" ? `${q.customer_name} approved ${inr(q.total)}. Approve the deal to send it to the service center.` : note,
      link,
    }, c);
    if (action === "revision") {
      await notifyPermission("quotations.manage", { title: `Revision asked · ${q.lead_no}`, body: `Customer: ${note}`, link }, { db: c });
    }
  });
  res.json({ ok: true });
});

// ───────── Repair tracking for the customer (QR code on the job sheet) ─────────
// ───────── "Track your repair" on the website: job sheet number + mobile number → tracking link ─────────
// Both must match, so nobody can look up someone else's repair. Limited per IP to stop guessing.
const lookupHits = new Map<string, number[]>();
publicRouter.post("/track-lookup", async (req, res) => {
  const ip = req.ip ?? "unknown"; // "trust proxy" is on, so this is the real client address behind Render's proxy
  const now = Date.now();
  const recent = (lookupHits.get(ip) ?? []).filter((t) => now - t < 10 * 60_000);
  if (recent.length >= 15) throw new HttpError(429, "Too many attempts. Please wait 10 minutes or call us.");
  recent.push(now);
  lookupHits.set(ip, recent);
  if (lookupHits.size > 5000) for (const [k, v] of lookupHits) if (!v.some((t) => now - t < 10 * 60_000)) lookupHits.delete(k);

  const body = parse(z.object({ jobsheet_no: z.string().trim().min(1, "Enter your job sheet number").max(40), phone: z.string().trim().max(20) }), req.body);
  const phone = body.phone.replace(/\D/g, "").slice(-10);
  if (!/^\d{10}$/.test(phone)) throw new HttpError(400, "Enter the 10-digit mobile number given at the shop");
  const no = body.jobsheet_no.toUpperCase().replace(/\s+/g, "");
  const digits = no.replace(/\D/g, "").replace(/^0+/, "");
  // Accept the full number (SS/SER/0007881) or just its digits (7881).
  const { rows } = await query(
    `SELECT track_token FROM jobsheets
     WHERE (upper(replace(jobsheet_no, ' ', '')) = $1 OR ($2 <> '' AND jobsheet_no ~ ('(^|[^0-9])0*' || $2 || '$')))
       AND (right(regexp_replace(phone, '\\D', '', 'g'), 10) = $3 OR right(regexp_replace(COALESCE(alt_phone, ''), '\\D', '', 'g'), 10) = $3)
     ORDER BY created_at DESC LIMIT 1`,
    [no, digits, phone]
  );
  if (!rows[0]) throw new HttpError(404, "We couldn't find a repair with that job sheet number and mobile number. Check both, or call us.");
  res.json({ token: rows[0].track_token });
});

publicRouter.get("/track/:token", async (req, res) => {
  const token = req.params.token;
  if (!/^[a-f0-9]{24,64}$/.test(token)) throw new HttpError(404, "This tracking link isn't valid");
  const { rows } = await query(
    `SELECT j.id, j.jobsheet_no, j.title, j.customer_name, j.phone, j.brand, j.model, j.device_type, j.problems,
            j.repair_status, j.device_status, j.ready_for_handover, j.expected_delivery, j.delivered_at, j.estimated_cost, j.advance_paid,
            j.rejection_reason, j.created_at, j.updated_at,
            si.invoice_no, si.total AS invoice_total, si.payment_status
     FROM jobsheets j LEFT JOIN service_invoices si ON si.jobsheet_id = j.id
     WHERE j.track_token = $1 LIMIT 1`,
    [token]
  );
  const j = rows[0];
  if (!j) throw new HttpError(404, "This tracking link isn't valid");
  // Only what the customer should see: no technician notes, no internal ids.
  const updates = await query(
    `SELECT repair_status, device_status, ready_for_handover, remarks, created_at FROM jobsheet_updates WHERE jobsheet_id = $1 AND NOT internal ORDER BY created_at DESC, id DESC`,
    [j.id]
  );
  const company = await getSetting("company");
  const { id: _id, phone, ...job } = j;
  res.json({
    company: { name: company.name, address: company.address, phone: company.phone, whatsapp: company.whatsapp, website: company.website },
    job: { ...job, phone_masked: String(phone ?? "").replace(/^(.*)(\d{3})$/, (_m: string, a: string, b: string) => a.replace(/\d/g, "•") + b) },
    updates: updates.rows,
  });
});
