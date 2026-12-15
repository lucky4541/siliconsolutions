import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { getSetting } from "../lib.js";

/**
 * Google Reviews configuration. Everything secret lives in the server's environment (.env / Render env vars),
 * never in the browser.
 *
 *   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET   OAuth client (Google Cloud Console → APIs & Services → Credentials, type "Web application")
 *   GOOGLE_REDIRECT_URI                       https://<your-api>/api/public/google-reviews/oauth/callback  (must match the OAuth client)
 *   GOOGLE_TOKEN_KEY                          32-byte key (64 hex chars) used to encrypt OAuth tokens in the database
 *   GOOGLE_REVIEWS_MOCK=1                     use the built-in fake Google (development, or while API access approval is pending)
 *   GOOGLE_PUBSUB_TOPIC                       projects/<project>/topics/<topic>  (optional: real-time NEW_REVIEW / UPDATED_REVIEW pushes)
 *   GOOGLE_PUBSUB_TOKEN                       shared secret in the push subscription URL (?token=…)
 *   GOOGLE_PUBSUB_AUDIENCE                    optional: also verify Pub/Sub's signed OIDC token for this audience
 *   GOOGLE_REVIEWS_SCHEDULER=off              turn the background sync off (e.g. on a second server instance)
 *   WEB_APP_URL                               where to send the admin back after connecting (default: first CORS_ORIGIN)
 */
export const env = {
  clientId: () => process.env.GOOGLE_CLIENT_ID?.trim() ?? "",
  clientSecret: () => process.env.GOOGLE_CLIENT_SECRET?.trim() ?? "",
  redirectUri: () => process.env.GOOGLE_REDIRECT_URI?.trim() ?? "",
  mock: () => /^(1|true|yes)$/i.test(process.env.GOOGLE_REVIEWS_MOCK ?? ""),
  pubsubTopic: () => process.env.GOOGLE_PUBSUB_TOPIC?.trim() ?? "",
  pubsubToken: () => process.env.GOOGLE_PUBSUB_TOKEN?.trim() ?? "",
  pubsubAudience: () => process.env.GOOGLE_PUBSUB_AUDIENCE?.trim() ?? "",
  schedulerOn: () => !/^(0|off|false|no)$/i.test(process.env.GOOGLE_REVIEWS_SCHEDULER ?? ""),
  webUrl: () => (process.env.WEB_APP_URL ?? process.env.CORS_ORIGIN ?? "http://localhost:5173").split(",")[0].trim().replace(/\/$/, ""),
};

export const isConfigured = () => env.mock() || (!!env.clientId() && !!env.clientSecret() && !!env.redirectUri());

// ───────── token encryption (AES-256-GCM) ─────────
let keyCache: Buffer | null = null;
function key() {
  if (keyCache) return keyCache;
  const raw = process.env.GOOGLE_TOKEN_KEY?.trim();
  if (raw && /^[0-9a-f]{64}$/i.test(raw)) keyCache = Buffer.from(raw, "hex");
  else {
    // Fallback so development works without extra setup; production should set GOOGLE_TOKEN_KEY.
    if (!env.mock()) console.warn("[google-reviews] GOOGLE_TOKEN_KEY is not set (64 hex chars); deriving a key from JWT_SECRET");
    keyCache = scryptSync(raw || process.env.JWT_SECRET || "silicon-dev-key", "google-token-key", 32);
  }
  return keyCache;
}
export function encrypt(plain: string) {
  if (!plain) return "";
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${enc.toString("base64")}`;
}
export function decrypt(blob: string) {
  if (!blob) return "";
  const [v, iv, tag, data] = blob.split(":");
  if (v !== "v1") throw new Error("Unknown token format");
  const d = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
}

// ───────── monitoring policy (Settings → Google account settings) ─────────
export interface ReviewPolicy {
  /** Complete syncs in a row a review must be missing before the removal is confirmed (2 = one extra verification). */
  confirmAfter: number;
  /** A "still missing" check only counts if it is at least this long after the previous one. */
  minMinutesBetweenChecks: number;
  /** Background sync interval per location. */
  syncMinutes: number;
  /** Ratings at or below this count as negative. */
  negativeMax: number;
  /** If more than this share of known reviews vanish in one sync, treat it as a Google problem and mark nothing. */
  maxMissingPercent: number;
  /** Bell notification for new / updated reviews (removals and restorations are always notified). */
  notifyNew: boolean;
}
export const DEFAULT_POLICY: ReviewPolicy = { confirmAfter: 2, minMinutesBetweenChecks: 10, syncMinutes: 20, negativeMax: 2, maxMissingPercent: 50, notifyNew: true };
export async function policy(): Promise<ReviewPolicy> {
  const s = await getSetting<Partial<ReviewPolicy>>("google_reviews").catch(() => null);
  return { ...DEFAULT_POLICY, ...(s ?? {}) };
}
