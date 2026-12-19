import {
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import { promisify } from "node:util";
import { db, audit, transaction } from "./db";
import type { AdminUser } from "./types";
const scrypt = promisify(scryptCallback);
export const SESSION_COOKIE = "oravella_admin";
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export async function hashPassword(password: string) {
  if (password.length < 12 || password.length > 128)
    throw new HttpError(400, "Use a password between 12 and 128 characters.");
  const salt = randomBytes(16).toString("hex");
  const hash = (await scrypt(password, salt, 64)) as Buffer;
  return `${salt}:${hash.toString("hex")}`;
}
export async function verifyPassword(password: string, stored: string) {
  const [salt, hex] = stored.split(":");
  const actual = (await scrypt(password.slice(0, 128), salt, 64)) as Buffer;
  const expected = Buffer.from(hex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
export async function createAdmin(
  email: string,
  name: string,
  password: string,
  role: "owner" | "editor" = "owner",
) {
  const hash = await hashPassword(password);
  const id = randomUUID();
  await db()
    .prepare(
      "INSERT INTO users (id,email,name,password_hash,role) VALUES (?,?,?,?,?)",
    )
    .run(id, email.toLowerCase().trim(), name, hash, role);
  return { id, email: email.toLowerCase().trim(), name, role };
}
export async function rateLimit(key: string, max: number, windowMs: number) {
  await transaction(async () => {
    const now = Date.now();
    await db().prepare("DELETE FROM rate_limits WHERE reset_at < ?").run(now);
    const record = (await db()
      .prepare("SELECT count FROM rate_limits WHERE `key`=?")
      .get(key)) as { count: number } | undefined;
    if (record && record.count >= max)
      throw new HttpError(429, "Too many attempts. Please try again later.");
    await db()
      .prepare(
        "INSERT INTO rate_limits (`key`,count,reset_at) VALUES (?,1,?) ON DUPLICATE KEY UPDATE count=count+1",
      )
      .run(key, now + windowMs);
  });
}
export async function session(request: Request) {
  const token = request.headers
    .get("cookie")
    ?.split(";")
    .map((x) => x.trim())
    .find((x) => x.startsWith(`${SESSION_COOKIE}=`))
    ?.slice(SESSION_COOKIE.length + 1);
  if (!token) return null;
  const row = (await db()
    .prepare(
      "SELECT u.id,u.email,u.name,u.role,s.csrf,s.token_hash FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?",
    )
    .get(digest(token), Date.now())) as
    (AdminUser & { csrf: string; token_hash: string }) | undefined;
  return row ?? null;
}
export async function requireAdmin(request: Request, owner = false) {
  const user = await session(request);
  if (!user) throw new HttpError(401, "Please sign in to continue.");
  if (owner && user.role !== "owner")
    throw new HttpError(403, "Only owners can manage administrator accounts.");
  if (!["GET", "HEAD"].includes(request.method)) {
    checkOrigin(request);
    if (request.headers.get("x-csrf-token") !== user.csrf)
      throw new HttpError(
        403,
        "Your session has changed. Reload and try again.",
      );
  }
  return user;
}
const marlyHost = "marly-ocreate-demetria.ngrok-free.dev";
function isMarlyPreview(request: Request) {
  const host = request.headers.get("host");
  return process.env.NODE_ENV !== "production" &&
    (host === marlyHost ||
      (host === "127.0.0.1:4000" && request.headers.get("x-salon-preview-host") === marlyHost));
}

export function checkOrigin(request: Request) {
  const origin = request.headers.get("origin");
  const expected = process.env.CMS_ORIGIN || new URL(request.url).origin;
  if (origin === expected) return;

  // Vite may use its next port when another local preview is already running.
  // Only permit these loopback aliases in development; production stays exact.
  if (origin && process.env.NODE_ENV !== "production") {
    try {
      const configured = new URL(expected);
      const incoming = new URL(origin);
      const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
      const ports = new Set(["5173", "5174", "5184", configured.port]);
      if (loopback.has(configured.hostname) && isMarlyPreview(request) &&
          origin === "https://" + marlyHost) return;
      if (
        origin === incoming.origin &&
        configured.protocol === "http:" &&
        incoming.protocol === "http:" &&
        loopback.has(configured.hostname) &&
        loopback.has(incoming.hostname) &&
        ports.has(incoming.port)
      )
        return;
    } catch {
      // Malformed and opaque origins are never trusted.
    }
  }
  throw new HttpError(403, "Request origin is not allowed.");
}
export function cookie(request: Request, token: string, maxAge = 60 * 60 * 12) {
  const secure = isMarlyPreview(request) ||
    new URL(process.env.CMS_ORIGIN || request.url).protocol === "https:" ||
    process.env.NODE_ENV === "production";
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}
export async function startSession(id: string) {
  const token = randomBytes(32).toString("hex"),
    csrf = randomBytes(32).toString("hex");
  await db().prepare("DELETE FROM sessions WHERE expires_at<?").run(Date.now());
  await db()
    .prepare(
      "INSERT INTO sessions (token_hash,user_id,csrf,expires_at) VALUES (?,?,?,?)",
    )
    .run(digest(token), id, csrf, Date.now() + 12 * 60 * 60 * 1000);
  await audit(id, "Signed in", "admin");
  return { token, csrf };
}
