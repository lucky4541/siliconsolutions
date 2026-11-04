import type pg from "pg";
import { HttpError } from "./lib.js";

export type ItemKind = "spare" | "product";
export const KIND_TABLE: Record<ItemKind, "spare_parts" | "products"> = { spare: "spare_parts", product: "products" };

export interface MoveRef {
  movement: "OPENING" | "PURCHASE" | "PURCHASE_REVERSAL" | "JOB_ISSUE" | "JOB_RETURN" | "INVOICE" | "INVOICE_REVERSAL" | "ADJUSTMENT"
    | "PURCHASE_RETURN" | "MATERIAL_OUT" | "OUT_CANCELLED";
  refType?: "purchase" | "jobsheet" | "service_invoice" | "sales_invoice" | "adjustment" | "stock_out" | "";
  refId?: number | null;
  refNo?: string;
  remarks?: string;
  userId?: number | null;
  unitCost?: number | null;
  /** refuse to go below zero (default: allowed, like the old app, so billing never gets stuck) */
  noNegative?: boolean;
}

/**
 * The one place stock changes. Locks the item, updates quantity and writes a ledger row
 * with stock before and after. Returns the new quantity.
 */
export async function moveStock(c: Pick<pg.PoolClient, "query">, kind: ItemKind, itemId: number, delta: number, ref: MoveRef) {
  if (!delta) return null;
  const table = KIND_TABLE[kind];
  const cur = (await c.query(`SELECT id, name, quantity FROM ${table} WHERE id = $1 FOR UPDATE`, [itemId])).rows[0];
  if (!cur) return null; // item was deleted: nothing to move
  const before = Number(cur.quantity);
  const after = before + delta;
  if (ref.noNegative && after < 0) {
    throw new HttpError(409, `Not enough stock for "${cur.name}". Available: ${before}, needed: ${-delta}.`);
  }
  await c.query(`UPDATE ${table} SET quantity = $2, updated_at = now() WHERE id = $1`, [itemId, after]);
  await c.query(
    `INSERT INTO stock_movements (item_kind, item_id, movement, qty, before_qty, after_qty, unit_cost, ref_type, ref_id, ref_no, remarks, user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [kind, itemId, ref.movement, delta, before, after, ref.unitCost ?? null, ref.refType ?? "", ref.refId ?? null, ref.refNo ?? "", ref.remarks ?? "", ref.userId ?? null]
  );
  return after;
}

/** Weighted average cost after buying `qty` at `cost` on top of `oldQty` at `oldAvg`. */
export function newAverage(oldQty: number, oldAvg: number | null, qty: number, cost: number) {
  const base = Math.max(oldQty, 0);
  if (base === 0 || oldAvg == null) return cost;
  return Math.round(((base * oldAvg + qty * cost) / (base + qty)) * 100) / 100;
}

/** Average cost after taking a purchase back out. */
export function removeFromAverage(curQty: number, curAvg: number | null, qty: number, cost: number) {
  const rest = curQty - qty;
  if (rest <= 0 || curAvg == null) return curAvg;
  return Math.max(0, Math.round(((curQty * curAvg - qty * cost) / rest) * 100) / 100);
}
