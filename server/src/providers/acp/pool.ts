import type { AcpStdioClient } from "./stdio.js";
import { sessions, type AcpSessionState } from "./sessionStore.js";
import { fail } from "./types.js";

export const DEFAULT_ACP_MAX_SESSIONS_GLOBAL = 12;
export const DEFAULT_ACP_MAX_SESSIONS_PER_HOST = 6;
export const DEFAULT_ACP_EMPTY_IDLE_RELEASE_MS = 60_000;

let configuredMaxGlobal: number | null = null;
let configuredMaxPerHost: number | null = null;
let configuredEmptyIdleReleaseMs: number | null = null;

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  }
  return fallback;
}

export function getAcpPoolLimits(): { maxGlobal: number; maxPerHost: number } {
  return {
    maxGlobal: configuredMaxGlobal ?? envPositiveInt("SOVREL_ACP_MAX_SESSIONS_GLOBAL", DEFAULT_ACP_MAX_SESSIONS_GLOBAL),
    maxPerHost: configuredMaxPerHost ?? envPositiveInt("SOVREL_ACP_MAX_SESSIONS_PER_HOST", DEFAULT_ACP_MAX_SESSIONS_PER_HOST),
  };
}

export function setAcpPoolLimits(limits: { maxGlobal?: number; maxPerHost?: number } | null): void {
  if (!limits) {
    configuredMaxGlobal = null;
    configuredMaxPerHost = null;
    return;
  }
  if (typeof limits.maxGlobal === "number" && Number.isSafeInteger(limits.maxGlobal) && limits.maxGlobal >= 1) {
    configuredMaxGlobal = limits.maxGlobal;
  }
  if (typeof limits.maxPerHost === "number" && Number.isSafeInteger(limits.maxPerHost) && limits.maxPerHost >= 1) {
    configuredMaxPerHost = limits.maxPerHost;
  }
}

export function resetAcpPoolLimits(): void {
  configuredMaxGlobal = null;
  configuredMaxPerHost = null;
  configuredEmptyIdleReleaseMs = null;
}

export function getDefaultAcpEmptyIdleReleaseMs(): number {
  if (configuredEmptyIdleReleaseMs !== null) return configuredEmptyIdleReleaseMs;
  const raw = Number(process.env.SOVREL_ACP_EMPTY_IDLE_RELEASE_MS);
  if (Number.isFinite(raw) && raw >= 0) return Math.trunc(raw);
  return DEFAULT_ACP_EMPTY_IDLE_RELEASE_MS;
}

export function setDefaultAcpEmptyIdleReleaseMs(ms: number | null): void {
  if (ms === null) {
    configuredEmptyIdleReleaseMs = null;
    return;
  }
  configuredEmptyIdleReleaseMs =
    Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : DEFAULT_ACP_EMPTY_IDLE_RELEASE_MS;
}

export function resolveAcpIdleDelayMs(
  state: Pick<AcpSessionState, "idleReleaseMs" | "turns">,
  defaultIdleReleaseMs: number,
): number {
  if (state.idleReleaseMs <= 0) return 0;
  if (state.turns.length === 0) {
    if (configuredEmptyIdleReleaseMs !== null) return configuredEmptyIdleReleaseMs;
    if (state.idleReleaseMs !== defaultIdleReleaseMs) return state.idleReleaseMs;
    return getDefaultAcpEmptyIdleReleaseMs();
  }
  return state.idleReleaseMs;
}

export function isAcpSessionBusy(state: AcpSessionState): boolean {
  return (
    state.status === "running" ||
    state.status === "waiting" ||
    state.currentTurnId !== null ||
    state.pendingPermissions.size > 0
  );
}

export function hasRemainingAdapterRef(
  adapter: AcpStdioClient,
  excludeState?: AcpSessionState,
): boolean {
  for (const entry of sessions.values()) {
    if (entry !== excludeState && entry.adapter === adapter) return true;
  }
  return false;
}

export function hasBusyAdapterPeer(state: AcpSessionState): boolean {
  for (const entry of sessions.values()) {
    if (entry !== state && entry.adapter === state.adapter && isAcpSessionBusy(entry)) {
      return true;
    }
  }
  return false;
}

/**
 * Enforces per-host and global ACP session limits by evicting the oldest
 * completely idle sessions first. Refuses new spawns with 429 when all slots
 * are occupied by active/waiting sessions.
 */
export function ensureAcpSessionCapacity(
  hostId: string,
  releaseFn: (state: AcpSessionState) => boolean,
): void {
  const { maxGlobal, maxPerHost } = getAcpPoolLimits();

  const evictOldest = (predicate: (entry: AcpSessionState) => boolean): boolean => {
    const candidates = [...sessions.values()]
      .filter((entry) => predicate(entry) && !isAcpSessionBusy(entry) && !hasBusyAdapterPeer(entry))
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
    for (const candidate of candidates) {
      if (releaseFn(candidate)) return true;
    }
    return false;
  };

  while ([...sessions.values()].filter((entry) => entry.hostId === hostId).length >= maxPerHost) {
    if (!evictOldest((entry) => entry.hostId === hostId)) {
      fail(
        429,
        "resource_exhausted",
        `ACP session limit reached for this Host (${maxPerHost}); close an idle session or wait for an active turn to finish`,
      );
    }
  }

  while (sessions.size >= maxGlobal) {
    if (!evictOldest(() => true)) {
      fail(
        429,
        "resource_exhausted",
        `Global ACP session limit reached (${maxGlobal}); close an idle session or wait for an active turn to finish`,
      );
    }
  }
}

export interface AcpPoolStats {
  entries: number;
  active: number;
  idle: number;
  empty: number;
  uniqueAdapters: number;
}

export function acpPoolStats(): AcpPoolStats {
  let active = 0;
  let idle = 0;
  let empty = 0;
  const adapters = new Set<AcpStdioClient>();
  for (const state of sessions.values()) {
    adapters.add(state.adapter);
    if (isAcpSessionBusy(state)) active += 1;
    else idle += 1;
    if (state.turns.length === 0) empty += 1;
  }
  return { entries: sessions.size, active, idle, empty, uniqueAdapters: adapters.size };
}

export function reapIdleAcpSessions(
  now: number,
  releaseFn: (state: AcpSessionState) => boolean,
  defaultIdleReleaseMs: number,
): { evicted: number; remaining: number } {
  let evicted = 0;
  for (const state of [...sessions.values()]) {
    if (isAcpSessionBusy(state)) continue;
    const ttl = resolveAcpIdleDelayMs(state, defaultIdleReleaseMs);
    if (ttl <= 0 || now - state.lastAccessedAt < ttl) continue;
    if (releaseFn(state)) evicted += 1;
  }
  return { evicted, remaining: sessions.size };
}
