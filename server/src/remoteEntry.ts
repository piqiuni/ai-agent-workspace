/**
 * Read-only description of the browser and mobile entry boundary.
 *
 * This contract records the Gateway's current exposure and browser security
 * posture. It authorizes nothing: the endpoint that serves it is not a bind
 * control, a Relay, or a pairing mechanism.
 */

export type RemoteEntryExposure = "loopback" | "all_interfaces" | "specific_address";

export interface RemoteEntryDescriptor {
  revision: "remote-entry-v1";
  readOnly: true;
  gateway: {
    host: string;
    port: number;
    exposure: RemoteEntryExposure;
  };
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
    status: "not_enforced";
    detail: string;
  };
  csp: {
    status: "not_set";
    detail: string;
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
}

export function classifyBindExposure(host: string): RemoteEntryExposure {
  const normalized = host.trim().toLowerCase();
  if (normalized === "0.0.0.0" || normalized === "::" || normalized === "[::]" || normalized === "") {
    return "all_interfaces";
  }
  if (normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]" || normalized === "localhost") {
    return "loopback";
  }
  return "specific_address";
}

export function describeRemoteEntry(input: RemoteEntryInput): RemoteEntryDescriptor {
  const exposure = classifyBindExposure(input.host);
  const warnings: string[] = [];

  if (exposure !== "loopback") {
    warnings.push(
      "Gateway bind is not loopback. Remote reachability depends on the deployer's tunnel, VPN, or firewall.",
    );
  }
  warnings.push(
    "The session cookie is not marked Secure; HTTPS termination in front of the Gateway does not change this attribute.",
  );
  warnings.push(
    "CSRF protection is not enforced. State-changing requests rely on the session cookie and same-origin browser behavior.",
  );
  warnings.push("Content-Security-Policy is not set by the Gateway.");

  return {
    revision: "remote-entry-v1",
    readOnly: true,
    gateway: {
      host: input.host,
      port: input.port,
      exposure,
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
      status: "not_enforced",
      detail:
        "No CSRF token is issued or verified. Mutating routes require the signed session cookie.",
    },
    csp: {
      status: "not_set",
      detail: "The Gateway does not emit a Content-Security-Policy response header.",
    },
    relay: {
      status: "not_configured",
      detail: "The Gateway does not create, join, or expose a Relay in this slice.",
    },
    warnings,
  };
}
