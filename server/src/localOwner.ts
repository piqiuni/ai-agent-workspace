import type { IncomingHttpHeaders } from "node:http";
import type { RequestHandler } from "express";
import { env } from "./env.js";
import { effectiveRemoteSecurityMode, type RemoteSecurityMode } from "./remoteSecurity.js";

export interface LocalOwnerModeOptions {
  managed?: boolean;
  requireLocalAuth?: boolean;
  host?: string;
  remoteSecurityMode?: RemoteSecurityMode;
}

export interface LocalBoundaryResult {
  ok: boolean;
  code?:
    | "local_host_rejected"
    | "local_fetch_site_rejected"
    | "local_origin_rejected"
    | "local_referer_rejected";
  error?: string;
}

function isTruthyFlag(value: string | undefined): boolean {
  return /^(1|true|yes)$/i.test(String(value ?? "").trim());
}

/**
 * Local desktop owner mode applies strictly to Tauri-managed loopback gateways
 * unless the user explicitly opts back into local login via
 * `SOVREL_REQUIRE_LOCAL_AUTH=1`.
 */
export function isLocalOwnerMode(options: LocalOwnerModeOptions = {}): boolean {
  const managed = options.managed ?? process.env.CODEX_HUB_MANAGED === "1";
  const requireLocalAuth =
    options.requireLocalAuth ?? isTruthyFlag(process.env.SOVREL_REQUIRE_LOCAL_AUTH);
  const host = options.host ?? env.host;
  const remoteSecurityMode = options.remoteSecurityMode ?? env.remoteSecurityMode;
  return (
    managed &&
    !requireLocalAuth &&
    effectiveRemoteSecurityMode(host, remoteSecurityMode) === "loopback-dev"
  );
}

function isValidPort(raw: string): boolean {
  if (!/^\d{1,5}$/.test(raw)) return false;
  const port = Number(raw);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return String(value[0] ?? "").trim();
  return String(value ?? "").trim();
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

/** Rejects DNS-rebinding Host headers (e.g. evil.localhost or attacker.com:8060). */
export function isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
  const raw = String(hostHeader ?? "").trim();
  if (!raw || /\s/.test(raw)) return false;
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close < 0) return false;
    const host = raw.slice(0, close + 1);
    const rest = raw.slice(close + 1);
    if (!isLoopbackHostname(host)) return false;
    if (!rest) return true;
    return rest.startsWith(":") && isValidPort(rest.slice(1));
  }
  const colon = raw.indexOf(":");
  if (colon < 0) return isLoopbackHostname(raw);
  if (raw.indexOf(":", colon + 1) >= 0) return false;
  const host = raw.slice(0, colon);
  const port = raw.slice(colon + 1);
  return isLoopbackHostname(host) && isValidPort(port);
}

/** Allows same-origin loopback, local Vite dev (:5173), and exact tauri://localhost. */
export function isAllowedLocalBrowserOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
): boolean {
  const raw = String(originHeader ?? "").trim();
  if (!raw) return true;
  if (raw.toLowerCase() === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol === "tauri:" && parsed.host.toLowerCase() === "localhost") {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (!isLoopbackHostname(parsed.hostname)) return false;
  const reqHost = String(hostHeader ?? "").trim().toLowerCase();
  if (reqHost && parsed.host.toLowerCase() === reqHost) return true;
  return (
    parsed.protocol === "http:" &&
    (parsed.hostname.toLowerCase() === "localhost" || parsed.hostname === "127.0.0.1") &&
    parsed.port === "5173"
  );
}

/** Allows only same-origin or browser-initiated direct navigation (none). */
export function isAllowedFetchSite(secFetchSiteHeader: string | undefined): boolean {
  const raw = String(secFetchSiteHeader ?? "").trim().toLowerCase();
  if (!raw) return true;
  return raw === "same-origin" || raw === "none";
}

export function isAllowedReferer(
  refererHeader: string | undefined,
  hostHeader: string | undefined,
): boolean {
  const raw = String(refererHeader ?? "").trim();
  if (!raw) return true;
  try {
    const parsed = new URL(raw);
    return isAllowedLocalBrowserOrigin(parsed.origin, hostHeader);
  } catch {
    return false;
  }
}

export function validateLocalBrowserBoundary(
  headers: IncomingHttpHeaders,
): LocalBoundaryResult {
  const host = headerValue(headers.host);
  if (!isAllowedLoopbackHost(host)) {
    return {
      ok: false,
      code: "local_host_rejected",
      error: "non-loopback host header rejected in local owner mode",
    };
  }
  const fetchSite = headerValue(headers["sec-fetch-site"]);
  if (!isAllowedFetchSite(fetchSite)) {
    return {
      ok: false,
      code: "local_fetch_site_rejected",
      error: "cross-origin fetch-site rejected in local owner mode",
    };
  }
  const origin = headerValue(headers.origin);
  if (!isAllowedLocalBrowserOrigin(origin, host)) {
    return {
      ok: false,
      code: "local_origin_rejected",
      error: "origin rejected in local owner mode",
    };
  }
  const referer = headerValue(headers.referer);
  if (!isAllowedReferer(referer, host)) {
    return {
      ok: false,
      code: "local_referer_rejected",
      error: "referer rejected in local owner mode",
    };
  }
  return { ok: true };
}

/**
 * Protects cookie-free local owner mode against DNS rebinding and cross-site
 * browser requests (including cross-port local web pages).
 */
export function localBrowserBoundaryMiddleware(
  options: LocalOwnerModeOptions = {},
): RequestHandler {
  return (req, res, next) => {
    if (!isLocalOwnerMode(options)) {
      next();
      return;
    }
    if (
      req.path === "/health" ||
      req.path.startsWith("/agent/") ||
      String(req.headers.authorization ?? "").startsWith("Bearer ")
    ) {
      next();
      return;
    }
    const result = validateLocalBrowserBoundary(req.headers);
    if (!result.ok) {
      res.status(403).json({ error: result.error, code: result.code });
      return;
    }
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    next();
  };
}
