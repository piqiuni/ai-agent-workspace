import {
  PROVIDER_IDS,
  type ProviderId,
  type ProviderLoginStatus,
  type ProviderProbe,
  type ProviderProbeAvailability,
  type ProviderProbeErrorKind,
} from "./contracts.js";
import type { HostConfig, HostRow } from "./db.js";
import {
  clearProviderProbes,
  latestProviderProbe,
  probeProvider,
} from "./provider-probe.js";

/**
 * Upper bound for one explicit refresh request. The UI refreshes one Host group
 * at a time; this cap keeps "Refresh all" from turning into an unbounded fan-out.
 */
export const PROVIDER_AUTH_MAX_REFRESH_TARGETS = 64;

/**
 * Per request concurrency cap. Each probe may run two bounded CLI commands, so
 * two targets already means up to four short-lived subprocesses.
 */
export const PROVIDER_AUTH_MAX_CONCURRENCY = 2;

export type ProviderAuthHostKind = HostConfig["kind"];

export interface HostProviderAuthProvider {
  provider: ProviderId;
  /** `null` means no cached result exists for this Host/Provider yet. */
  availability: ProviderProbeAvailability | null;
  version: string | null;
  loginStatus: ProviderLoginStatus | null;
  /** Probe time, not a credential or file timestamp. */
  cachedAt: number | null;
  expiresAt: number | null;
  /** The last known result is past its cache window but is still shown. */
  stale: boolean;
  errorKind: ProviderProbeErrorKind | null;
}

export interface HostProviderAuthGroup {
  hostId: string;
  name: string;
  kind: ProviderAuthHostKind;
  providers: HostProviderAuthProvider[];
}

export interface HostProviderAuthMatrix {
  generatedAt: number;
  groups: HostProviderAuthGroup[];
}

export interface ProviderAuthRefreshTarget {
  hostId: string;
  provider: ProviderId;
}

export type ProviderAuthRefreshSkipReason =
  | "not_found"
  | "disabled"
  | "unsupported"
  | "provider_disabled"
  | "invalid_target";

export interface ProviderAuthRefreshResult {
  hostId: string;
  provider: ProviderId | null;
  status: "refreshed" | "failed" | "skipped";
  reason?: ProviderAuthRefreshSkipReason | "probe_failed";
}

export interface ProviderAuthRefreshSummary {
  refreshedAt: number;
  requested: number;
  results: ProviderAuthRefreshResult[];
}

export interface ProviderAuthMatrixRuntime {
  now?: number;
  /** Test seam for the passive cached lookup. The production default never probes. */
  lastProbe?: (
    userId: string,
    hostId: string,
    provider: ProviderId,
  ) => ProviderProbe | null;
}

export interface ProviderAuthRefreshRuntime extends ProviderAuthMatrixRuntime {
  /** Test seam for the explicit bounded probe. */
  probe?: (
    userId: string,
    host: HostRow,
    provider: ProviderId,
  ) => Promise<ProviderProbe>;
  /** Test seam for invalidating cached evidence before an explicit refresh. */
  invalidate?: (userId: string, hostId: string) => void;
}

function probeCapable(config: HostConfig): boolean {
  if (config.enabled === false) return false;
  return config.kind === "local" || config.kind === "ssh";
}

/**
 * A Host-level `providers` array narrows which adapters are enabled. An absent
 * array means every Provider is enabled; an empty array means none are.
 */
function enabledProviders(config: HostConfig): ProviderId[] {
  const allowed = Array.isArray(config.providers) ? config.providers : PROVIDER_IDS;
  return PROVIDER_IDS.filter((provider) => allowed.includes(provider));
}

function summarizeProvider(
  provider: ProviderId,
  probe: ProviderProbe | null,
  now: number,
): HostProviderAuthProvider {
  return {
    provider,
    availability: probe?.availability ?? null,
    version: probe?.version ?? null,
    loginStatus: probe?.loginStatus ?? null,
    cachedAt: probe?.probedAt ?? null,
    expiresAt: probe?.expiresAt ?? null,
    stale: probe !== null && probe.expiresAt <= now,
    // Only the stable enum leaves this module. `probe.error` and raw CLI output
    // can carry paths or account identifiers and are deliberately not copied.
    errorKind: probe?.errorKind ?? null,
  };
}

/**
 * Passive cross-Host Provider auth matrix. It reads stored Host rows and the
 * existing process-local probe cache only: no subprocess, SSH session, file
 * read, or network request is started here. Fresh results require explicit
 * targets through `refreshProviderAuth`.
 */
export function providerAuthMatrix(
  userId: string,
  hosts: readonly HostRow[],
  options: ProviderAuthMatrixRuntime = {},
): HostProviderAuthMatrix {
  const now = options.now ?? Date.now();
  const lookup = options.lastProbe ?? latestProviderProbe;
  const groups = hosts
    .filter((host) => probeCapable(host.config))
    .map((host) => ({
      hostId: host.id,
      name: host.config.name,
      kind: host.config.kind,
      providers: enabledProviders(host.config).map((provider) =>
        summarizeProvider(provider, lookup(userId, host.id, provider), now),
      ),
    }))
    .filter((group) => group.providers.length > 0);
  return { generatedAt: now, groups };
}

function validTarget(target: ProviderAuthRefreshTarget): boolean {
  if (!target || typeof target !== "object") return false;
  if (typeof target.hostId !== "string") return false;
  const hostId = target.hostId.trim();
  if (!hostId || hostId.length > 128 || /[\u0000-\u001f\u007f]/.test(hostId)) return false;
  return PROVIDER_IDS.includes(target.provider);
}

/**
 * Probe explicitly selected Host/Provider pairs. Targets are resolved against
 * the caller's Host rows, so another user's Host and an unknown Host both look
 * like `not_found`. Disabled Hosts, non-CLI Host kinds, and Providers the Host
 * has switched off are reported as skipped and never spawn a subprocess.
 *
 * At most `PROVIDER_AUTH_MAX_CONCURRENCY` probes run at once. A failing target
 * settles as `failed` without hiding or cancelling the other targets.
 */
export async function refreshProviderAuth(
  userId: string,
  hosts: readonly HostRow[],
  targets: readonly ProviderAuthRefreshTarget[],
  options: ProviderAuthRefreshRuntime = {},
): Promise<ProviderAuthRefreshSummary> {
  const now = options.now ?? Date.now();
  const probe =
    options.probe ??
    ((ownerId: string, host: HostRow, provider: ProviderId) =>
      probeProvider(ownerId, host, provider, { force: true, now }));
  const invalidate =
    options.invalidate ?? (options.probe ? undefined : clearProviderProbes);
  const byId = new Map(hosts.map((host) => [host.id, host]));
  const seen = new Set<string>();
  const results: ProviderAuthRefreshResult[] = [];
  const pending: Array<{ index: number; host: HostRow; provider: ProviderId }> = [];

  for (const target of targets) {
    if (!validTarget(target)) {
      results.push({
        hostId: typeof target?.hostId === "string" ? target.hostId.slice(0, 128) : "",
        provider: null,
        status: "skipped",
        reason: "invalid_target",
      });
      continue;
    }
    const hostId = target.hostId.trim();
    const key = `${hostId}:${target.provider}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const host = byId.get(hostId);
    if (!host) {
      results.push({ hostId, provider: target.provider, status: "skipped", reason: "not_found" });
      continue;
    }
    if (host.config.enabled === false) {
      results.push({ hostId, provider: target.provider, status: "skipped", reason: "disabled" });
      continue;
    }
    if (host.config.kind !== "local" && host.config.kind !== "ssh") {
      results.push({ hostId, provider: target.provider, status: "skipped", reason: "unsupported" });
      continue;
    }
    if (Array.isArray(host.config.providers) && !host.config.providers.includes(target.provider)) {
      results.push({
        hostId,
        provider: target.provider,
        status: "skipped",
        reason: "provider_disabled",
      });
      continue;
    }

    const index = results.length;
    results.push({ hostId, provider: target.provider, status: "failed", reason: "probe_failed" });
    pending.push({ index, host, provider: target.provider });
  }

  // Explicit refresh must start from fresh evidence. Invalidate once per Host so
  // a stale persisted row or an older in-flight probe cannot win the race.
  for (const hostId of new Set(pending.map((entry) => entry.host.id))) {
    invalidate?.(userId, hostId);
  }

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < pending.length) {
      const entry = pending[cursor];
      cursor += 1;
      if (!entry) continue;
      try {
        await probe(userId, entry.host, entry.provider);
        results[entry.index] = {
          hostId: entry.host.id,
          provider: entry.provider,
          status: "refreshed",
        };
      } catch {
        results[entry.index] = {
          hostId: entry.host.id,
          provider: entry.provider,
          status: "failed",
          reason: "probe_failed",
        };
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(PROVIDER_AUTH_MAX_CONCURRENCY, pending.length) },
      () => worker(),
    ),
  );

  return { refreshedAt: now, requested: results.length, results };
}
