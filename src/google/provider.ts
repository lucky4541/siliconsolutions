/**
 * Google Business Profile service. All Google endpoints and API-version details live here, so a future API change
 * only touches this file. Two implementations share one interface:
 *   - GoogleApiProvider: the real APIs (OAuth 2.0 + Business Profile)
 *   - MockGoogleProvider: a fake Google backed by the google_mock_reviews table (GOOGLE_REVIEWS_MOCK=1)
 */
import { query } from "../db.js";
import { getSetting } from "../lib.js";
import { env } from "./config.js";

export const SCOPE = "https://www.googleapis.com/auth/business.manage";

export interface Tokens { accessToken: string; refreshToken?: string; expiresIn: number; scope: string; email?: string; name?: string }
export interface GBusinessAccount { name: string; displayName: string }
export interface GLocation { name: string; title: string; address: string; mapsUri: string; reviewUri: string }
export interface GReview {
  reviewId: string; name: string; reviewerName: string; reviewerPhoto: string; isAnonymous: boolean;
  starRating: number; comment: string; createTime: string; updateTime: string; replyComment: string; replyTime: string | null;
}
export interface GReviewPage { reviews: GReview[]; nextPageToken?: string; totalReviewCount?: number; averageRating?: number }

export interface GoogleProvider {
  readonly mock: boolean;
  authUrl(state: string, apiBase: string): string;
  exchangeCode(code: string): Promise<Tokens>;
  refresh(refreshToken: string): Promise<Tokens>;
  revoke(token: string): Promise<void>;
  listAccounts(token: string): Promise<GBusinessAccount[]>;
  listLocations(token: string, account: string): Promise<GLocation[]>;
  listReviewsPage(token: string, account: string, location: string, pageToken?: string): Promise<GReviewPage>;
  reply(token: string, reviewName: string, comment: string): Promise<void>;
  enableNotifications(token: string, account: string, topic: string): Promise<void>;
}

/** An error from Google, with enough detail for the sync to decide what to do. */
export class GoogleApiError extends Error {
  constructor(message: string, public status: number, public kind: "auth" | "revoked" | "forbidden" | "not_found" | "rate_limit" | "server" | "network" | "invalid") {
    super(message);
  }
  get retryable() { return this.kind === "rate_limit" || this.kind === "server" || this.kind === "network"; }
}

const STARS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Validate and normalise one review from the API. Throws on anything unexpected so the sync is marked incomplete. */
function toReview(r: any): GReview {
  const stars = STARS[r?.starRating];
  if (!r || typeof r.reviewId !== "string" || !r.reviewId || !stars || typeof r.createTime !== "string") {
    throw new GoogleApiError("Google returned a review in an unexpected format", 200, "invalid");
  }
  return {
    reviewId: r.reviewId, name: String(r.name ?? ""),
    reviewerName: String(r.reviewer?.displayName ?? ""), reviewerPhoto: String(r.reviewer?.profilePhotoUrl ?? ""),
    isAnonymous: !!r.reviewer?.isAnonymous, starRating: stars, comment: String(r.comment ?? ""),
    createTime: r.createTime, updateTime: String(r.updateTime ?? r.createTime),
    replyComment: String(r.reviewReply?.comment ?? ""), replyTime: r.reviewReply?.updateTime ?? null,
  };
}

// ════════════════ Real Google ════════════════
class GoogleApiProvider implements GoogleProvider {
  readonly mock = false;

  authUrl(state: string) {
    const p = new URLSearchParams({
      client_id: env.clientId(), redirect_uri: env.redirectUri(), response_type: "code",
      scope: `openid email profile ${SCOPE}`, access_type: "offline", prompt: "consent", include_granted_scopes: "true", state,
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
  }

  private async token(body: Record<string, string>): Promise<Tokens> {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: env.clientId(), client_secret: env.clientSecret(), ...body }), signal: AbortSignal.timeout(20_000),
    }).catch((e) => { throw new GoogleApiError(`Can't reach Google: ${e.message}`, 0, "network"); });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data.error === "invalid_grant") throw new GoogleApiError("Google access was revoked or expired. Connect the Google account again.", res.status, "revoked");
      throw new GoogleApiError(`Google sign-in failed: ${data.error_description ?? data.error ?? res.status}`, res.status, res.status >= 500 ? "server" : "auth");
    }
    let email: string | undefined, name: string | undefined;
    if (data.id_token) {
      // Straight from Google's token endpoint over TLS, so reading the payload is enough here.
      try { const p = JSON.parse(Buffer.from(data.id_token.split(".")[1], "base64url").toString()); email = p.email; name = p.name; } catch { /* ignore */ }
    }
    return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresIn: Number(data.expires_in) || 3600, scope: data.scope ?? "", email, name };
  }
  exchangeCode(code: string) { return this.token({ code, grant_type: "authorization_code", redirect_uri: env.redirectUri() }); }
  refresh(refreshToken: string) { return this.token({ refresh_token: refreshToken, grant_type: "refresh_token" }); }
  async revoke(token: string) {
    await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: "POST", signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  }

  /** GET/PUT/PATCH with retries for rate limits, Google outages and network blips (exponential backoff, honours Retry-After). */
  private async call(token: string, method: string, url: string, body?: unknown): Promise<any> {
    let last: GoogleApiError | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await sleep(Math.min(16_000, 1000 * 2 ** (attempt - 1)) + Math.random() * 400);
      let res: Response;
      try {
        res = await fetch(url, {
          method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000),
        });
      } catch (e) {
        last = new GoogleApiError(`Can't reach Google: ${(e as Error).message}`, 0, "network");
        continue;
      }
      const data: any = await res.json().catch(() => null);
      if (res.ok) {
        if (data === null && method === "GET") { last = new GoogleApiError("Google returned an empty response", res.status, "invalid"); continue; }
        return data ?? {};
      }
      const msg = data?.error?.message ?? `HTTP ${res.status}`;
      if (res.status === 429) {
        last = new GoogleApiError(`Google rate limit: ${msg}`, 429, "rate_limit");
        const ra = Number(res.headers.get("retry-after"));
        if (ra > 0 && ra <= 60) await sleep(ra * 1000);
        continue;
      }
      if (res.status >= 500) { last = new GoogleApiError(`Google error: ${msg}`, res.status, "server"); continue; }
      if (res.status === 401) throw new GoogleApiError(`Google rejected the access token: ${msg}`, 401, "auth");
      if (res.status === 403) throw new GoogleApiError(`No permission at Google: ${msg}`, 403, "forbidden");
      if (res.status === 404) throw new GoogleApiError(`Not found at Google: ${msg}`, 404, "not_found");
      throw new GoogleApiError(`Google error: ${msg}`, res.status, "invalid");
    }
    throw last ?? new GoogleApiError("Google request failed", 0, "network");
  }

  async listAccounts(token: string) {
    const out: GBusinessAccount[] = [];
    let pageToken = "";
    for (let i = 0; i < 50; i++) {
      const d = await this.call(token, "GET", `https://mybusinessaccountmanagement.googleapis.com/v1/accounts?pageSize=20${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`);
      for (const a of d.accounts ?? []) out.push({ name: a.name, displayName: a.accountName ?? a.name });
      if (!d.nextPageToken) break;
      pageToken = d.nextPageToken;
    }
    return out;
  }

  async listLocations(token: string, account: string) {
    const out: GLocation[] = [];
    let pageToken = "";
    for (let i = 0; i < 100; i++) {
      const d = await this.call(token, "GET",
        `https://mybusinessbusinessinformation.googleapis.com/v1/${account}/locations?readMask=name,title,storefrontAddress,metadata&pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`);
      for (const l of d.locations ?? []) {
        const a = l.storefrontAddress ?? {};
        out.push({
          name: l.name, title: l.title ?? "",
          address: [...(a.addressLines ?? []), a.locality, a.administrativeArea, a.postalCode].filter(Boolean).join(", "),
          mapsUri: l.metadata?.mapsUri ?? "", reviewUri: l.metadata?.newReviewUri ?? "",
        });
      }
      if (!d.nextPageToken) break;
      pageToken = d.nextPageToken;
    }
    return out;
  }

  async listReviewsPage(token: string, account: string, location: string, pageToken?: string): Promise<GReviewPage> {
    const d = await this.call(token, "GET",
      `https://mybusiness.googleapis.com/v4/${account}/${location}/reviews?pageSize=50&orderBy=updateTime%20desc${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`);
    if (typeof d !== "object" || (d.reviews !== undefined && !Array.isArray(d.reviews))) throw new GoogleApiError("Google returned reviews in an unexpected format", 200, "invalid");
    return {
      reviews: (d.reviews ?? []).map(toReview),
      nextPageToken: d.nextPageToken || undefined,
      totalReviewCount: d.totalReviewCount === undefined ? undefined : Number(d.totalReviewCount),
      averageRating: d.averageRating === undefined ? undefined : Number(d.averageRating),
    };
  }

  async reply(token: string, reviewName: string, comment: string) {
    await this.call(token, "PUT", `https://mybusiness.googleapis.com/v4/${reviewName}/reply`, { comment });
  }

  async enableNotifications(token: string, account: string, topic: string) {
    await this.call(token, "PATCH",
      `https://mybusinessnotifications.googleapis.com/v1/${account}/notificationSetting?updateMask=notificationTypes,pubsubTopic`,
      { name: `${account}/notificationSetting`, pubsubTopic: topic, notificationTypes: ["NEW_REVIEW", "UPDATED_REVIEW"] });
  }
}

// ════════════════ Fake Google (development) ════════════════
export const MOCK_ACCOUNT = "accounts/mock-1001";
export const MOCK_LOCATIONS: GLocation[] = [
  { name: "locations/mock-jayanagar", title: "Silicon Solutions · Jayanagar (test)", address: "4th Block, Jayanagar, Bengaluru 560011", mapsUri: "", reviewUri: "" },
  { name: "locations/mock-whitefield", title: "Silicon Solutions · Whitefield (test)", address: "ITPL Main Road, Whitefield, Bengaluru 560066", mapsUri: "", reviewUri: "" },
];
/** Failure modes for testing: none | error (every call fails) | page_error (page 2 fails) | partial (stops early, counts don't add up) | revoked | forbidden */
export interface MockState { fail: string; pageSize: number }
export const mockState = async (): Promise<MockState> => ({ fail: "none", pageSize: 5, ...(await getSetting<Partial<MockState>>("google_mock").catch(() => ({}))) });

class MockGoogleProvider implements GoogleProvider {
  readonly mock = true;
  authUrl(state: string, apiBase: string) { return `${apiBase}/api/public/google-reviews/oauth/callback?code=mock-code&state=${encodeURIComponent(state)}`; }
  async exchangeCode() { return { accessToken: "mock-access", refreshToken: "mock-refresh", expiresIn: 3600, scope: SCOPE, email: "reviews-test@example.com", name: "Test Google account" }; }
  async refresh() {
    if ((await mockState()).fail === "revoked") throw new GoogleApiError("Google access was revoked or expired. Connect the Google account again.", 400, "revoked");
    return { accessToken: "mock-access", expiresIn: 3600, scope: SCOPE };
  }
  async revoke() { /* nothing */ }
  private async check() {
    const s = await mockState();
    if (s.fail === "error") throw new GoogleApiError("Google error: The service is currently unavailable (test)", 503, "server");
    if (s.fail === "forbidden") throw new GoogleApiError("No permission at Google: caller does not have permission (test)", 403, "forbidden");
    if (s.fail === "revoked") throw new GoogleApiError("Google rejected the access token (test)", 401, "auth");
    return s;
  }
  async listAccounts() { await this.check(); return [{ name: MOCK_ACCOUNT, displayName: "Silicon Solutions (test business)" }]; }
  async listLocations() { await this.check(); return MOCK_LOCATIONS; }
  async listReviewsPage(_t: string, account: string, location: string, pageToken?: string): Promise<GReviewPage> {
    const s = await this.check();
    const offset = Number(pageToken || 0);
    if (s.fail === "page_error" && offset > 0) throw new GoogleApiError("Google error: backend error on page 2 (test)", 500, "server");
    const { rows } = await query("SELECT * FROM google_mock_reviews WHERE google_location_id = $1 AND visible ORDER BY update_time DESC, id DESC", [location]);
    const size = Math.max(1, s.pageSize);
    let slice = rows.slice(offset, offset + size);
    let next = offset + size < rows.length ? String(offset + size) : undefined;
    if (s.fail === "partial" && offset > 0) { slice = []; next = undefined; } // Google stops early but reports the full total
    const avg = rows.length ? rows.reduce((a, r) => a + r.star_rating, 0) / rows.length : 0;
    const word = ["", "ONE", "TWO", "THREE", "FOUR", "FIVE"];
    return {
      reviews: slice.map((r) => toReview({
        reviewId: r.review_id, name: `${account}/${location}/reviews/${r.review_id}`,
        reviewer: { displayName: r.reviewer, isAnonymous: !r.reviewer }, starRating: word[r.star_rating], comment: r.comment,
        createTime: new Date(r.create_time).toISOString(), updateTime: new Date(r.update_time).toISOString(),
        reviewReply: r.reply ? { comment: r.reply, updateTime: new Date(r.reply_time ?? r.update_time).toISOString() } : undefined,
      })),
      nextPageToken: next, totalReviewCount: rows.length, averageRating: Math.round(avg * 10) / 10,
    };
  }
  async reply(_t: string, reviewName: string, comment: string) {
    await this.check();
    const [, , , loc, , id] = reviewName.split("/");
    await query("UPDATE google_mock_reviews SET reply = $3, reply_time = now() WHERE google_location_id = $1 AND review_id = $2", [`locations/${loc}`, id, comment]);
  }
  async enableNotifications() { /* nothing */ }
}

let real: GoogleApiProvider | null = null, fake: MockGoogleProvider | null = null;
/** The provider for an account: mock accounts always use the fake Google, real ones the real API. */
export function provider(isMock = env.mock()): GoogleProvider {
  if (isMock) return (fake ??= new MockGoogleProvider());
  return (real ??= new GoogleApiProvider());
}
