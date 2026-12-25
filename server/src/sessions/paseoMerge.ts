import type { ProviderId } from "../contracts.js";
import type { LocalPaseoSessionSummary } from "./localPaseoSessions.js";
import {
  normalizeExternalActivity,
  type SessionExternalActivityEvidence,
  withExternalActivity,
} from "./ownershipEvidence.js";
import { reconcileStaleParentSessionStatus } from "./subagentProjection.js";

const GENERIC_NATIVE_TITLE_RE =
  /^(?:AGY · [A-Za-z0-9]{4,}|Untitled\b|New (?:AGY|Codex|Claude) |Codex · |Claude · )/i;
const GENERIC_PASEO_TITLE_RE = /^Paseo · [A-Za-z0-9]{4,}$/i;
export const PASEO_RUNNING_STALE_MS = 120_000;

export function normalizeNativeSessionId(provider: ProviderId, rawId: string): string {
  const trimmed = rawId.trim();
  if (provider === "agy" && trimmed.startsWith("agy:")) return trimmed.slice("agy:".length);
  if (provider === "claude-code" && trimmed.startsWith("claude:")) return trimmed.slice("claude:".length);
  return trimmed;
}

export function isMeaningfulPaseoTitle(title: string | null | undefined): boolean {
  const trimmed = typeof title === "string" ? title.trim() : "";
  return trimmed.length > 0 && !GENERIC_PASEO_TITLE_RE.test(trimmed);
}

export function isGenericNativeTitle(title: string | null | undefined): boolean {
  const trimmed = typeof title === "string" ? title.trim() : "";
  return trimmed.length === 0 || GENERIC_NATIVE_TITLE_RE.test(trimmed);
}

/**
 * Picks the best display title across (1) explicit saved customTitle,
 * (2) native session title, and (3) linked Paseo custom title.
 */
export function chooseMergedSessionTitle(
  nativeTitle: string | null | undefined,
  paseoTitle: string | null | undefined,
  savedCustomTitle?: string | null,
): string {
  const saved = typeof savedCustomTitle === "string" ? savedCustomTitle.trim() : "";
  if (saved) return saved.slice(0, 140);
  const nativeClean = typeof nativeTitle === "string" ? nativeTitle.trim() : "";
  const paseoClean = typeof paseoTitle === "string" ? paseoTitle.trim() : "";
  if (isGenericNativeTitle(nativeClean) && isMeaningfulPaseoTitle(paseoClean)) {
    return paseoClean.slice(0, 140);
  }
  if (
    isMeaningfulPaseoTitle(paseoClean) &&
    nativeClean &&
    paseoClean !== nativeClean &&
    paseoClean.length > nativeClean.length &&
    nativeClean.length <= 24
  ) {
    return paseoClean.slice(0, 140);
  }
  return (nativeClean || paseoClean || "Untitled session").slice(0, 140);
}

export function isPaseoAgentActivelyRunning(
  paseo: Pick<LocalPaseoSessionSummary, "status" | "updatedAt"> | null | undefined,
  _referenceActivityMs?: number | null,
  now = Date.now(),
): boolean {
  if (!paseo || paseo.status !== "running") return false;
  const updatedAt = paseo.updatedAt ?? 0;
  if (updatedAt <= 0) return false;
  return now - updatedAt < PASEO_RUNNING_STALE_MS;
}

export interface MergeableNativeSession {
  id: string;
  provider: ProviderId;
  nativeId?: string;
  title: string;
  cwd: string | null;
  updatedAt: number | null;
  status: string;
  archived?: boolean;
  model?: string | null;
  reasoningEffort?: string | null;
  liveOwner?: "hub" | "external" | null;
  ownership?: string;
  originSource?: "paseo" | null;
  paseoAgentId?: string | null;
  paseoProvider?: string | null;
  externalBusy?: boolean;
  externalActivity?: SessionExternalActivityEvidence | null;
  heartbeatAt?: number | null;
  heartbeatActive?: boolean;
  staleSubagentsCleared?: number;
}

export function enrichNativeSessionWithPaseo<T extends MergeableNativeSession>(
  nativeSession: T,
  paseo: LocalPaseoSessionSummary | null,
  options: { savedCustomTitle?: string | null; now?: number } = {},
): T {
  const savedCustomTitle = options.savedCustomTitle ?? null;
  const nextTitle = chooseMergedSessionTitle(
    nativeSession.title,
    paseo?.title ?? null,
    savedCustomTitle,
  );
  if (!paseo) {
    return nextTitle === nativeSession.title ? nativeSession : { ...nativeSession, title: nextTitle };
  }

  const now = options.now ?? Date.now();
  const normalizedNative = normalizeExternalActivity(nativeSession, now);
  const canonicalInactive =
    normalizedNative.status === "idle" || normalizedNative.status === "error";
  const paseoRunning =
    !canonicalInactive && isPaseoAgentActivelyRunning(paseo, null, now);
  const hubOwnedRunning =
    normalizedNative.liveOwner === "hub" && normalizedNative.status === "running";
  const paseoObservedAt = paseo.updatedAt ?? 0;
  const externalBase = paseoRunning
    ? withExternalActivity(normalizedNative, {
        source: "paseo-metadata",
        observedAt: paseoObservedAt,
        expiresAt: paseoObservedAt + PASEO_RUNNING_STALE_MS,
      }, now)
    : normalizeExternalActivity(normalizedNative, now);
  const mergedExternalBusy =
    !hubOwnedRunning && !canonicalInactive && externalBase.externalBusy === true;
  const mergedStatus = hubOwnedRunning
    ? "running"
    : mergedExternalBusy
      ? "running"
      : normalizedNative.status;
  const mergedLiveOwner = hubOwnedRunning
    ? "hub"
    : mergedExternalBusy
      ? "external"
      : null;
  const mergedUpdatedAt =
    normalizedNative.updatedAt !== null || paseo.updatedAt !== null
      ? Math.max(normalizedNative.updatedAt ?? 0, paseo.updatedAt ?? 0) || null
      : null;
  const paseoWasStaleRunning =
    (paseo.status === "running" || paseo.status === "waiting") && !paseoRunning;
  const heartbeat = reconcileStaleParentSessionStatus(
    mergedStatus === "running" || mergedStatus === "waiting" ? mergedStatus : "idle",
    mergedUpdatedAt,
    { staleAfterMs: PASEO_RUNNING_STALE_MS, now },
  );

  return {
    ...normalizedNative,
    title: nextTitle,
    cwd: normalizedNative.cwd || paseo.cwd || null,
    model: normalizedNative.model || paseo.model || null,
    reasoningEffort:
      normalizedNative.reasoningEffort || paseo.reasoningEffort || null,
    updatedAt: mergedUpdatedAt,
    status: heartbeat.staleCleared && !hubOwnedRunning ? "idle" : mergedStatus,
    liveOwner: heartbeat.staleCleared && !hubOwnedRunning ? null : mergedLiveOwner,
    externalBusy: heartbeat.staleCleared ? false : mergedExternalBusy,
    externalActivity: heartbeat.staleCleared ? null : (mergedExternalBusy ? externalBase.externalActivity : null),
    heartbeatAt: heartbeat.heartbeatActive ? mergedUpdatedAt : null,
    heartbeatActive: heartbeat.heartbeatActive,
    ...(paseoWasStaleRunning || heartbeat.staleCleared
      ? { staleSubagentsCleared: (normalizedNative.staleSubagentsCleared ?? 0) + 1 }
      : {}),
    originSource: "paseo",
    paseoAgentId: paseo.agentId,
    paseoProvider: paseo.paseoProvider,
  };
}

/**
 * Merges local Paseo metadata records into discovered native Codex / AGY /
 * Claude sessions. Any Paseo record whose `(underlyingProvider, underlyingSessionId)`
 * exists in `nativeSessions` is folded into the single canonical native session
 * instead of appearing twice; standalone Paseo mirrors are retained only when
 * no matching native session exists.
 */
export function mergePaseoIntoNativeSessions<T extends MergeableNativeSession>(
  nativeSessions: readonly T[],
  paseoSessions: readonly LocalPaseoSessionSummary[],
  options: {
    getCustomTitle?: (session: T) => string | null;
    getUnarchivedAt?: (session: T) => number | null;
    preserveArchivedFromPaseo?: boolean;
    includeArchivedUnmatched?: boolean;
    now?: number;
  } = {},
): {
  mergedNative: T[];
  unmatchedPaseo: LocalPaseoSessionSummary[];
  dedupedCount: number;
} {
  const now = options.now ?? Date.now();
  const preserveArchivedFromPaseo = options.preserveArchivedFromPaseo !== false;
  const activeByUnderlying = new Map<string, LocalPaseoSessionSummary>();
  const archivedByUnderlying = new Map<string, LocalPaseoSessionSummary>();
  const matchedAgentIds = new Set<string>();

  for (const paseo of paseoSessions) {
    if (!paseo.underlyingSessionId) continue;
    const key = `${paseo.underlyingProvider}\0${paseo.underlyingSessionId}`;
    const isArchived = Boolean(paseo.archived || paseo.archivedAt);
    const targetMap = isArchived ? archivedByUnderlying : activeByUnderlying;
    const existing = targetMap.get(key);
    if (!existing || (paseo.updatedAt ?? 0) > (existing.updatedAt ?? 0)) {
      targetMap.set(key, paseo);
    }
  }

  let dedupedCount = 0;
  const mergedNative = nativeSessions.map((nativeSession) => {
    const rawNativeId =
      typeof nativeSession.nativeId === "string" && nativeSession.nativeId.trim()
        ? nativeSession.nativeId
        : nativeSession.id;
    const canonicalNativeId = normalizeNativeSessionId(nativeSession.provider, rawNativeId);
    const key = `${nativeSession.provider}\0${canonicalNativeId}`;
    const activeMatch = activeByUnderlying.get(key) ?? null;
    const archivedMatch = archivedByUnderlying.get(key) ?? null;
    const paseoMatch = activeMatch ?? archivedMatch;
    if (activeMatch) matchedAgentIds.add(activeMatch.agentId);
    if (archivedMatch) matchedAgentIds.add(archivedMatch.agentId);
    if (paseoMatch) dedupedCount += 1;

    const savedCustomTitle = options.getCustomTitle?.(nativeSession) ?? null;
    const enriched = enrichNativeSessionWithPaseo(nativeSession, paseoMatch, { savedCustomTitle, now });
    if (preserveArchivedFromPaseo && !activeMatch && archivedMatch) {
      const unarchivedAt = options.getUnarchivedAt?.(nativeSession) ?? null;
      const paseoArchivedAt = archivedMatch.archivedAt ?? archivedMatch.updatedAt ?? 0;
      if (unarchivedAt === null || paseoArchivedAt > unarchivedAt) {
        return { ...enriched, archived: true };
      }
    }
    return enriched;
  });

  // Also suppress duplicate Paseo entries pointing to the same matched underlying session
  const matchedUnderlyingKeys = new Set<string>();
  for (const nativeSession of nativeSessions) {
    const rawNativeId =
      typeof nativeSession.nativeId === "string" && nativeSession.nativeId.trim()
        ? nativeSession.nativeId
        : nativeSession.id;
    const canonicalNativeId = normalizeNativeSessionId(nativeSession.provider, rawNativeId);
    matchedUnderlyingKeys.add(`${nativeSession.provider}\0${canonicalNativeId}`);
  }

  const unmatchedPaseo = paseoSessions.filter((paseo) => {
    if (matchedAgentIds.has(paseo.agentId)) return false;
    if (!options.includeArchivedUnmatched && (paseo.archived || paseo.archivedAt)) {
      return false;
    }
    if (paseo.underlyingSessionId) {
      const key = `${paseo.underlyingProvider}\0${paseo.underlyingSessionId}`;
      if (matchedUnderlyingKeys.has(key)) return false;
    }
    return true;
  });

  return { mergedNative, unmatchedPaseo, dedupedCount };
}
