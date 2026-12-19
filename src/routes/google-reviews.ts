/** Google Reviews Monitoring API. Mounted at /api/google-reviews (needs reviews.view; changes need reviews.manage). */
import { Router, type Request } from "express";
import { z } from "zod";
import { need } from "../auth.js";
import { query, tx } from "../db.js";
import { HttpError, idParam, paging, parse, Where } from "../lib.js";
import { disconnect, finishConnect, refreshLocations, startConnect, withToken } from "../google/accounts.js";
import { DEFAULT_POLICY, env, isConfigured, policy } from "../google/config.js";
import { handlePubsub } from "../google/pubsub.js";
import { MOCK_LOCATIONS, mockState, provider } from "../google/provider.js";
import { syncAccountNow, syncLocation } from "../google/sync.js";

export const reviewsRouter = Router();
const manage = need("reviews.manage");
const ACTIVE = "('ACTIVE','RESTORED')";

const apiBase = (req: Request) => `${req.protocol}://${req.get("host")}`;

// ───────── counts for the sidebar badges + dashboard alert (polled) ─────────
reviewsRouter.get("/summary", async (req, res) => {
  const pol = await policy();
  // Optional ?location_id= scopes every count to one location (used by the per-location dashboard).
  const loc = Number(req.query.location_id) > 0 ? Number(req.query.location_id) : null;
  const { rows } = await query(
    `SELECT
       count(*) FILTER (WHERE review_status IN ${ACTIVE})::int AS active,
       round(avg(star_rating) FILTER (WHERE review_status IN ${ACTIVE}), 2)::float AS average,
       count(*) FILTER (WHERE new_seen_at IS NULL AND NOT initial_import)::int AS new_unseen,
       count(*) FILTER (WHERE updated_at IS NOT NULL AND update_seen_at IS NULL)::int AS updated_unseen,
       count(*) FILTER (WHERE review_status IN ${ACTIVE} AND reply_comment = '')::int AS unanswered,
       count(*) FILTER (WHERE review_status IN ${ACTIVE} AND star_rating <= $1)::int AS negative,
       count(*) FILTER (WHERE review_status IN ${ACTIVE} AND star_rating <= $1 AND reply_comment = '')::int AS negative_unanswered,
       count(*) FILTER (WHERE review_status = 'POTENTIALLY_REMOVED')::int AS potentially_removed,
       count(*) FILTER (WHERE review_status = 'REMOVAL_CONFIRMED')::int AS removed,
       count(*) FILTER (WHERE review_status = 'REMOVAL_CONFIRMED' AND alert_acknowledged_at IS NULL)::int AS removed_alerts,
       count(*) FILTER (WHERE review_status = 'RESTORED')::int AS restored
     FROM google_reviews WHERE ($2::int IS NULL OR location_id = $2)`,
    [pol.negativeMax, loc]
  );
  const { rows: st } = await query(
    `SELECT (SELECT count(*) FROM google_accounts WHERE status = 'connected')::int AS connected,
            (SELECT count(*) FROM google_accounts WHERE status = 'revoked')::int AS revoked,
            (SELECT count(*) FROM google_locations WHERE monitored AND ($1::int IS NULL OR id = $1))::int AS monitored,
            (SELECT max(last_sync_at) FROM google_locations WHERE monitored AND ($1::int IS NULL OR id = $1)) AS last_sync_at,
            (SELECT count(*) FROM google_locations WHERE monitored AND last_sync_status = 'failed' AND ($1::int IS NULL OR id = $1))::int AS failing`,
    [loc]
  );
  res.json({ ...rows[0], ...st[0], negativeMax: pol.negativeMax });
});

// ───────── review lists ─────────
const LIST_SELECT = `
  SELECT r.id, r.location_id, r.google_review_id, r.customer_name, r.customer_photo, r.is_anonymous, r.star_rating, r.review_comment,
         r.review_create_time, r.google_update_time, r.reply_comment, r.reply_update_time, r.first_seen_at, r.last_seen_at, r.review_status,
         r.first_missing_at, r.removal_confirmed_at, r.removal_verification_count, r.alert_acknowledged_at, r.restored_at,
         r.new_seen_at, r.updated_at, r.update_seen_at, r.initial_import,
         l.title AS location_title, l.maps_uri, l.review_uri,
         (SELECT max(e.created_at) FROM review_removal_events e WHERE e.review_id = r.id AND e.event_type = 'POTENTIALLY_REMOVED') AS removal_detected_at,
         (SELECT count(*)::int FROM google_review_history h WHERE h.review_id = r.id) AS versions,
         u.name AS acknowledged_by_name
  FROM google_reviews r JOIN google_locations l ON l.id = r.location_id LEFT JOIN users u ON u.id = r.acknowledged_by`;

function filters(req: Request, w: Where) {
  const q = req.query;
  if (q.location_id) w.add("r.location_id = ?", Number(q.location_id));
  if (q.rating) w.add("r.star_rating = ?", Number(q.rating));
  if (q.replied === "yes") w.add("r.reply_comment <> ''");
  if (q.replied === "no") w.add("r.reply_comment = ''");
  if (q.from) w.add("r.review_create_time >= ?::date", String(q.from));
  if (q.to) w.add("r.review_create_time < ?::date + 1", String(q.to));
  if (q.search) {
    const s = `%${String(q.search).trim()}%`;
    w.add("(r.customer_name ILIKE ? OR r.review_comment ILIKE ? OR r.reply_comment ILIKE ? OR r.google_review_id ILIKE ?)", s, s, s, s);
  }
}

reviewsRouter.get("/", async (req, res) => {
  const view = String(req.query.view ?? "all");
  const pol = await policy();
  const w = new Where();
  let order = "r.review_create_time DESC NULLS LAST, r.id DESC";
  if (view === "new") { w.add("NOT r.initial_import AND (r.new_seen_at IS NULL OR r.first_seen_at >= now() - interval '30 days')"); order = "(r.new_seen_at IS NULL) DESC, r.first_seen_at DESC"; }
  else if (view === "updated") { w.add("r.updated_at IS NOT NULL"); order = "(r.update_seen_at IS NULL) DESC, r.updated_at DESC"; }
  else if (view === "unanswered") w.add(`r.review_status IN ${ACTIVE} AND r.reply_comment = ''`);
  else if (view === "negative") { w.add(`r.review_status IN ${ACTIVE} AND r.star_rating <= ?`, pol.negativeMax); order = "(r.reply_comment = '') DESC, r.review_create_time DESC"; }
  if (req.query.status) w.add("r.review_status = ?", String(req.query.status));
  filters(req, w);
  const all = req.query.all === "1";
  const { page, pageSize, offset } = paging(req);
  const limit = all ? "LIMIT 10000" : `LIMIT ${pageSize} OFFSET ${offset}`;
  const [{ rows }, { rows: c }] = await Promise.all([
    query(`${LIST_SELECT} ${w.sql} ORDER BY ${order} ${limit}`, w.params),
    query(`SELECT count(*)::int AS n FROM google_reviews r ${w.sql}`, w.params),
  ]);
  res.json({ rows, total: c[0].n, page, pageSize, negativeMax: pol.negativeMax });
});

/** Mark the "new" or "updated" badge as seen (all, or the given ids). */
reviewsRouter.post("/seen", async (req, res) => {
  const b = parse(z.object({ view: z.enum(["new", "updated"]), ids: z.array(z.number().int()).optional() }), req.body);
  const ids = b.ids?.length ? b.ids : null;
  const r = b.view === "new"
    ? await query("UPDATE google_reviews SET new_seen_at = now() WHERE new_seen_at IS NULL AND ($1::int[] IS NULL OR id = ANY($1))", [ids])
    : await query("UPDATE google_reviews SET update_seen_at = now() WHERE updated_at IS NOT NULL AND update_seen_at IS NULL AND ($1::int[] IS NULL OR id = ANY($1))", [ids]);
  res.json({ marked: r.rowCount });
});

// ───────── removed reviews & alerts ─────────
reviewsRouter.get("/removed", async (req, res) => {
  const w = new Where();
  w.add("(r.review_status IN ('POTENTIALLY_REMOVED','REMOVAL_CONFIRMED') OR (r.review_status = 'RESTORED' AND r.removal_confirmed_at IS NOT NULL))");
  const st = String(req.query.status ?? "");
  if (st === "unacknowledged") w.add("r.review_status = 'REMOVAL_CONFIRMED' AND r.alert_acknowledged_at IS NULL");
  else if (st) w.add("r.review_status = ?", st);
  filters(req, w);
  const all = req.query.all === "1";
  const { page, pageSize, offset } = paging(req);
  const order = `(r.review_status = 'REMOVAL_CONFIRMED' AND r.alert_acknowledged_at IS NULL) DESC,
                 COALESCE(r.removal_confirmed_at, r.first_missing_at, r.restored_at) DESC NULLS LAST, r.id DESC`;
  const [{ rows }, { rows: c }, { rows: counts }] = await Promise.all([
    query(`${LIST_SELECT} ${w.sql} ORDER BY ${order} ${all ? "LIMIT 10000" : `LIMIT ${pageSize} OFFSET ${offset}`}`, w.params),
    query(`SELECT count(*)::int AS n FROM google_reviews r ${w.sql}`, w.params),
    query(`SELECT count(*) FILTER (WHERE review_status = 'POTENTIALLY_REMOVED')::int AS potentially,
                  count(*) FILTER (WHERE review_status = 'REMOVAL_CONFIRMED')::int AS confirmed,
                  count(*) FILTER (WHERE review_status = 'REMOVAL_CONFIRMED' AND alert_acknowledged_at IS NULL)::int AS unacknowledged,
                  count(*) FILTER (WHERE review_status = 'RESTORED' AND removal_confirmed_at IS NOT NULL)::int AS restored
           FROM google_reviews`),
  ]);
  res.json({ rows, total: c[0].n, page, pageSize, counts: counts[0] });
});

reviewsRouter.post("/removed/acknowledge-all", manage, async (req, res) => {
  const n = await tx(async (c) => {
    const { rows } = await c.query(
      `UPDATE google_reviews SET alert_acknowledged_at = now(), acknowledged_by = $1
       WHERE review_status = 'REMOVAL_CONFIRMED' AND alert_acknowledged_at IS NULL RETURNING id`, [req.user!.id]
    );
    for (const r of rows) await c.query("INSERT INTO review_removal_events (review_id, event_type, user_id) VALUES ($1,'ACKNOWLEDGED',$2)", [r.id, req.user!.id]);
    return rows.length;
  });
  res.json({ acknowledged: n });
});

reviewsRouter.post("/removed/:id/acknowledge", manage, async (req, res) => {
  const id = idParam(req);
  const note = parse(z.object({ note: z.string().trim().max(500).default("") }), req.body ?? {}).note;
  const done = await tx(async (c) => {
    const { rows } = await c.query("SELECT review_status, alert_acknowledged_at FROM google_reviews WHERE id = $1 FOR UPDATE", [id]);
    if (!rows[0]) throw new HttpError(404, "Review not found");
    if (rows[0].review_status !== "REMOVAL_CONFIRMED") throw new HttpError(400, "Only confirmed removals can be acknowledged");
    if (rows[0].alert_acknowledged_at) return false; // already acknowledged: nothing to do (no duplicate events)
    await c.query("UPDATE google_reviews SET alert_acknowledged_at = now(), acknowledged_by = $2 WHERE id = $1", [id, req.user!.id]);
    await c.query("INSERT INTO review_removal_events (review_id, event_type, user_id, note) VALUES ($1,'ACKNOWLEDGED',$2,$3)", [id, req.user!.id, note]);
    return true;
  });
  res.json({ acknowledged: done });
});

// ───────── one review (original text, versions, removal history) ─────────
async function reviewDetail(id: number) {
  const { rows } = await query(`${LIST_SELECT} WHERE r.id = $1`, [id]);
  if (!rows[0]) throw new HttpError(404, "Review not found");
  const [history, events] = await Promise.all([
    query("SELECT * FROM google_review_history WHERE review_id = $1 ORDER BY recorded_at DESC, id DESC", [id]),
    query(
      `SELECT e.*, u.name AS user_name, s.trigger, s.complete, s.fetched, s.google_total
       FROM review_removal_events e LEFT JOIN users u ON u.id = e.user_id LEFT JOIN google_sync_logs s ON s.id = e.sync_log_id
       WHERE e.review_id = $1 ORDER BY e.created_at, e.id`, [id]
    ),
  ]);
  return { ...rows[0], history: history.rows, events: events.rows };
}
reviewsRouter.get("/removed/:id", async (req, res) => res.json(await reviewDetail(idParam(req))));
reviewsRouter.get("/:id", async (req, res, next) => {
  if (!/^\d+$/.test(String(req.params.id))) return next(); // /summary, /analytics … are defined below
  res.json(await reviewDetail(idParam(req)));
});

reviewsRouter.post("/:id/reply", manage, async (req, res) => {
  const id = idParam(req);
  const { comment } = parse(z.object({ comment: z.string().trim().min(1, "Write a reply").max(4000) }), req.body);
  const { rows } = await query(
    `SELECT r.*, l.account_id, a.is_mock FROM google_reviews r JOIN google_locations l ON l.id = r.location_id JOIN google_accounts a ON a.id = l.account_id WHERE r.id = $1`, [id]
  );
  const r = rows[0];
  if (!r) throw new HttpError(404, "Review not found");
  if (!["ACTIVE", "RESTORED"].includes(r.review_status)) throw new HttpError(400, "This review is not visible on Google right now");
  await withToken(r.account_id, (t) => provider(r.is_mock).reply(t, r.google_review_name, comment));
  await query("INSERT INTO google_review_history (review_id, change_type, star_rating, review_comment, reply_comment, google_update_time) VALUES ($1,$2,$3,$4,$5,$6)",
    [id, r.reply_comment ? "reply_changed" : "reply_added", r.star_rating, r.review_comment, r.reply_comment, r.reply_update_time]);
  await query("UPDATE google_reviews SET reply_comment = $2, reply_update_time = now() WHERE id = $1", [id, comment]);
  res.json({ ok: true });
});

// ───────── analytics (all from the database) ─────────
reviewsRouter.get("/analytics", async (req, res) => {
  const months = Math.min(36, Math.max(1, Number(req.query.months) || 12));
  const loc = req.query.location_id ? Number(req.query.location_id) : null;
  const pol = await policy();
  const locSql = "($2::int IS NULL OR r.location_id = $2)";
  const [totals, ratingTrend, removalTrend, distribution, locations] = await Promise.all([
    query(
      `SELECT count(*) FILTER (WHERE review_status IN ${ACTIVE})::int AS active,
              round(avg(star_rating) FILTER (WHERE review_status IN ${ACTIVE}), 2)::float AS average,
              count(*) FILTER (WHERE NOT initial_import AND first_seen_at >= date_trunc('month', now()) - ($1 - 1) * interval '1 month')::int AS new,
              count(*) FILTER (WHERE updated_at >= date_trunc('month', now()) - ($1 - 1) * interval '1 month')::int AS updated,
              count(*) FILTER (WHERE review_status IN ${ACTIVE} AND reply_comment = '')::int AS unanswered,
              count(*) FILTER (WHERE review_status IN ${ACTIVE} AND star_rating <= $3)::int AS negative,
              count(*) FILTER (WHERE review_status = 'REMOVAL_CONFIRMED')::int AS removed,
              count(*) FILTER (WHERE review_status = 'POTENTIALLY_REMOVED')::int AS potentially_removed,
              count(*) FILTER (WHERE review_status = 'RESTORED')::int AS restored,
              round(100.0 * count(*) FILTER (WHERE review_status IN ${ACTIVE} AND reply_comment <> '') / NULLIF(count(*) FILTER (WHERE review_status IN ${ACTIVE}), 0))::int AS reply_rate
       FROM google_reviews r WHERE ${locSql}`, [months, loc, pol.negativeMax]
    ),
    query(
      `WITH m AS (SELECT generate_series(date_trunc('month', now()) - ($1 - 1) * interval '1 month', date_trunc('month', now()), interval '1 month') AS month)
       SELECT to_char(m.month, 'Mon YY') AS label, count(r.id)::int AS reviews, round(avg(r.star_rating), 2)::float AS average,
              count(r.id) FILTER (WHERE r.star_rating <= $3)::int AS negative
       FROM m LEFT JOIN google_reviews r ON date_trunc('month', r.review_create_time AT TIME ZONE 'Asia/Kolkata') = m.month AND ${locSql}
       GROUP BY m.month ORDER BY m.month`, [months, loc, pol.negativeMax]
    ),
    query(
      `WITH m AS (SELECT generate_series(date_trunc('month', now()) - ($1 - 1) * interval '1 month', date_trunc('month', now()), interval '1 month') AS month)
       SELECT to_char(m.month, 'Mon YY') AS label,
              count(e.id) FILTER (WHERE e.event_type = 'POTENTIALLY_REMOVED')::int AS detected,
              count(e.id) FILTER (WHERE e.event_type = 'REMOVAL_CONFIRMED')::int AS confirmed,
              count(e.id) FILTER (WHERE e.event_type = 'RESTORED')::int AS restored
       FROM m LEFT JOIN (review_removal_events e JOIN google_reviews r ON r.id = e.review_id AND ${locSql})
         ON date_trunc('month', e.created_at AT TIME ZONE 'Asia/Kolkata') = m.month
       GROUP BY m.month ORDER BY m.month`, [months, loc]
    ),
    query(`SELECT star_rating AS stars, count(*)::int AS n FROM google_reviews r WHERE review_status IN ${ACTIVE} AND ${locSql.replaceAll("$2", "$1")} GROUP BY 1 ORDER BY 1 DESC`, [loc]),
    query(
      `SELECT l.id, l.title, l.monitored, l.last_sync_at, l.last_sync_status, l.google_review_count, l.google_average_rating::float,
              count(r.id) FILTER (WHERE r.review_status IN ${ACTIVE})::int AS active,
              round(avg(r.star_rating) FILTER (WHERE r.review_status IN ${ACTIVE}), 2)::float AS average,
              count(r.id) FILTER (WHERE r.review_status IN ${ACTIVE} AND r.reply_comment = '')::int AS unanswered,
              count(r.id) FILTER (WHERE r.review_status IN ${ACTIVE} AND r.star_rating <= $1)::int AS negative,
              count(r.id) FILTER (WHERE r.review_status = 'REMOVAL_CONFIRMED')::int AS removed,
              count(r.id) FILTER (WHERE r.review_status = 'RESTORED')::int AS restored,
              count(r.id) FILTER (WHERE NOT r.initial_import AND r.first_seen_at >= now() - interval '30 days')::int AS new_30d
       FROM google_locations l LEFT JOIN google_reviews r ON r.location_id = l.id
       WHERE l.monitored OR EXISTS (SELECT 1 FROM google_reviews x WHERE x.location_id = l.id)
       GROUP BY l.id ORDER BY active DESC, l.title`, [pol.negativeMax]
    ),
  ]);
  res.json({ totals: totals.rows[0], ratingTrend: ratingTrend.rows, removalTrend: removalTrend.rows, distribution: distribution.rows, locations: locations.rows, months, negativeMax: pol.negativeMax });
});

// ───────── sync ─────────
reviewsRouter.get("/sync-logs", async (req, res) => {
  const w = new Where();
  if (req.query.location_id) w.add("s.location_id = ?", Number(req.query.location_id));
  if (req.query.status) w.add("s.status = ?", String(req.query.status));
  if (req.query.trigger) w.add("s.trigger = ?", String(req.query.trigger));
  const { page, pageSize, offset } = paging(req);
  const [{ rows }, { rows: c }] = await Promise.all([
    query(`SELECT s.*, l.title AS location_title FROM google_sync_logs s LEFT JOIN google_locations l ON l.id = s.location_id ${w.sql}
           ORDER BY s.started_at DESC, s.id DESC LIMIT ${pageSize} OFFSET ${offset}`, w.params),
    query(`SELECT count(*)::int AS n FROM google_sync_logs s ${w.sql}`, w.params),
  ]);
  res.json({ rows, total: c[0].n, page, pageSize });
});

reviewsRouter.post("/sync", manage, async (req, res) => {
  const { location_id } = parse(z.object({ location_id: z.number().int().optional() }), req.body ?? {});
  if (location_id) return void res.json({ results: [await syncLocation(location_id, "manual")] });
  const { rows } = await query("SELECT DISTINCT account_id FROM google_locations l JOIN google_accounts a ON a.id = l.account_id WHERE l.monitored AND a.status = 'connected'");
  if (!rows.length) throw new HttpError(400, "No monitored locations. Connect Google and pick locations under Business locations.");
  const results = [];
  for (const r of rows) results.push(...(await syncAccountNow(r.account_id, "manual")));
  res.json({ results });
});

// ───────── locations ─────────
reviewsRouter.get("/locations", async (_req, res) => {
  const { rows } = await query(
    `SELECT l.*, l.google_average_rating::float, a.email AS account_email, a.status AS account_status, a.is_mock,
            (SELECT count(*)::int FROM google_reviews r WHERE r.location_id = l.id AND r.review_status IN ${ACTIVE}) AS stored_reviews,
            (SELECT count(*)::int FROM google_reviews r WHERE r.location_id = l.id AND r.review_status = 'POTENTIALLY_REMOVED') AS verifying
     FROM google_locations l JOIN google_accounts a ON a.id = l.account_id ORDER BY l.monitored DESC, l.title`
  );
  res.json({ rows });
});

reviewsRouter.patch("/locations/:id", manage, async (req, res) => {
  const id = idParam(req);
  const { monitored } = parse(z.object({ monitored: z.boolean() }), req.body);
  const { rows } = await query("UPDATE google_locations SET monitored = $2, next_sync_at = CASE WHEN $2 THEN now() ELSE next_sync_at END WHERE id = $1 RETURNING *", [id, monitored]);
  if (!rows[0]) throw new HttpError(404, "Location not found");
  // First sync right away so the admin sees the reviews (it is also the baseline for removal detection).
  if (monitored) setImmediate(() => syncLocation(id, "manual").catch(() => undefined));
  res.json(rows[0]);
});

reviewsRouter.post("/locations/refresh", manage, async (_req, res) => {
  const { rows } = await query("SELECT id FROM google_accounts WHERE status = 'connected'");
  if (!rows.length) throw new HttpError(400, "Connect a Google account first");
  let n = 0;
  for (const a of rows) n += (await refreshLocations(a.id)).length;
  res.json({ locations: n });
});

// ───────── Google account + policy ─────────
reviewsRouter.get("/account", async (_req, res) => {
  const { rows } = await query(
    `SELECT a.id, a.email, a.display_name, a.status, a.is_mock, a.last_error, a.connected_at, a.disconnected_at, a.token_expires_at, a.scope,
            u.name AS connected_by_name,
            (SELECT count(*)::int FROM google_locations l WHERE l.account_id = a.id) AS locations,
            (SELECT count(*)::int FROM google_locations l WHERE l.account_id = a.id AND l.monitored) AS monitored
     FROM google_accounts a LEFT JOIN users u ON u.id = a.connected_by ORDER BY a.status = 'connected' DESC, a.connected_at DESC`
  );
  res.json({
    accounts: rows, configured: isConfigured(), mock: env.mock(), scheduler: env.schedulerOn(),
    pubsub: !!env.pubsubTopic() && !!env.pubsubToken(), redirectUri: env.redirectUri(), policy: await policy(), defaults: DEFAULT_POLICY,
  });
});

reviewsRouter.post("/account/connect", manage, async (req, res) => {
  res.json({ url: startConnect(req.user!.id, apiBase(req)) });
});

reviewsRouter.post("/account/:id/disconnect", manage, async (req, res) => {
  await disconnect(idParam(req));
  res.json({ ok: true });
});

reviewsRouter.put("/settings", manage, async (req, res) => {
  const p = parse(z.object({
    confirmAfter: z.number().int().min(1).max(10),
    minMinutesBetweenChecks: z.number().int().min(1).max(1440),
    syncMinutes: z.number().int().min(15).max(1440),
    negativeMax: z.number().int().min(1).max(4),
    maxMissingPercent: z.number().int().min(5).max(100),
    notifyNew: z.boolean(),
  }), req.body);
  await query("INSERT INTO settings (key, value) VALUES ('google_reviews', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [p]);
  res.json(p);
});

// ───────── development: fake Google controls (only with GOOGLE_REVIEWS_MOCK=1) ─────────
const mockOnly = (_req: Request, _res: unknown, next: () => void) => {
  if (!env.mock()) throw new HttpError(404, "Not found");
  next();
};
reviewsRouter.get("/mock", mockOnly, async (_req, res) => {
  const { rows } = await query("SELECT * FROM google_mock_reviews ORDER BY google_location_id, update_time DESC, id DESC");
  res.json({ state: await mockState(), locations: MOCK_LOCATIONS, reviews: rows });
});
reviewsRouter.post("/mock/state", mockOnly, manage, async (req, res) => {
  const s = parse(z.object({ fail: z.enum(["none", "error", "page_error", "partial", "revoked", "forbidden"]), pageSize: z.number().int().min(1).max(50).default(5) }), req.body);
  await query("INSERT INTO settings (key, value) VALUES ('google_mock', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [s]);
  res.json(s);
});
reviewsRouter.post("/mock/reviews", mockOnly, manage, async (req, res) => {
  const b = parse(z.object({
    google_location_id: z.string(), reviewer: z.string().trim().max(80).default(""), star_rating: z.number().int().min(1).max(5),
    comment: z.string().trim().max(2000).default(""), reply: z.string().trim().max(2000).default(""), days_ago: z.number().int().min(0).max(3650).default(0),
  }), req.body);
  const { rows } = await query(
    `INSERT INTO google_mock_reviews (google_location_id, review_id, reviewer, star_rating, comment, reply, create_time, update_time, reply_time)
     VALUES ($1, 'mock-' || substr(md5(random()::text), 1, 12), $2, $3, $4, $5, now() - ($6 || ' days')::interval, now() - ($6 || ' days')::interval,
             CASE WHEN $5 <> '' THEN now() END) RETURNING *`,
    [b.google_location_id, b.reviewer, b.star_rating, b.comment, b.reply, String(b.days_ago)]
  );
  res.status(201).json(rows[0]);
});
reviewsRouter.patch("/mock/reviews/:id", mockOnly, manage, async (req, res) => {
  const b = parse(z.object({ visible: z.boolean().optional(), star_rating: z.number().int().min(1).max(5).optional(), comment: z.string().optional(), reply: z.string().optional() }), req.body);
  const { rows } = await query(
    `UPDATE google_mock_reviews SET visible = COALESCE($2, visible), star_rating = COALESCE($3, star_rating), comment = COALESCE($4, comment),
       reply = COALESCE($5, reply), reply_time = CASE WHEN $5 IS NOT NULL THEN now() ELSE reply_time END,
       update_time = CASE WHEN $3 IS NOT NULL OR $4 IS NOT NULL THEN now() ELSE update_time END
     WHERE id = $1 RETURNING *`,
    [idParam(req), b.visible ?? null, b.star_rating ?? null, b.comment ?? null, b.reply ?? null]
  );
  if (!rows[0]) throw new HttpError(404, "Not found");
  res.json(rows[0]);
});
reviewsRouter.post("/mock/seed", mockOnly, manage, async (_req, res) => {
  const sample: [string, number, string, string, number][] = [
    ["Ravi Kumar", 5, "Screen replaced in 2 hours, works like new. Very honest pricing.", "Thank you Ravi!", 40],
    ["Priya S", 4, "Good service, battery replacement took a day longer than promised.", "", 32],
    ["Anil", 1, "Phone came back with a scratch on the back panel.", "", 25],
    ["Meera Nair", 5, "Data recovered from a water-damaged phone. Lifesaver!", "", 18],
    ["", 3, "", "", 12],
    ["Kiran", 2, "Had to visit twice for the same charging issue.", "", 9],
    ["Sneha R", 5, "Quick diagnosis and fair price.", "Thanks Sneha!", 5],
    ["Mohammed Faiz", 4, "Friendly staff, will come again.", "", 2],
  ];
  let n = 0;
  for (const loc of MOCK_LOCATIONS) {
    for (const [who, stars, text, reply, days] of sample) {
      await query(
        `INSERT INTO google_mock_reviews (google_location_id, review_id, reviewer, star_rating, comment, reply, create_time, update_time, reply_time)
         VALUES ($1, 'mock-' || substr(md5(random()::text), 1, 12), $2, $3, $4, $5, now() - ($6 || ' days')::interval, now() - ($6 || ' days')::interval,
                 CASE WHEN $5 <> '' THEN now() - ($6 || ' days')::interval END)`,
        [loc.name, who, stars, text, reply, String(days + (loc === MOCK_LOCATIONS[1] ? 3 : 0))]
      );
      n++;
    }
  }
  res.json({ added: n });
});

// ═════════ public endpoints: OAuth callback + Pub/Sub push (no admin login; mounted at /api/public/google-reviews) ═════════
export const reviewsPublicRouter = Router();

reviewsPublicRouter.get("/oauth/callback", async (req, res) => {
  const back = `${env.webUrl()}/google-reviews/settings`;
  if (req.query.error) return void res.redirect(`${back}?error=${encodeURIComponent(String(req.query.error_description ?? req.query.error))}`);
  try {
    const r = await finishConnect(String(req.query.code ?? ""), String(req.query.state ?? ""));
    res.redirect(`${back}?connected=${r.locations}`);
  } catch (e) {
    res.redirect(`${back}?error=${encodeURIComponent((e as Error).message)}`);
  }
});

reviewsPublicRouter.post("/pubsub", async (req, res) => {
  await handlePubsub(req);
  res.status(204).end(); // 2xx tells Pub/Sub the message is handled
});
