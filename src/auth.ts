import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { query } from "./db.js";
import { HttpError, parse } from "./lib.js";
import { has, type Permission } from "./permissions.js";

const SECRET = process.env.JWT_SECRET ?? "";
if (!SECRET || SECRET.length < 12) console.warn("⚠ JWT_SECRET is missing or short — set a long random value in .env");

export interface AuthUser {
  id: number;
  name: string;
  email: string;
  phone: string;
  role: { id: number; key: string; name: string } | null;
  permissions: string[];
}
declare global {
  namespace Express { interface Request { user?: AuthUser } }
}

// Users are re-read from the database (briefly cached) so role changes and
// deactivation take effect without the person having to sign out.
const cache = new Map<number, { user: AuthUser | null; at: number }>();
export const forgetUser = (id?: number) => (id ? cache.delete(id) : cache.clear());

async function loadUser(id: number): Promise<AuthUser | null> {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < 15_000) return hit.user;
  const { rows } = await query(
    `SELECT u.id, u.name, u.email, u.phone, u.is_active, r.id AS role_id, r.key AS role_key, r.name AS role_name, r.permissions
     FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = $1`,
    [id]
  );
  const u = rows[0];
  const user: AuthUser | null = u && u.is_active
    ? {
        id: u.id, name: u.name, email: u.email, phone: u.phone,
        role: u.role_id ? { id: u.role_id, key: u.role_key, name: u.role_name } : null,
        permissions: u.permissions ?? [],
      }
    : null;
  cache.set(id, { user, at: Date.now() });
  return user;
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer /, "");
  if (!token) throw new HttpError(401, "Not signed in");
  let id: number;
  try {
    id = (jwt.verify(token, SECRET) as { id: number }).id;
  } catch {
    throw new HttpError(401, "Session expired, please sign in again");
  }
  const user = await loadUser(id);
  if (!user) throw new HttpError(401, "This account is disabled");
  req.user = user;
  next();
}

export const can = (req: Request, p: Permission) => has(req.user?.permissions, p);

/** Allow the request if the user has ANY of the listed permissions. */
export const need = (...perms: Permission[]) => (req: Request, _res: Response, next: NextFunction) => {
  if (!perms.some((p) => can(req, p))) throw new HttpError(403, "You don't have permission to do this");
  next();
};

/** Guard a whole router by HTTP method: GET → view, POST/PUT → manage, DELETE → del (falls back to manage). */
export const guard = (p: { view?: Permission | Permission[]; manage: Permission | Permission[]; del?: Permission | Permission[] }) =>
  (req: Request, _res: Response, next: NextFunction) => {
    const list = (x?: Permission | Permission[]) => (x === undefined ? [] : Array.isArray(x) ? x : [x]);
    const required = req.method === "GET" ? (p.view === undefined ? null : list(p.view))
      : req.method === "DELETE" ? list(p.del ?? p.manage) : list(p.manage);
    if (required && !required.some((x) => can(req, x))) throw new HttpError(403, "You don't have permission to do this");
    next();
  };

/** Accepts bcrypt hashes and legacy "md5:<hex>" hashes from the PHP app. */
async function checkPassword(password: string, hash: string) {
  if (hash.startsWith("md5:")) return createHash("md5").update(password).digest("hex") === hash.slice(4);
  return bcrypt.compare(password, hash);
}

export const authRouter = Router();

authRouter.post("/login", async (req, res) => {
  const { email, password } = parse(z.object({ email: z.string().trim().toLowerCase(), password: z.string().min(1) }), req.body);
  const { rows } = await query("SELECT id, password_hash, is_active, role_id FROM users WHERE email = $1", [email]);
  const u = rows[0];
  if (!u || !(await checkPassword(password, u.password_hash))) throw new HttpError(401, "Wrong email or password");
  if (!u.is_active) throw new HttpError(403, "This account is disabled. Ask your admin to turn it back on.");
  if (!u.role_id) throw new HttpError(403, "This account has no role yet. Ask your admin to assign one.");
  if (u.password_hash.startsWith("md5:")) {
    // Upgrade the legacy MD5 hash to bcrypt now that we know the password.
    await query("UPDATE users SET password_hash = $1 WHERE id = $2", [await bcrypt.hash(password, 10), u.id]);
  }
  forgetUser(u.id);
  const user = await loadUser(u.id);
  res.json({ token: jwt.sign({ id: u.id }, SECRET, { expiresIn: "12h" }), user });
});

authRouter.get("/me", requireAuth, (req, res) => res.json(req.user));

authRouter.post("/change-password", requireAuth, async (req, res) => {
  const { current, next } = parse(z.object({ current: z.string(), next: z.string().min(8, "at least 8 characters") }), req.body);
  const { rows } = await query("SELECT password_hash FROM users WHERE id = $1", [req.user!.id]);
  if (!rows[0] || !(await checkPassword(current, rows[0].password_hash))) throw new HttpError(400, "Current password is wrong");
  await query("UPDATE users SET password_hash = $1 WHERE id = $2", [await bcrypt.hash(next, 10), req.user!.id]);
  res.json({ ok: true });
});
