import {
  classifyBindExposure,
  REMOTE_CSP_POLICY,
  type BindExposure,
  type RemoteSecurityMode,
} from "./remoteSecurity.js";

/**
 * Read-only description of the browser and mobile entry boundary.
 *
 * This contract records the Gateway's current exposure and browser security
 * posture. It authorizes nothing: the endpoint that serves it is not a bind
 * control, a Relay, or a pairing mechanism.
 */

export type RemoteEntryExposure = BindExposure;

export type RemoteDeploymentMode =
  | "loopback"
  | "lan-http"
  | "https-proxy"
  | "tunnel"
  | "unknown";
export type RemoteBindMode = "loopback" | "non-loopback";
export type RemoteScheme = "http" | "https" | "unknown";
export type RemoteForwardedProto = "http" | "https" | null;

/**
 * Request context is supplied by the route from Express's socket-observed
 * protocol and normalized proxy headers. It is never accepted from a query
 * parameter or request body.
 */
export interface RemoteEntryRequestContext {
  protocol?: string;
  forwardedProto?: string | null;
  forwardedHost?: string | null;
  trustedProxies?: boolean;
}

export interface RemoteEntryBoundary {
  deploymentMode: RemoteDeploymentMode;
  bindMode: RemoteBindMode;
  scheme: RemoteScheme;
  forwardedProto: RemoteForwardedProto;
  trustedProxies: boolean;
  csrfEnforced: boolean;
  cspSet: boolean;
  secureCookie: boolean;
}

export interface RemoteEntryDescriptor {
  revision: "remote-entry-v2";
  readOnly: true;
  gateway: {
    host: string;
    port: number;
    exposure: RemoteEntryExposure;
  };
  boundary: RemoteEntryBoundary;
  entrypoints: {
    browser: "same_spa";
    mobile: "responsive_same_spa";
  };
  session: {
    cookieName: "ch_session";
    httpOnly: true;
    sameSite: "lax";
    secure: false;
    ttlSeconds: number;
  };
  headers: {
    referrerPolicy: "no-referrer";
    frameOptions: "SAMEORIGIN";
    contentTypeOptions: "nosniff";
  };
  csrf: {
    status: "enforced" | "not_enforced";
    detail: string;
  };
  csp: {
    status: "set" | "not_set";
    detail: string;
    policy?: string;
  };
  relay: {
    status: "not_configured";
    detail: string;
  };
  warnings: string[];
}

export interface RemoteEntryInput {
  host: string;
  port: number;
  sessionTtlMs: number;
  /** Value from CODEX_HUB_REMOTE_SECURITY_MODE; non-loopback binds override it. */
  configuredSecurityMode?: RemoteSecurityMode;
  request?: RemoteEntryRequestContext;
}

export { classifyBindExposure };

function normalizeProtocol(value: string | null | undefined): RemoteScheme {
  const first = (String(value ?? "").split(",")[0] ?? "").trim().toLowerCase();
  return first === "http" || first === "https" ? first : "unknown";
}

function normalizeForwardedProto(value: string | null | undefined): RemoteForwardedProto {
  const first = (String(value ?? "").split(",")[0] ?? "").trim().toLowerCase();
  return first === "http" || first === "https" ? first : null;
}

export function deriveDeploymentMode(input: {
  exposure: BindExposure;
  scheme: RemoteScheme;
  forwardedProto: RemoteForwardedProto;
  forwardedHost?: string | null;
}): RemoteDeploymentMode {
  if (input.scheme === "unknown") return "unknown";
  if (input.scheme === "http") {
    return input.exposure === "loopback" ? "loopback" : "lan-http";
  }
  // The Gateway does not terminate TLS itself. An edge proxy that also presents
  // a forwarded hostname is reported as a tunnel; otherwise the safer generic
  // label is an HTTPS reverse proxy.
  if (input.forwardedProto === "https" && String(input.forwardedHost ?? "").trim()) {
    return "tunnel";
  }
  return "https-proxy";
}

export function describeRemoteEntry(input: RemoteEntryInput): RemoteEntryDescriptor {
  const exposure = classifyBindExposure(input.host);
  const securityMode =
    exposure === "loopback" ? input.configuredSecurityMode ?? "loopback-dev" : "remote-secure";
  const forwardedProto = normalizeForwardedProto(input.request?.forwardedProto);
  const scheme =
    forwardedProto ?? normalizeProtocol(input.request?.protocol);
  const deploymentMode = deriveDeploymentMode({
    exposure,
    scheme,
    forwardedProto,
    forwardedHost: input.request?.forwardedHost,
  });
  const warnings: string[] = [];

  if (exposure !== "loopback") {
    warnings.push(
      "Gateway bind is not loopback. Remote reachability depends on the deployer's tunnel, VPN, or firewall.",
    );
  }
  warnings.push(
    "The session cookie is not marked Secure; HTTPS termination in front of the Gateway does not change this attribute.",
  );
  if (securityMode !== "remote-secure") {
    warnings.push(
      "CSRF protection is not enforced. State-changing requests rely on the session cookie and same-origin browser behavior.",
    );
    warnings.push("Content-Security-Policy is not set by the Gateway.");
  } else {
    warnings.push(
      "Remote-secure requires HTTPS or a trusted tunnel for transport protection; the CSRF cookie's Secure attribute follows the actual request scheme.",
    );
  }
  if (deploymentMode === "lan-http") {
    warnings.push(
      "This request used plain HTTP LAN transport. Session and CSRF cookies are not encrypted and a network observer can replay the session.",
    );
  }
  if (deploymentMode === "https-proxy" || deploymentMode === "tunnel") {
    warnings.push(
      "TLS is terminated by a reverse proxy or tunnel. HSTS, certificates, and edge access logs are owned by that layer, not by the Gateway.",
    );
  }

  return {
    revision: "remote-entry-v2",
    readOnly: true,
    gateway: {
      host: input.host,
      port: input.port,
      exposure,
    },
    boundary: {
      deploymentMode,
      bindMode: exposure === "loopback" ? "loopback" : "non-loopback",
      scheme,
      forwardedProto,
      trustedProxies: input.request?.trustedProxies === true,
      csrfEnforced: securityMode === "remote-secure",
      cspSet: securityMode === "remote-secure",
      // ch_session deliberately remains non-Secure so LAN HTTP stays usable.
      secureCookie: false,
    },
    entrypoints: {
      browser: "same_spa",
      mobile: "responsive_same_spa",
    },
    session: {
      cookieName: "ch_session",
      httpOnly: true,
      sameSite: "lax",
      secure: false,
      ttlSeconds: Math.max(0, Math.floor(input.sessionTtlMs / 1000)),
    },
    headers: {
      referrerPolicy: "no-referrer",
      frameOptions: "SAMEORIGIN",
      contentTypeOptions: "nosniff",
    },
    csrf: {
      status: securityMode === "remote-secure" ? "enforced" : "not_enforced",
      detail:
        securityMode === "remote-secure"
          ? "Mutating cookie-session requests require the ch_csrf cookie and matching X-CSRF-Token header. Bearer agent requests are exempt."
          : "No CSRF token is issued or verified. Mutating routes require the signed session cookie.",
    },
    csp: {
      status: securityMode === "remote-secure" ? "set" : "not_set",
      detail:
        securityMode === "remote-secure"
          ? "Every Gateway HTTP response carries the remote Content-Security-Policy."
          : "The Gateway does not emit a Content-Security-Policy response header.",
      ...(securityMode === "remote-secure" ? { policy: REMOTE_CSP_POLICY } : {}),
    },
    relay: {
      status: "not_configured",
      detail: "The Gateway does not create, join, or expose a Relay in this slice.",
    },
    warnings,
  };
}
