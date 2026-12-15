/**
 * Google Cloud Pub/Sub push endpoint for Business Profile notifications (NEW_REVIEW, UPDATED_REVIEW).
 * Every message is authenticated (shared token in the URL and, if configured, Google's signed OIDC token),
 * de-duplicated by message id, and only *triggers* a normal full sync of that location: the sync itself decides
 * what changed, so duplicate or out-of-order messages can never create duplicate records or alerts.
 */
import { createPublicKey, timingSafeEqual, verify as verifySig, type webcrypto } from "node:crypto";

type JsonWebKey = webcrypto.JsonWebKey;
import type { Request } from "express";
import { query } from "../db.js";
import { HttpError } from "../lib.js";
import { env } from "./config.js";
import { syncLocation } from "./sync.js";

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

let certs: { at: number; keys: (JsonWebKey & { kid: string })[] } | null = null;
async function googleCerts() {
  if (certs && Date.now() - certs.at < 3_600_000) return certs.keys;
  const res = await fetch("https://www.googleapis.com/oauth2/v3/certs", { signal: AbortSignal.timeout(10_000) });
  const data: any = await res.json();
  certs = { at: Date.now(), keys: data.keys ?? [] };
  return certs.keys;
}

/** Verify the RS256 OIDC token Pub/Sub attaches to push requests (Authorization: Bearer …). */
async function verifyOidc(authHeader: string | undefined, audience: string) {
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : "";
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) throw new HttpError(401, "Missing Pub/Sub token");
  const header = JSON.parse(Buffer.from(h, "base64url").toString());
  const payload = JSON.parse(Buffer.from(p, "base64url").toString());
  const jwk = (await googleCerts()).find((k) => k.kid === header.kid);
  if (header.alg !== "RS256" || !jwk) throw new HttpError(401, "Unknown Pub/Sub signing key");
  const ok = verifySig("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(s, "base64url"));
  if (!ok) throw new HttpError(401, "Bad Pub/Sub signature");
  if (!["accounts.google.com", "https://accounts.google.com"].includes(payload.iss)) throw new HttpError(401, "Bad Pub/Sub issuer");
  if (payload.aud !== audience) throw new HttpError(401, "Bad Pub/Sub audience");
  if (!payload.exp || payload.exp * 1000 < Date.now()) throw new HttpError(401, "Pub/Sub token expired");
  const sa = process.env.GOOGLE_PUBSUB_SERVICE_ACCOUNT?.trim();
  if (sa && (payload.email !== sa || !payload.email_verified)) throw new HttpError(401, "Pub/Sub token from an unexpected service account");
}

export async function handlePubsub(req: Request) {
  const expected = env.pubsubToken();
  if (!expected) throw new HttpError(503, "Pub/Sub is not configured (GOOGLE_PUBSUB_TOKEN)");
  if (!safeEqual(String(req.query.token ?? ""), expected)) throw new HttpError(401, "Bad Pub/Sub token");
  if (env.pubsubAudience()) await verifyOidc(req.headers.authorization, env.pubsubAudience());

  const msg = req.body?.message;
  if (!msg?.messageId) throw new HttpError(400, "Not a Pub/Sub message");
  let data: { type?: string; location?: string; review?: string } = {};
  try { data = JSON.parse(Buffer.from(String(msg.data ?? ""), "base64").toString("utf8")); } catch { /* ignore: acknowledged below */ }
  const locPath = String(data.location ?? data.review ?? "");
  const m = locPath.match(/(locations\/[^/]+)/);

  // Idempotency: the same message id is processed once.
  const { rows } = await query(
    "INSERT INTO google_pubsub_messages (message_id, type, location) VALUES ($1,$2,$3) ON CONFLICT (message_id) DO NOTHING RETURNING message_id",
    [String(msg.messageId), String(data.type ?? ""), m?.[1] ?? ""]
  );
  if (!rows.length) return { duplicate: true };
  if (!m || !["NEW_REVIEW", "UPDATED_REVIEW"].includes(String(data.type))) return { ignored: true };

  const { rows: locs } = await query(
    "SELECT id FROM google_locations WHERE google_location_id = $1 AND monitored AND available", [m[1]]
  );
  if (!locs[0]) return { ignored: true };
  // Answer Google right away; the sync runs in the background (and is skipped if one is already running).
  setImmediate(() => syncLocation(locs[0].id, "pubsub").catch((e) => console.error("[google-reviews] pubsub sync", e)));
  return { queued: true };
}
