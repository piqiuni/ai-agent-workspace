export const REMOTE_SECURITY_MODES = ["loopback-dev", "remote-secure"] as const;
export type RemoteSecurityMode = (typeof REMOTE_SECURITY_MODES)[number];

export type BindExposure = "loopback" | "all_interfaces" | "specific_address";

export function classifyBindExposure(host: string): BindExposure {
  const normalized = host.trim().toLowerCase();
  if (normalized === "0.0.0.0" || normalized === "::" || normalized === "[::]" || normalized === "") {
    return "all_interfaces";
  }
  if (normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]" || normalized === "localhost") {
    return "loopback";
  }
  return "specific_address";
}

/**
 * `style-src` keeps `'unsafe-inline'` because the SPA and xterm rely on style
 * elements/attributes for theme and terminal sizing. Scripts stay strictly
 * same-origin. `connect-src` includes ws/wss for same-origin terminal sockets
 * and explicitly configured remote Host sockets.
 */
export const REMOTE_CSP_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' ws: wss:; " +
  "frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none'";

/**
 * A non-loopback bind is reachable from another machine, so it must never
 * silently inherit the local-development policy. An explicit `remote-secure`
 * selection is honoured on loopback; there is deliberately no way to opt out
 * of the secure policy once the Gateway leaves loopback.
 */
export function effectiveRemoteSecurityMode(
  host: string,
  configured: RemoteSecurityMode,
): RemoteSecurityMode {
  return classifyBindExposure(host) === "loopback" ? configured : "remote-secure";
}
