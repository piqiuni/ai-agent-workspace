import type { ProviderId } from "../contracts.js";
import type { LocalPaseoSessionSummary } from "./localPaseoSessions.js";

const GENERIC_NATIVE_TITLE_RE =
  /^(?:AGY · [A-Za-z0-9]{4,}|Untitled\b|New (?:AGY|Codex|Claude) |Codex · |Claude · )/i;
const GENERIC_PASEO_TITLE_RE = /^Paseo · [A-Za-z0-9]{4,}$/i;
const PASEO_RUNNING_STALE_MS = 120_000;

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
  referenceActivityMs?: number | null,
  now = Date.now(),
): boolean {
  if (!paseo || paseo.status !== "running") return false;
  const newest = Math.max(paseo.updatedAt ?? 0, referenceActivityMs ?? 0);
  if (newest <= 0) return false;
  return now - newest < PASEO_RUNNING_STALE_MS;
}

export interface MergeableNativeSession {
  id: string;
  provider: ProviderId;
  nativeId?: string;
  title: string;
  cwd: string | null;
  updatedAt: number | null;
  status: string;
  model?: string | null;
  reasoningEffort?: string | null;
  liveOwner?: "hub" | "external" | null;
  ownership?: string;
  originSource?: "paseo" | null;
  paseoAgentId?: string | null;
  paseoProvider?: string | null;
  externalBusy?: boolean;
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
  const paseoRunning = isPaseoAgentActivelyRunning(paseo, nativeSession.updatedAt, now);
  const hubOwnedRunning = nativeSession.liveOwner === "hub" && nativeSession.status === "running";
  const mergedExternalBusy = !hubOwnedRunning && (nativeSession.externalBusy === true || paseoRunning);
  const mergedStatus = hubOwnedRunning
    ? "running"
    : mergedExternalBusy
      ? "running"
      : nativeSession.status;
  const mergedLiveOwner = hubOwnedRunning
    ? "hub"
    : mergedExternalBusy
      ? "external"
      : (nativeSession.liveOwner ?? null);
  const mergedUpdatedAt =
    nativeSession.updatedAt !== null || paseo.updatedAt !== null
      ? Math.max(nativeSession.updatedAt ?? 0, paseo.updatedAt ?? 0) || null
      : null;

  return {
    ...nativeSession,
    title: nextTitle,
    cwd: nativeSession.cwd || paseo.cwd || null,
    model: nativeSession.model || paseo.model || null,
    reasoningEffort: nativeSession.reasoningEffort || paseo.reasoningEffort || null,
    updatedAt: mergedUpdatedAt,
    status: mergedStatus,
    liveOwner: mergedLiveOwner,
    externalBusy: mergedExternalBusy,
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
    now?: number;
  } = {},
): {
  mergedNative: T[];
  unmatchedPaseo: LocalPaseoSessionSummary[];
  dedupedCount: number;
} {
  const now = options.now ?? Date.now();
  const paseoByUnderlying = new Map<string, LocalPaseoSessionSummary>();
  const matchedAgentIds = new Set<string>();

  for (const paseo of paseoSessions) {
    if (!paseo.underlyingSessionId) continue;
    const key = `${paseo.underlyingProvider}\0${paseo.underlyingSessionId}`;
    const existing = paseoByUnderlying.get(key);
    if (!existing || (paseo.updatedAt ?? 0) > (existing.updatedAt ?? 0)) {
      paseoByUnderlying.set(key, paseo);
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
    const paseoMatch = paseoByUnderlying.get(key) ?? null;
    if (paseoMatch) {
      matchedAgentIds.add(paseoMatch.agentId);
      dedupedCount += 1;
    }
    const savedCustomTitle = options.getCustomTitle?.(nativeSession) ?? null;
    return enrichNativeSessionWithPaseo(nativeSession, paseoMatch, { savedCustomTitle, now });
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
    if (paseo.underlyingSessionId) {
      const key = `${paseo.underlyingProvider}\0${paseo.underlyingSessionId}`;
      if (matchedUnderlyingKeys.has(key)) return false;
    }
    return true;
  });

  return { mergedNative, unmatchedPaseo, dedupedCount };
}
