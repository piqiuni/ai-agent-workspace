const HUB_AUTH_COOKIE_NAMES = new Set(["ch_session", "ch_service"]);

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);

export type ServiceProxyMode = "path-prefix" | "hostname";

export interface ServiceProxyResponseHeaders {
  headers: Array<[string, string]>;
  cookies: string[];
}

/**
 * Mapped services are reached on loopback over HTTP. A forwarded-scheme header
 * describes the public Hub edge and must not choose HTTPS for the service.
 */
export function serviceLoopbackScheme(): "http" {
  return "http";
}

export function stripHubAuthCookies(header: string): string {
  return header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const separator = part.indexOf("=");
      const name = (separator >= 0 ? part.slice(0, separator) : part)
        .trim()
        .toLowerCase();
      return !HUB_AUTH_COOKIE_NAMES.has(name);
    })
    .join("; ");
}

/**
 * Return an origin-root-relative redirect target, or null when the target
 * cannot be proven to stay on the service origin. WHATWG URL parsing treats
 * leading slash/backslash runs as authority separators, even with embedded
 * tabs or newlines, so normalize those before passing Location onward.
 */
export function serviceRedirectLocation(
  location: string,
  serviceId: string,
  mode: ServiceProxyMode,
): string | null {
  const normalized = location
    .replace(/[\t\r\n]/g, "")
    .replace(/^[\u0000-\u0020]+/, "")
    .replace(/[\u0000-\u0020]+$/, "");
  if (!normalized || /^[a-z][a-z0-9+.-]*:/i.test(normalized)) return null;

  const rootRelative = normalized.startsWith("/") || normalized.startsWith("\\")
    ? `/${normalized.replace(/^[\\/]+/, "")}`
    : normalized;
  if (mode !== "path-prefix" || !rootRelative.startsWith("/")) {
    return rootRelative;
  }
  if (rootRelative.startsWith("/svc/")) return rootRelative;
  return `/svc/${serviceId}${rootRelative}`;
}

export function sanitizeHostnameServiceCookie(value: string): string | null {
  const parts = value.trim().split(";").map((part) => part.trim());
  const pair = parts.shift() ?? "";
  const separator = pair.indexOf("=");
  if (separator <= 0) return null;

  const name = pair.slice(0, separator).trim().toLowerCase();
  if (!name || HUB_AUTH_COOKIE_NAMES.has(name)) return null;

  // Keep upstream application cookies host-only. Forwarding Domain would let
  // a service host establish cookies on the Hub parent domain.
  const attributes = parts.filter((part) => {
    if (!part) return false;
    const attributeSeparator = part.indexOf("=");
    const attributeName = (
      attributeSeparator >= 0 ? part.slice(0, attributeSeparator) : part
    )
      .trim()
      .toLowerCase();
    return attributeName !== "domain";
  });
  return [pair, ...attributes].join("; ");
}

export function serviceProxyResponseHeaders(
  entries: ReadonlyArray<[string, string]>,
  mode: ServiceProxyMode,
  serviceId: string,
): ServiceProxyResponseHeaders {
  const headers: Array<[string, string]> = [];
  const cookies: string[] = [];

  for (const [key, value] of entries) {
    const name = key.toLowerCase();
    if (HOP_BY_HOP.has(name)) continue;
    if (name === "set-cookie") {
      // Path-prefix services share the Hub origin, so upstream cookies cannot be
      // attached to that origin without colliding with Hub auth cookies.
      if (mode === "path-prefix") continue;
      const cookie = sanitizeHostnameServiceCookie(value);
      if (cookie) cookies.push(cookie);
      continue;
    }
    if (name === "location") {
      const location = serviceRedirectLocation(value, serviceId, mode);
      if (location !== null) headers.push(["location", location]);
      continue;
    }
    headers.push([key, value]);
  }

  return { headers, cookies };
}
