import type { ProviderProbe } from "./contracts.js";
import type { HostConfig } from "./db.js";
import type { HostTelemetry } from "./telemetry.js";

export type HostCliStatus = "ready" | "missing" | "unauthenticated" | "error" | "unknown";

export interface HostConnectivityProjection {
  /** Whether the underlying host/SSH OS transport is reachable (independent of Codex CLI). */
  hostReachable: boolean;
  /** Readiness of the primary Agent CLI on this host. */
  cliStatus: HostCliStatus;
}

export interface HostConnectivityInput {
  kind: HostConfig["kind"];
  enabled?: boolean;
  connectionStatus: string;
  errorKind: string | null;
  telemetry: HostTelemetry | null;
  providerProbes: readonly (ProviderProbe | null)[];
}

/**
 * Separate underlying Host/SSH reachability from Agent CLI availability.
 *
 * - A `local` Host is always reachable while the Gateway is running on it.
 * - An `ssh` Host whose SSH telemetry succeeded, or whose CLI probe reached the
 *   remote shell (available or missing), or whose Codex handshake failed only
 *   because the CLI is missing or not executable, is reachable at the OS/SSH
 *   layer even when Codex sessions cannot be listed yet.
 */
export function projectHostConnectivity(
  input: HostConnectivityInput,
): HostConnectivityProjection {
  if (input.enabled === false || input.connectionStatus === "disabled") {
    return { hostReachable: false, cliStatus: "unknown" };
  }

  const codexProbe =
    input.providerProbes.find((entry) => entry?.provider === "codex") ?? null;
  const anyCliAvailable = input.providerProbes.some(
    (entry) => entry?.availability === "available",
  );
  const anyProbeReachedHost = input.providerProbes.some(
    (entry) =>
      entry !== null &&
      (entry.availability === "available" || entry.availability === "missing"),
  );

  let cliStatus: HostCliStatus = "unknown";
  if (input.connectionStatus === "online") {
    cliStatus = "ready";
  } else if (
    input.errorKind === "cli-missing" ||
    input.errorKind === "cli-not-executable" ||
    codexProbe?.availability === "missing"
  ) {
    cliStatus = "missing";
  } else if (codexProbe?.availability === "available") {
    cliStatus =
      codexProbe.loginStatus === "unauthenticated" ? "unauthenticated" : "ready";
  } else if (anyCliAvailable) {
    cliStatus = "ready";
  } else if (
    input.errorKind === "auth-required" ||
    codexProbe?.errorKind === "auth-required"
  ) {
    cliStatus = "unauthenticated";
  } else if (input.errorKind) {
    cliStatus = "error";
  }

  let hostReachable = false;
  if (input.kind === "local") {
    hostReachable = true;
  } else if (input.kind === "ssh") {
    const telemetryReached =
      input.telemetry !== null &&
      (input.telemetry.status === "fresh" ||
        (input.telemetry.status === "stale" && input.telemetry.sampledAt !== null));
    hostReachable =
      input.connectionStatus === "online" ||
      input.errorKind === "cli-missing" ||
      input.errorKind === "cli-not-executable" ||
      telemetryReached ||
      anyProbeReachedHost;
  } else {
    hostReachable = input.connectionStatus === "online";
  }

  return { hostReachable, cliStatus };
}
