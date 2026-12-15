/**
 * Review sync + removal detection.
 *
 * One sync = fetch EVERY page of a location's reviews from Google, then compare with the database:
 *   - unknown review          → inserted (counted as "new", except the very first import of a location)
 *   - rating / text changed   → old version saved to google_review_history, counted as "updated"
 *   - owner reply changed     → old reply saved to history
 *   - missing from Google     → only when the sync was COMPLETE (all pages, counts add up, no errors, nothing odd):
 *        ACTIVE / RESTORED   → POTENTIALLY_REMOVED (1st miss)
 *        still missing later → REMOVAL_CONFIRMED once missing in `confirmAfter` complete syncs (≥ minMinutesBetweenChecks apart)
 *   - back on Google        → POTENTIALLY_REMOVED → ACTIVE (a blip, no alert), REMOVAL_CONFIRMED → RESTORED (+ notification)
 * A failed, partial or suspicious sync never marks anything as removed. Status changes only happen on transitions,
 * inside one transaction per location, so a removal is alerted exactly once.
 */
import type pg from "pg";
import { pool, query, tx } from "../db.js";
import { notifyPermission } from "../notify.js";
import { getAccount, withToken } from "./accounts.js";
import { env, policy, type ReviewPolicy } from "./config.js";
import { GoogleApiError, provider, type GReview } from "./provider.js";

export type Trigger = "schedule" | "manual" | "pubsub" | "verify";
const MAX_PAGES = 400;
const ACTIVEISH = ["ACTIVE", "RESTORED", "POTENTIALLY_REMOVED"];

export interface SyncResult {
  logId: number | null; status: "success" | "partial" | "failed" | "skipped"; complete: boolean; message: string;
  fetched: number; new_count: number; updated_count: number; missing_count: number; confirmed_count: number; restored_count: number;
}

const stars = (n: number) => "★".repeat(n) + "☆".repeat(5 - n);
const clip = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const dt = (v: string | Date | null) => (v ? new Date(v).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "—");

/** Sync one location. Safe to call concurrently: a second call while one is running is skipped. */
export async function syncLocation(locationId: number, trigger: Trigger): Promise<SyncResult> {
  const blank = { fetched: 0, new_count: 0, updated_count: 0, missing_count: 0, confirmed_count: 0, restored_count: 0 };
  // Lock (a stale lock older than 15 minutes is taken over: the process that held it died).
  const { rows: lockRows } = await query(
    `UPDATE google_locations l SET sync_started_at = now()
     FROM google_accounts a WHERE l.id = $1 AND a.id = l.account_id
       AND (l.sync_started_at IS NULL OR l.sync_started_at < now() - interval '15 minutes')
     RETURNING l.*, a.status AS account_status, a.is_mock`,
    [locationId]
  );
  const loc = lockRows[0];
  if (!loc) return { logId: null, status: "skipped", complete: false, message: "A sync of this location is already running", ...blank };

  const { rows: logRows } = await query(
    "INSERT INTO google_sync_logs (location_id, account_id, trigger) VALUES ($1,$2,$3) RETURNING id", [loc.id, loc.account_id, trigger]
  );
  const logId: number = logRows[0].id;
  const pol = await policy();
  let result: SyncResult = { logId, status: "failed", complete: false, message: "", ...blank };

  try {
    if (loc.account_status !== "connected") throw new GoogleApiError("The Google account is not connected", 401, "revoked");
    if (!loc.available) throw new GoogleApiError("This location is no longer available to the connected Google account", 404, "not_found");

    // ── 1. Fetch every page ──
    const p = provider(loc.is_mock);
    const fetched = new Map<string, GReview>();
    let pages = 0, total: number | undefined, average: number | undefined, duplicates = 0;
    let fetchError: GoogleApiError | null = null;
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    try {
      do {
        const page = await withToken(loc.account_id, (t) => p.listReviewsPage(t, loc.business_account, loc.google_location_id, pageToken));
        pages++;
        if (page.totalReviewCount !== undefined) total = page.totalReviewCount;
        if (page.averageRating !== undefined) average = page.averageRating;
        for (const r of page.reviews) { if (fetched.has(r.reviewId)) duplicates++; else fetched.set(r.reviewId, r); }
        pageToken = page.nextPageToken;
        if (pageToken && seenTokens.has(pageToken)) throw new GoogleApiError("Google returned the same page twice (pagination loop)", 200, "invalid");
        if (pageToken) seenTokens.add(pageToken);
        if (pages >= MAX_PAGES && pageToken) throw new GoogleApiError(`Stopped after ${MAX_PAGES} pages`, 200, "invalid");
      } while (pageToken);
    } catch (e) {
      fetchError = e instanceof GoogleApiError ? e : new GoogleApiError((e as Error).message, 0, "network");
    }

    // Complete = no error, last page reached, and at least as many reviews as Google says it has.
    let incompleteReason = "";
    if (fetchError) incompleteReason = `stopped on page ${pages + 1}: ${fetchError.message}`;
    else if (total !== undefined && fetched.size < total) incompleteReason = `got ${fetched.size} of the ${total} reviews Google reports${duplicates ? ` (${duplicates} repeated across pages)` : ""}`;
    const complete = !incompleteReason;

    // Nothing fetched at all because of an error: record the failure and stop (no database changes).
    if (fetchError && fetched.size === 0) throw fetchError;

    // ── 2. Compare with the database ──
    result = await tx(async (c) => applyChanges(c, loc, logId, trigger, [...fetched.values()], complete, incompleteReason, pol));
    result.fetched = fetched.size;

    await query(
      `UPDATE google_sync_logs SET status = $2, complete = $3, removal_checked = $4, pages = $5, fetched = $6, google_total = $7,
         new_count = $8, updated_count = $9, missing_count = $10, confirmed_count = $11, restored_count = $12, message = $13, finished_at = now()
       WHERE id = $1`,
      [logId, result.status, complete, result.status === "success", pages, fetched.size, total ?? null,
        result.new_count, result.updated_count, result.missing_count, result.confirmed_count, result.restored_count, result.message]
    );
    if (!fetchError) await query("UPDATE google_accounts SET last_error = '' WHERE id = $1 AND last_error <> ''", [loc.account_id]);
    const { rows: pending } = await query("SELECT 1 FROM google_reviews WHERE location_id = $1 AND review_status = 'POTENTIALLY_REMOVED' LIMIT 1", [loc.id]);
    // A possible removal is re-verified soon instead of waiting for the normal interval.
    const nextMin = pending.length ? pol.minMinutesBetweenChecks : complete ? pol.syncMinutes : Math.min(pol.syncMinutes, 10);
    await query(
      `UPDATE google_locations SET last_sync_at = now(), last_sync_status = $2, google_review_count = COALESCE($3, google_review_count),
         google_average_rating = COALESCE($4, google_average_rating), last_complete_sync_at = CASE WHEN $5 THEN now() ELSE last_complete_sync_at END,
         next_sync_at = now() + ($6 || ' minutes')::interval
       WHERE id = $1`,
      [loc.id, result.status, total ?? null, average ?? null, complete, String(Math.max(1, nextMin))]
    );
    return result;
  } catch (e) {
    const err = e instanceof GoogleApiError ? e : new GoogleApiError((e as Error).message, 0, "network");
    const message = `${err.message}. No reviews were marked as removed.`;
    if (!(e instanceof GoogleApiError)) console.error("[google-reviews] sync crashed", e);
    await query("UPDATE google_sync_logs SET status = 'failed', message = $2, finished_at = now() WHERE id = $1", [logId, message]);
    await query(
      `UPDATE google_locations SET last_sync_at = now(), last_sync_status = 'failed', next_sync_at = now() + ($2 || ' minutes')::interval WHERE id = $1`,
      [loc.id, String(Math.min(pol.syncMinutes, 10))]
    );
    return { ...result, status: "failed", complete: false, message };
  } finally {
    await query("UPDATE google_locations SET sync_started_at = NULL WHERE id = $1", [loc.id]);
  }
}

async function applyChanges(
  c: pg.PoolClient, loc: any, logId: number, trigger: Trigger, reviews: GReview[], complete: boolean, incompleteReason: string, pol: ReviewPolicy
): Promise<SyncResult> {
  const { rows: existingRows } = await c.query("SELECT * FROM google_reviews WHERE location_id = $1 FOR UPDATE", [loc.id]);
  const existing = new Map(existingRows.map((r) => [r.google_review_id as string, r]));
  const firstImport = existingRows.length === 0 && !loc.last_complete_sync_at;
  const created: GReview[] = [], updated: { r: GReview; old: any }[] = [], restored: any[] = [], confirmed: any[] = [];
  let missing = 0;
  const event = (reviewId: number, type: string, note = "") =>
    c.query("INSERT INTO review_removal_events (review_id, event_type, sync_log_id, note) VALUES ($1,$2,$3,$4)", [reviewId, type, logId, note]);

  for (const g of reviews) {
    const e = existing.get(g.reviewId);
    if (!e) {
      await c.query(
        `INSERT INTO google_reviews (location_id, google_location_id, google_review_id, google_review_name, customer_name, customer_photo, is_anonymous,
           star_rating, review_comment, review_create_time, google_update_time, reply_comment, reply_update_time, new_seen_at, initial_import)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, CASE WHEN $14 THEN now() END, $14)
         ON CONFLICT (google_location_id, google_review_id) DO NOTHING`,
        [loc.id, loc.google_location_id, g.reviewId, g.name, g.reviewerName, g.reviewerPhoto, g.isAnonymous, g.starRating, g.comment,
          g.createTime, g.updateTime, g.replyComment, g.replyTime, firstImport]
      );
      if (!firstImport) created.push(g);
      continue;
    }
    const contentChanged = e.star_rating !== g.starRating || e.review_comment !== g.comment;
    const replyChanged = e.reply_comment !== g.replyComment;
    if (contentChanged) {
      await c.query(
        "INSERT INTO google_review_history (review_id, change_type, star_rating, review_comment, reply_comment, google_update_time) VALUES ($1,$2,$3,$4,$5,$6)",
        [e.id, e.star_rating !== g.starRating ? "rating" : "content", e.star_rating, e.review_comment, e.reply_comment, e.google_update_time]
      );
      updated.push({ r: g, old: e });
    }
    if (replyChanged) {
      await c.query(
        "INSERT INTO google_review_history (review_id, change_type, star_rating, review_comment, reply_comment, google_update_time) VALUES ($1,$2,$3,$4,$5,$6)",
        [e.id, !e.reply_comment ? "reply_added" : !g.replyComment ? "reply_removed" : "reply_changed", e.star_rating, e.review_comment, e.reply_comment, e.reply_update_time]
      );
    }
    let status = e.review_status as string;
    if (status === "POTENTIALLY_REMOVED") {
      status = e.restored_at ? "RESTORED" : "ACTIVE";
      await event(e.id, "REAPPEARED", "Back on Google before the removal was confirmed");
    } else if (status === "REMOVAL_CONFIRMED") {
      status = "RESTORED";
      await event(e.id, "RESTORED", "Visible on Google again");
      restored.push({ ...e, customer_name: g.reviewerName || e.customer_name });
    }
    await c.query(
      `UPDATE google_reviews SET customer_name = $2, customer_photo = $3, is_anonymous = $4, star_rating = $5, review_comment = $6,
         google_update_time = $7, reply_comment = $8, reply_update_time = $9, google_review_name = $10, last_seen_at = now(),
         review_status = $11,
         first_missing_at = CASE WHEN $11 IN ('ACTIVE','RESTORED') THEN NULL ELSE first_missing_at END,
         last_missing_check_at = CASE WHEN $11 IN ('ACTIVE','RESTORED') THEN NULL ELSE last_missing_check_at END,
         removal_verification_count = CASE WHEN $11 IN ('ACTIVE','RESTORED') THEN 0 ELSE removal_verification_count END,
         restored_at = CASE WHEN $12 THEN now() ELSE restored_at END,
         updated_at = CASE WHEN $13 THEN now() ELSE updated_at END,
         update_seen_at = CASE WHEN $13 THEN NULL ELSE update_seen_at END
       WHERE id = $1`,
      [e.id, g.reviewerName, g.reviewerPhoto, g.isAnonymous, g.starRating, g.comment, g.updateTime, g.replyComment, g.replyTime, g.name,
        status, e.review_status === "REMOVAL_CONFIRMED", contentChanged]
    );
  }

  // ── Removal detection (complete syncs only) ──
  let status: SyncResult["status"] = complete ? "success" : "partial";
  let message = complete ? "" : `Incomplete sync (${incompleteReason}). Removal check skipped; nothing was marked as removed.`;
  if (complete) {
    const fetchedIds = new Set(reviews.map((r) => r.reviewId));
    const known = existingRows.filter((r) => ACTIVEISH.includes(r.review_status));
    const gone = known.filter((r) => !fetchedIds.has(r.google_review_id));
    const share = known.length ? (gone.length * 100) / known.length : 0;
    if (known.length >= 5 && share > pol.maxMissingPercent) {
      status = "partial";
      message = `${gone.length} of ${known.length} known reviews are missing at once (${Math.round(share)}%, limit ${pol.maxMissingPercent}%). This looks like a Google problem, so nothing was marked as removed. It will be checked again next sync.`;
    } else {
      const now = Date.now();
      for (const r of gone) {
        if (r.review_status === "ACTIVE" || r.review_status === "RESTORED") {
          missing++;
          const confirmNow = pol.confirmAfter <= 1;
          await c.query(
            `UPDATE google_reviews SET review_status = $2, first_missing_at = now(), last_missing_check_at = now(), removal_verification_count = 1,
               removal_confirmed_at = CASE WHEN $3 THEN now() END, alert_acknowledged_at = NULL, acknowledged_by = NULL WHERE id = $1`,
            [r.id, confirmNow ? "REMOVAL_CONFIRMED" : "POTENTIALLY_REMOVED", confirmNow]
          );
          await event(r.id, "POTENTIALLY_REMOVED", "Not returned by a complete Google sync");
          if (confirmNow) { await event(r.id, "REMOVAL_CONFIRMED", "Confirmation policy: 1 complete sync"); confirmed.push({ ...r, removal_confirmed_at: new Date() }); }
        } else if (r.review_status === "POTENTIALLY_REMOVED") {
          missing++;
          const last = r.last_missing_check_at ? new Date(r.last_missing_check_at).getTime() : 0;
          if (now - last < pol.minMinutesBetweenChecks * 60_000) continue; // too soon to count as a separate verification
          const count = (r.removal_verification_count ?? 1) + 1;
          if (count >= pol.confirmAfter) {
            await c.query(
              `UPDATE google_reviews SET review_status = 'REMOVAL_CONFIRMED', removal_verification_count = $2, last_missing_check_at = now(),
                 removal_confirmed_at = now(), alert_acknowledged_at = NULL, acknowledged_by = NULL WHERE id = $1`,
              [r.id, count]
            );
            await event(r.id, "REMOVAL_CONFIRMED", `Still missing after ${count} complete syncs`);
            confirmed.push({ ...r, removal_confirmed_at: new Date() });
          } else {
            await c.query("UPDATE google_reviews SET removal_verification_count = $2, last_missing_check_at = now() WHERE id = $1", [r.id, count]);
            await event(r.id, "STILL_MISSING", `Missing in ${count} of ${pol.confirmAfter} required complete syncs`);
          }
        }
      }
    }
  }

  // ── Notifications (same transaction, so they exist exactly when the status change does) ──
  const place = loc.title || loc.google_location_id;
  for (const r of confirmed) {
    await notifyPermission("reviews.view", {
      title: "Google Review Removed",
      body: `A previously available Google review is no longer visible on Google Business Profile. Customer: ${r.customer_name || "Anonymous"} · Rating: ${stars(r.star_rating)} (${r.star_rating}/5) · "${clip(r.review_comment || "(no text)")}" · Location: ${place} · Reviewed: ${dt(r.review_create_time)} · Last seen: ${dt(r.last_seen_at)} · Removal confirmed: ${dt(r.removal_confirmed_at)} · Review ID: ${r.google_review_id} · Status: Removal confirmed`,
      link: `/google-reviews/removed?review=${r.id}`,
    }, { db: c });
  }
  for (const r of restored) {
    await notifyPermission("reviews.view", {
      title: "Google Review Restored",
      body: `A review that had disappeared is visible on Google again. Customer: ${r.customer_name || "Anonymous"} · Rating: ${r.star_rating}/5 · Location: ${place} · Review ID: ${r.google_review_id}`,
      link: `/google-reviews/removed?review=${r.id}`,
    }, { db: c });
  }
  if (pol.notifyNew && created.length) {
    const neg = created.filter((r) => r.starRating <= pol.negativeMax);
    if (neg.length) {
      await notifyPermission("reviews.view", {
        title: neg.length === 1 ? `Negative Google review (${neg[0].starRating}★)` : `${neg.length} negative Google reviews`,
        body: neg.slice(0, 3).map((r) => `${r.reviewerName || "Anonymous"} ${r.starRating}★: "${clip(r.comment || "(no text)", 80)}"`).join(" · ") + ` · ${place}`,
        link: "/google-reviews/negative",
      }, { db: c });
    }
    const pos = created.filter((r) => r.starRating > pol.negativeMax);
    if (pos.length) {
      await notifyPermission("reviews.view", {
        title: pos.length === 1 ? "New Google review" : `${pos.length} new Google reviews`,
        body: pos.slice(0, 3).map((r) => `${r.reviewerName || "Anonymous"} ${r.starRating}★${r.comment ? `: "${clip(r.comment, 80)}"` : ""}`).join(" · ") + ` · ${place}`,
        link: "/google-reviews/new",
      }, { db: c });
    }
  }
  if (pol.notifyNew && updated.length) {
    await notifyPermission("reviews.view", {
      title: updated.length === 1 ? "Google review updated" : `${updated.length} Google reviews updated`,
      body: updated.slice(0, 3).map(({ r, old }) => `${r.reviewerName || "Anonymous"}: ${old.star_rating}★ → ${r.starRating}★`).join(" · ") + ` · ${place}`,
      link: "/google-reviews/updated",
    }, { db: c });
  }

  return {
    logId, status, complete, message, fetched: reviews.length,
    new_count: created.length, updated_count: updated.length, missing_count: missing, confirmed_count: confirmed.length, restored_count: restored.length,
  };
}

// ───────── background scheduler ─────────
let running = false;
/** Sync every monitored location that is due. Locations run one after another to stay inside Google's rate limits. */
export async function runDueSyncs(trigger: Trigger = "schedule") {
  if (running) return 0;
  running = true;
  try {
    const { rows } = await query(
      `SELECT l.id, EXISTS (SELECT 1 FROM google_reviews r WHERE r.location_id = l.id AND r.review_status = 'POTENTIALLY_REMOVED') AS verifying
       FROM google_locations l JOIN google_accounts a ON a.id = l.account_id
       WHERE l.monitored AND l.available AND a.status = 'connected' AND (l.next_sync_at IS NULL OR l.next_sync_at <= now())
       ORDER BY l.next_sync_at NULLS FIRST LIMIT 20`
    );
    for (const r of rows) await syncLocation(r.id, r.verifying ? "verify" : trigger).catch((e) => console.error("[google-reviews] sync error", e));
    return rows.length;
  } finally {
    running = false;
  }
}

export function startReviewScheduler() {
  if (!env.schedulerOn()) return console.log("[google-reviews] background sync is off (GOOGLE_REVIEWS_SCHEDULER=off)");
  // The server just started, so nothing is running: clear locks left by a crash.
  pool.query("UPDATE google_locations SET sync_started_at = NULL WHERE sync_started_at IS NOT NULL").catch(() => undefined);
  setTimeout(() => runDueSyncs().catch(() => undefined), 15_000);
  setInterval(() => runDueSyncs().catch((e) => console.error("[google-reviews]", e)), 60_000).unref();
  // Pub/Sub message ids are only needed for de-duplication for a few days.
  setInterval(() => pool.query("DELETE FROM google_pubsub_messages WHERE received_at < now() - interval '14 days'").catch(() => undefined), 86_400_000).unref();
}

/** Sync all monitored locations of one account now (after connecting, or "Sync now"). */
export async function syncAccountNow(accountId: number, trigger: Trigger = "manual") {
  await getAccount(accountId);
  const { rows } = await query("SELECT id FROM google_locations WHERE account_id = $1 AND monitored AND available ORDER BY id", [accountId]);
  const out = [];
  for (const r of rows) out.push(await syncLocation(r.id, trigger));
  return out;
}
