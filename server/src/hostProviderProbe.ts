import type { HostRow } from "./db.js";
import { enabledHostProviders } from "./hostProviderEnablement.js";
import { probeHostProviders } from "./provider-probe.js";

/**
 * HostDialog's direct probe historically meant "connect Codex". Once a Host
 * opts out of Codex, that is no longer a valid connectivity answer. Probe only
 * the enabled local/SSH providers and return null while Codex owns the probe.
 */
export async function probeHostWithoutCodex(
  userId: string,
  host: HostRow,
  options: {
    startedAt: number;
    connectionStatus: string;
    lastErrorAt: number | null;
    signal?: AbortSignal;
  },
): Promise<Record<string, unknown> | null> {
  const enabled = enabledHostProviders(host.config);
  if (enabled.includes("codex")) return null;

  if (host.config.kind === "local" || host.config.kind === "ssh") {
    const probes = await probeHostProviders(userId, host, {
      force: true,
      signal: options.signal,
    });
    const available = probes.filter((entry) => entry.availability === "available");
    if (available.length > 0) {
      return {
        ok: true,
        sshReachable: true,
        detail: `${available.map((entry) => entry.provider).join(", ")} available`,
        latencyMs: Date.now() - options.startedAt,
        lastErrorAt: options.lastErrorAt,
      };
    }
    const missing = probes.filter((entry) => entry.availability === "missing");
    return {
      ok: false,
      sshReachable: missing.length > 0 || options.connectionStatus === "online",
      detail:
        enabled.length > 0
          ? `${enabled.join(", ")} CLI was not found on the host`
          : "No Provider is enabled for this Host",
      latencyMs: Date.now() - options.startedAt,
      code: "upstream_failed",
      kind: missing.length > 0 ? "cli-missing" : "internal",
      lastErrorAt: options.lastErrorAt,
    };
  }

  return {
    ok: false,
    sshReachable: host.config.kind === "agent",
    detail: "Codex probing is disabled for this Host",
    latencyMs: Date.now() - options.startedAt,
    code: "upstream_failed",
    kind: "internal",
    lastErrorAt: options.lastErrorAt,
  };
}
