/** npm run user:create -- "Name" email@example.com "password" [super_admin|admin|staff|sales] */
import bcrypt from "bcryptjs";
import { pool } from "../src/db.js";

const [name, email, password, roleKey = "super_admin"] = process.argv.slice(2);
if (!name || !email || !password || password.length < 8) {
  console.error('Usage: npm run user:create -- "Name" email@example.com "password (8+ chars)" [super_admin|admin|staff|sales]');
  process.exit(1);
}
const role = (await pool.query("SELECT id, name FROM roles WHERE key = $1 OR lower(name) = lower($1)", [roleKey])).rows[0];
if (!role) {
  console.error(`✖ No role "${roleKey}". Run npm run db:schema first, or use super_admin, admin, staff or sales.`);
  process.exit(1);
}
await pool.query(
  `INSERT INTO users (name, email, password_hash, role_id) VALUES ($1, lower($2), $3, $4)
   ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name, password_hash = EXCLUDED.password_hash, role_id = EXCLUDED.role_id, is_active = true`,
  [name, email, await bcrypt.hash(password, 10), role.id]
);
console.log(`✔ User ${email} saved (${role.name})`);
await pool.end();
