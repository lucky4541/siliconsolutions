/** Google OAuth: connect / disconnect, encrypted token storage, automatic access-token refresh, location discovery. */
import jwt from "jsonwebtoken";
import { query, tx } from "../db.js";
import { HttpError } from "../lib.js";
import { decrypt, encrypt, env, isConfigured } from "./config.js";
import { GoogleApiError, provider } from "./provider.js";

const STATE_SECRET = () => `${process.env.JWT_SECRET ?? "dev"}:google-oauth`;

export interface AccountRow {
  id: number; email: string; display_name: string; refresh_token_enc: string; access_token_enc: string;
  token_expires_at: string | null; status: string; is_mock: boolean;
}

/** Step 1: the Google consent screen URL. The state is signed, short-lived and remembers who started it. */
export function startConnect(userId: number, apiBase: string) {
  if (!isConfigured()) {
    throw new HttpError(400, "Google is not set up on the server yet: add GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI (or GOOGLE_REVIEWS_MOCK=1 for testing).");
  }
  const state = jwt.sign({ uid: userId, mock: env.mock() }, STATE_SECRET(), { expiresIn: "15m" });
  return provider().authUrl(state, apiBase);
}

/** Step 2: Google sends the admin back with a code. Exchange it, store the tokens encrypted, then load the locations. */
export async function finishConnect(code: string, state: string) {
  let s: { uid: number; mock: boolean };
  try { s = jwt.verify(state, STATE_SECRET()) as typeof s; } catch { throw new HttpError(400, "The Google sign-in link expired. Start again from Google account settings."); }
  const p = provider(s.mock);
  const t = await p.exchangeCode(code);
  if (!t.refreshToken) throw new HttpError(400, "Google did not grant offline access. Remove the app's access in your Google account and connect again.");
  if (!t.scope.includes("business.manage")) throw new HttpError(400, "The Business Profile permission was not granted. Tick it on the Google consent screen.");
  const email = t.email ?? "google-account";
  const { rows } = await query(
    `INSERT INTO google_accounts (email, display_name, refresh_token_enc, access_token_enc, token_expires_at, scope, status, is_mock, connected_by, last_error, disconnected_at)
     VALUES ($1,$2,$3,$4, now() + ($5 || ' seconds')::interval, $6, 'connected', $7, $8, '', NULL)
     ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name, refresh_token_enc = EXCLUDED.refresh_token_enc,
       access_token_enc = EXCLUDED.access_token_enc, token_expires_at = EXCLUDED.token_expires_at, scope = EXCLUDED.scope,
       status = 'connected', is_mock = EXCLUDED.is_mock, connected_by = EXCLUDED.connected_by, connected_at = now(), last_error = '', disconnected_at = NULL
     RETURNING id`,
    [email, t.name ?? "", encrypt(t.refreshToken), encrypt(t.accessToken), String(Math.max(60, t.expiresIn - 60)), t.scope, s.mock, s.uid]
  );
  const accountId = rows[0].id as number;
  const found = await refreshLocations(accountId);
  // Real-time pushes (optional): ask Google to publish NEW_REVIEW / UPDATED_REVIEW to our Pub/Sub topic.
  if (env.pubsubTopic() && !s.mock) {
    const token = await accessToken(accountId);
    const accounts = [...new Set(found.map((l) => l.business_account))];
    for (const a of accounts) {
      await provider(false).enableNotifications(token, a, env.pubsubTopic()).catch((e) => console.warn(`[google-reviews] Pub/Sub notifications not enabled for ${a}: ${e.message}`));
    }
  }
  return { accountId, locations: found.length };
}

export async function getAccount(id: number): Promise<AccountRow> {
  const { rows } = await query("SELECT * FROM google_accounts WHERE id = $1", [id]);
  if (!rows[0]) throw new HttpError(404, "Google account not found");
  return rows[0];
}

/** A valid access token, refreshed automatically when it is about to expire. Marks the account revoked if Google says so. */
export async function accessToken(accountId: number, force = false): Promise<string> {
  const a = await getAccount(accountId);
  if (a.status !== "connected") throw new GoogleApiError("The Google account is not connected", 401, "revoked");
  const fresh = a.token_expires_at && new Date(a.token_expires_at).getTime() > Date.now() + 60_000;
  if (fresh && !force && a.access_token_enc) return decrypt(a.access_token_enc);
  try {
    const t = await provider(a.is_mock).refresh(decrypt(a.refresh_token_enc));
    await query(
      `UPDATE google_accounts SET access_token_enc = $2, token_expires_at = now() + ($3 || ' seconds')::interval, last_error = '',
         refresh_token_enc = COALESCE(NULLIF($4, ''), refresh_token_enc) WHERE id = $1`,
      [accountId, encrypt(t.accessToken), String(Math.max(60, t.expiresIn - 60)), t.refreshToken ? encrypt(t.refreshToken) : ""]
    );
    return t.accessToken;
  } catch (e) {
    if (e instanceof GoogleApiError && e.kind === "revoked") {
      await query("UPDATE google_accounts SET status = 'revoked', last_error = $2 WHERE id = $1", [accountId, e.message]);
    } else {
      await query("UPDATE google_accounts SET last_error = $2 WHERE id = $1", [accountId, (e as Error).message]);
    }
    throw e;
  }
}

/** Run a Google call with a token; on a 401 refresh once and retry. */
export async function withToken<T>(accountId: number, fn: (token: string) => Promise<T>): Promise<T> {
  try {
    return await fn(await accessToken(accountId));
  } catch (e) {
    if (e instanceof GoogleApiError && e.kind === "auth") return fn(await accessToken(accountId, true));
    throw e;
  }
}

/** Load every business account and location this Google login can manage. New locations start unmonitored. */
export async function refreshLocations(accountId: number) {
  const a = await getAccount(accountId);
  const p = provider(a.is_mock);
  const list = await withToken(accountId, async (token) => {
    const out: { business_account: string; business_account_name: string; loc: Awaited<ReturnType<typeof p.listLocations>>[number] }[] = [];
    for (const b of await p.listAccounts(token)) {
      for (const loc of await p.listLocations(token, b.name)) out.push({ business_account: b.name, business_account_name: b.displayName, loc });
    }
    return out;
  });
  await tx(async (c) => {
    for (const x of list) {
      await c.query(
        `INSERT INTO google_locations (account_id, business_account, business_account_name, google_location_id, title, address, maps_uri, review_uri, available)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true)
         ON CONFLICT (google_location_id) DO UPDATE SET account_id = EXCLUDED.account_id, business_account = EXCLUDED.business_account,
           business_account_name = EXCLUDED.business_account_name, title = EXCLUDED.title, address = EXCLUDED.address,
           maps_uri = EXCLUDED.maps_uri, review_uri = EXCLUDED.review_uri, available = true`,
        [accountId, x.business_account, x.business_account_name, x.loc.name, x.loc.title, x.loc.address, x.loc.mapsUri, x.loc.reviewUri]
      );
    }
    // Locations this login can no longer see are kept (with their reviews) but flagged, and never trigger removals.
    await c.query("UPDATE google_locations SET available = false WHERE account_id = $1 AND NOT (google_location_id = ANY($2::text[]))", [accountId, list.map((x) => x.loc.name)]);
  });
  return list;
}

/** Disconnect: revoke at Google, wipe the tokens, stop syncing. Reviews and history stay. */
export async function disconnect(accountId: number) {
  const a = await getAccount(accountId);
  try { if (a.refresh_token_enc) await provider(a.is_mock).revoke(decrypt(a.refresh_token_enc)); } catch { /* best effort */ }
  await query(
    `UPDATE google_accounts SET status = 'disconnected', refresh_token_enc = '', access_token_enc = '', token_expires_at = NULL, disconnected_at = now() WHERE id = $1`,
    [accountId]
  );
}
