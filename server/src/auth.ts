import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Request, Response, NextFunction } from "express";
import { ensureLocalOwnerUser, findUserById, findUserByName, passwordHashOf, type Role, type User } from "./db.js";
import { env, loadSecret } from "./env.js";
import { isLocalOwnerMode, validateLocalBrowserBoundary } from "./localOwner.js";

const COOKIE_NAME = "ch_session";
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const secret = loadSecret();

export interface SessionPayload {
  uid: string;
  exp: number;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, salt, expected] = parts;
  const hash = crypto.scryptSync(password, Buffer.from(salt!, "base64url"), 32, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: 64 * 1024 * 1024,
  });
  const want = Buffer.from(expected!, "base64url");
  return hash.length === want.length && crypto.timingSafeEqual(hash, want);
}

function sign(value: string): string {
  return crypto.createHmac("sha256", secret).update(value).digest("base64url");
}

export function createSessionToken(userId: string): string {
  const payload: SessionPayload = { uid: userId, exp: Date.now() + env.sessionTtlMs };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.${sign(body)}`;
}

export function readSessionToken(token: string | undefined): SessionPayload | null {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  if (sign(body) !== mac) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SessionPayload;
    if (!payload.uid || !Number.isFinite(payload.exp) || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function setSessionCookie(res: Response, userId: string): void {
  const token = createSessionToken(userId);
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: false,
    maxAge: env.sessionTtlMs,
    path: "/",
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(COOKIE_NAME, { path: "/" });
}

export interface AuthenticatedRequest extends Request {
  user?: User;
}

export function extractSessionCookie(
  req: IncomingMessage & { cookies?: Record<string, string> },
): string | undefined {
  const parsed = req.cookies?.[COOKIE_NAME];
  if (parsed) return parsed;
  const header = String(req.headers.cookie ?? "");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === COOKIE_NAME) {
      return part.slice(separator + 1).trim();
    }
  }
  return undefined;
}

export function resolveRequestUser(
  req: IncomingMessage & { cookies?: Record<string, string> },
): User | null {
  const payload = readSessionToken(extractSessionCookie(req));
  if (payload) {
    return findUserById(payload.uid);
  }
  if (isLocalOwnerMode()) {
    if (!validateLocalBrowserBoundary(req.headers).ok) return null;
    return ensureLocalOwnerUser();
  }
  return null;
}

export function maybeRefreshSessionCookie(req: Request, res: Response): void {
  if (isLocalOwnerMode()) return;
  const payload = readSessionToken(extractSessionCookie(req));
  if (!payload) return;
  const remainingMs = payload.exp - Date.now();
  if (remainingMs > 0 && remainingMs < env.sessionTtlMs / 2) {
    setSessionCookie(res, payload.uid);
  }
}

export function currentUser(req: Request): User | null {
  return resolveRequestUser(req);
}

export function requireUser(req: Request, res: Response, next: NextFunction): void {
  const user = currentUser(req);
  if (!user) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  (req as AuthenticatedRequest).user = user;
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const user = currentUser(req);
  if (!user) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  if (user.role !== "admin") {
    res.status(403).json({ error: "admin required" });
    return;
  }
  (req as AuthenticatedRequest).user = user;
  next();
}

export function authenticate(username: string, password: string): User | null {
  const stored = passwordHashOf(username);
  if (!stored) return null;
  if (!verifyPassword(password, stored)) return null;
  return findUserByName(username);
}

export function isAdmin(user: User): boolean {
  return user.role === "admin";
}

export function roleOf(value: unknown): Role {
  return value === "admin" ? "admin" : "member";
}
