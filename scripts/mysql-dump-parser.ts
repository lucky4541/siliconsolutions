import { readFileSync } from "node:fs";

export type Row = Record<string, string | number | null>;

/**
 * Parses the INSERT statements of a phpMyAdmin / mysqldump file into rows.
 * Handles quoted strings with backslash escapes, doubled quotes, NULL and numbers.
 */
export function parseMysqlDump(path: string): Map<string, Row[]> {
  const sql = readFileSync(path, "utf8");
  const tables = new Map<string, Row[]>();
  const header = /INSERT INTO `([^`]+)` \(([^)]*)\) VALUES\s*/g;
  let m: RegExpExecArray | null;

  while ((m = header.exec(sql))) {
    const table = m[1];
    const cols = m[2].split(",").map((c) => c.trim().replace(/`/g, ""));
    let i = header.lastIndex;
    const rows = tables.get(table) ?? [];

    // Parse "(...), (...), ...;"
    while (i < sql.length) {
      while (/\s|,/.test(sql[i])) i++;
      if (sql[i] === ";") { i++; break; }
      if (sql[i] !== "(") throw new Error(`Unexpected '${sql[i]}' at ${i} in ${table}`);
      i++;
      const values: (string | number | null)[] = [];
      while (true) {
        while (sql[i] === " " || sql[i] === "\n" || sql[i] === "\r" || sql[i] === "\t") i++;
        if (sql[i] === "'") {
          i++;
          let s = "";
          while (true) {
            const ch = sql[i];
            if (ch === "\\") {
              const n = sql[i + 1];
              s += n === "n" ? "\n" : n === "r" ? "\r" : n === "t" ? "\t" : n === "0" ? "\0" : n === "Z" ? "\x1a" : n;
              i += 2;
            } else if (ch === "'") {
              if (sql[i + 1] === "'") { s += "'"; i += 2; }
              else { i++; break; }
            } else { s += ch; i++; }
          }
          values.push(s);
        } else {
          let j = i;
          while (sql[j] !== "," && sql[j] !== ")") j++;
          const raw = sql.slice(i, j).trim();
          values.push(raw.toUpperCase() === "NULL" ? null : Number(raw));
          i = j;
        }
        while (sql[i] === " ") i++;
        if (sql[i] === ",") { i++; continue; }
        if (sql[i] === ")") { i++; break; }
        throw new Error(`Bad tuple in ${table} at ${i}`);
      }
      const row: Row = {};
      cols.forEach((c, k) => (row[c] = values[k]));
      rows.push(row);
    }
    tables.set(table, rows);
    header.lastIndex = i;
  }
  return tables;
}
