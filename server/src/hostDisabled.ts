import type { HostConfig } from "./db.js";

/**
 * Control-plane refusal for a Host whose `enabled` flag is false. It carries
 * the HTTP shape so every entry point can answer with the same disabled
 * semantics instead of a generic 502 from a swallowed connection failure.
 */
export class HostDisabledError extends Error {
  readonly status = 409;
  readonly code = "conflict";
  readonly kind = "disabled";

  constructor() {
    super("host is disabled");
    this.name = "HostDisabledError";
  }
}

export function isHostDisabled(config: HostConfig): boolean {
  return config.enabled === false;
}

export function ensureHostEnabled(config: HostConfig): void {
  if (isHostDisabled(config)) throw new HostDisabledError();
}

export function disabledHostPayload(): {
  error: string;
  code: "conflict";
  kind: "disabled";
} {
  return { error: "host is disabled", code: "conflict", kind: "disabled" };
}
