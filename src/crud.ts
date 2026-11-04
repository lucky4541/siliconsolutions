import { Router } from "express";
import type { z } from "zod";
import { query } from "./db.js";
import { HttpError, Where, idParam, paging, parse, updateSet } from "./lib.js";

interface CrudOptions<S extends z.ZodObject<any>> {
  table: string;
  schema: S;
  /** columns matched by ?search= (ILIKE) */
  searchCols?: string[];
  /** exact-match filters from the query string, e.g. { brand_id: "int" } */
  filters?: Record<string, "int" | "text">;
  orderBy?: string;
  /** SELECT expression; defaults to t.* */
  select?: string;
  joins?: string;
  touchUpdatedAt?: boolean;
}

/** List (paginated + search), get, create, update, delete for a simple table. */
export function crudRouter<S extends z.ZodObject<any>>(o: CrudOptions<S>) {
  const r = Router();
  const select = o.select ?? "t.*";

  r.get("/", async (req, res) => {
    const w = new Where();
    const search = String(req.query.search ?? "").trim();
    if (search && o.searchCols?.length) {
      w.add(`(${o.searchCols.map((c) => `${c}::text ILIKE ?`).join(" OR ")})`, ...o.searchCols.map(() => `%${search}%`));
    }
    for (const [key, type] of Object.entries(o.filters ?? {})) {
      const v = req.query[key];
      if (v !== undefined && v !== "") w.add(`t.${key} = ?`, type === "int" ? Number(v) : String(v));
    }
    const all = req.query.all === "1";
    const { page, pageSize, offset } = paging(req);
    const base = `FROM ${o.table} t ${o.joins ?? ""} ${w.sql}`;
    const [{ rows }, count] = await Promise.all([
      query(`SELECT ${select} ${base} ORDER BY ${o.orderBy ?? "t.id DESC"} ${all ? "" : `LIMIT ${pageSize} OFFSET ${offset}`}`, w.params),
      query(`SELECT count(*) AS n ${base}`, w.params),
    ]);
    res.json({ rows, total: count.rows[0].n, page, pageSize: all ? count.rows[0].n : pageSize });
  });

  r.get("/:id", async (req, res) => {
    const { rows } = await query(`SELECT ${select} FROM ${o.table} t ${o.joins ?? ""} WHERE t.id = $1`, [idParam(req)]);
    if (!rows[0]) throw new HttpError(404, "Not found");
    res.json(rows[0]);
  });

  r.post("/", async (req, res) => {
    const data = parse(o.schema, req.body) as Record<string, unknown>;
    const keys = Object.keys(data);
    const { rows } = await query(
      `INSERT INTO ${o.table} (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`,
      keys.map((k) => data[k])
    );
    res.status(201).json(rows[0]);
  });

  r.put("/:id", async (req, res) => {
    const parsed = parse(o.schema.partial(), req.body) as Record<string, unknown>;
    // Partial update: keep only fields that were sent (zod would otherwise fill in defaults).
    const sent = new Set(Object.keys(req.body ?? {}));
    const data = Object.fromEntries(Object.entries(parsed).filter(([k]) => sent.has(k)));
    if (!Object.keys(data).length) throw new HttpError(400, "Nothing to update");
    const { set, values } = updateSet(data, 2);
    const { rows } = await query(
      `UPDATE ${o.table} SET ${set}${o.touchUpdatedAt ? ", updated_at = now()" : ""} WHERE id = $1 RETURNING *`,
      [idParam(req), ...values]
    );
    if (!rows[0]) throw new HttpError(404, "Not found");
    res.json(rows[0]);
  });

  r.delete("/:id", async (req, res) => {
    const { rowCount } = await query(`DELETE FROM ${o.table} WHERE id = $1`, [idParam(req)]);
    if (!rowCount) throw new HttpError(404, "Not found");
    res.json({ ok: true });
  });

  return r;
}
