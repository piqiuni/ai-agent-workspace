import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { env } from "./env.js";
import {
  effectiveRemoteSecurityMode,
  REMOTE_SECURITY_MODES,
  type RemoteSecurityMode,
} from "./remoteSecurity.js";

export const CSRF_COOKIE = "ch_csrf";
export const CSRF_HEADER = "x-csrf-token";
export const CSRF_MODES = REMOTE_SECURITY_MODES;
export type CsrfMode = RemoteSecurityMode;

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function forwardedProtocol(req: Request): string {
  return (String(req.headers["x-forwarded-proto"] ?? "").split(",")[0] ?? "")
    .trim()
    .toLowerCase();
}

/**
 * Secure cookies are only useful on HTTPS. Over plain HTTP the browser drops
 * them, which would make the CSRF double-submit token unusable on a LAN phone.
 */
export function requestUsesHttps(req: Request): boolean {
  return req.protocol === "https" || forwardedProtocol(req) === "https";
}

export function csrfMode(): CsrfMode {
  return effectiveRemoteSecurityMode(env.host, env.remoteSecurityMode);
}

export function createCsrfToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function setCsrfCookie(res: Response, token: string, secure: boolean): void {
  res.cookie(CSRF_COOKIE, token, {
    httpOnly: false,
    sameSite: "lax",
    secure,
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
    // A tunnel or reverse proxy terminates TLS in front of the Gateway. Express
    // only reports `req.protocol === "https"` when trust proxy is configured,
    // so honour the proxy header explicitly before comparing origins.
    const forwarded = forwardedProtocol(req);
    const protocol = forwarded === "https" || forwarded === "http" ? forwarded : req.protocol;
    const expected = `${protocol}://${host}`;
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
