import type pg from "pg";
import { pool } from "./db.js";
import type { Permission } from "./permissions.js";

type Db = Pick<pg.PoolClient, "query">;
export interface Note { title: string; body?: string; link?: string }

/** In-app notifications (the bell). */
export async function notifyUsers(userIds: (number | null | undefined)[], n: Note, db: Db = pool) {
  const ids = [...new Set(userIds.filter((x): x is number => !!x))];
  for (const id of ids) {
    await db.query("INSERT INTO notifications (user_id, title, body, link) VALUES ($1,$2,$3,$4)", [id, n.title, n.body ?? "", n.link ?? ""]);
  }
}

/** Notify every active user whose role has the permission (e.g. everyone who prepares quotations). */
export async function notifyPermission(perm: Permission, n: Note, opts: { except?: number; db?: Db } = {}) {
  const db = opts.db ?? pool;
  const { rows } = await db.query(
    `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
     WHERE u.is_active AND ($1 = ANY(r.permissions) OR '*' = ANY(r.permissions)) AND u.id IS DISTINCT FROM $2`,
    [perm, opts.except ?? null]
  );
  await notifyUsers(rows.map((r) => r.id), n, db);
}

export async function leadEvent(db: Db, leadId: number, type: string, message: string, actor: { id?: number | null; name: string }) {
  await db.query("INSERT INTO lead_events (lead_id, type, message, actor, user_id) VALUES ($1,$2,$3,$4,$5)", [
    leadId, type, message, actor.name, actor.id ?? null,
  ]);
}
