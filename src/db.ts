// import pg from "pg";
// import "dotenv/config";

// // Return numeric columns as JS numbers and dates as plain strings.
// pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v))); // numeric
// pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));   // bigint (count)
// pg.types.setTypeParser(1082, (v) => v);                               // date -> 'YYYY-MM-DD'

// if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set (see .env.example)");

// export const pool = new pg.Pool({
//   connectionString: process.env.DATABASE_URL,
//   ssl: /sslmode=require|neon\.tech/.test(process.env.DATABASE_URL) ? { rejectUnauthorized: false } : undefined,
//   max: 10,
// });

// export const query = <T extends pg.QueryResultRow = any>(text: string, params?: unknown[]) =>
//   pool.query<T>(text, params);

// /** Run fn inside a transaction. */
// export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
//   const client = await pool.connect();
//   try {
//     await client.query("BEGIN");
//     const result = await fn(client);
//     await client.query("COMMIT");
//     return result;
//   } catch (e) {
//     await client.query("ROLLBACK");
//     throw e;
//   } finally {
//     client.release();
//   }
// }


import pg from "pg";
import "dotenv/config";

// Return numeric columns as JS numbers and dates as plain strings.
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v))); // numeric
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));   // bigint
pg.types.setTypeParser(1082, (v) => v);                               // date

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is not set (see .env.example)");
}

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,

  // AWS RDS SSL configuration
  ssl: {
    rejectUnauthorized: false
  },

  max: 10,
});

export const query = <T extends pg.QueryResultRow = any>(
  text: string,
  params?: unknown[]
) => pool.query<T>(text, params);

/** Run fn inside a transaction. */
export async function tx<T>(
  fn: (c: pg.PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

