import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { env } from "./env.js";

export const CSRF_COOKIE = "ch_csrf";
export const CSRF_HEADER = "x-csrf-token";
export const CSRF_MODES = ["loopback-dev", "remote-secure"] as const;
export type CsrfMode = (typeof CSRF_MODES)[number];

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function csrfMode(): CsrfMode {
  return env.remoteSecurityMode;
}

export function createCsrfToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function setCsrfCookie(res: Response, token: string): void {
  res.cookie(CSRF_COOKIE, token, {
    httpOnly: false,
    sameSite: "lax",
    secure: csrfMode() === "remote-secure",
    maxAge: env.sessionTtlMs,
    path: "/",
  });
}

function isMutating(method: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
}

function originMatches(req: Request): boolean {
  const origin = String(req.headers.origin ?? "").trim();
  if (!origin) return true;
  const host = String(req.headers.host ?? "").trim();
  if (!host) return false;
  try {
    const expected = `${req.protocol}://${host}`;
    return new URL(origin).origin === expected;
  } catch {
    return false;
  }
}

/**
 * Remote-secure CSRF boundary. Bearer-authenticated agent endpoints and
 * requests without a session cookie are outside the browser-cookie boundary.
 * loopback-dev intentionally remains compatible with the existing local API.
 */
export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  if (csrfMode() !== "remote-secure" || !isMutating(req.method)) {
    next();
    return;
  }
  if (req.headers.authorization?.toString().startsWith("Bearer ")) {
    next();
    return;
  }
  const session = req.cookies?.ch_session;
  if (!session) {
    next();
    return;
  }
  if (!originMatches(req)) {
    res.status(403).json({ error: "csrf origin rejected", code: "csrf_origin_rejected" });
    return;
  }
  const cookieToken = String(req.cookies?.[CSRF_COOKIE] ?? "");
  const headerToken = String(req.headers[CSRF_HEADER] ?? "");
  if (!safeEqual(cookieToken, headerToken)) {
    res.status(403).json({ error: "csrf token required", code: "csrf_token_invalid" });
    return;
  }
  next();
}
