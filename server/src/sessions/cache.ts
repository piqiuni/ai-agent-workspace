import { BoundedCache } from "../boundedCache.js";
import type { SessionReadResult, SessionSummary } from "./types.js";

const SUMMARY_CACHE_ENTRIES = 512;
const summaryCache = new BoundedCache<string, SessionSummary>({
  maxEntries: SUMMARY_CACHE_ENTRIES,
});

export function rememberSummary(hostId: string, threadId: string, summary: SessionSummary): void {
  summaryCache.set(`${hostId}:${threadId}`, summary);
}

export function cachedSummary(hostId: string, threadId: string): SessionSummary | null {
  return summaryCache.get(`${hostId}:${threadId}`) ?? null;
}

export function updateSummaryLastTurnStatus(
  hostId: string,
  threadId: string,
  lastTurnStatus: string | null,
): void {
  const cachedSummaryEntry = summaryCache.get(`${hostId}:${threadId}`);
  if (cachedSummaryEntry) cachedSummaryEntry.lastTurnStatus = lastTurnStatus;
}

export function updateSummaryActivity(
  hostId: string,
  threadId: string,
  activityAt: number | null,
  lastTurnStatus: string | null,
): void {
  const cachedSummaryEntry = summaryCache.get(`${hostId}:${threadId}`);
  if (!cachedSummaryEntry) return;
  if (activityAt !== null) {
    cachedSummaryEntry.updatedAt = Math.max(
      cachedSummaryEntry.updatedAt ?? 0,
      activityAt,
    );
  }
  cachedSummaryEntry.lastTurnStatus = lastTurnStatus;
}

export interface SessionCacheEntry {
  at: number;
  value: SessionReadResult;
  version?: string;
}

const sessionCache = new Map<string, SessionCacheEntry>();
export const MAX_SESSION_CACHE_ENTRIES = 32;
export const SESSION_CACHE_STALE_TTL_MS = 10 * 60_000;

export function getSessionCacheEntry(key: string): SessionCacheEntry | undefined {
  return sessionCache.get(key);
}

export function rememberSession(key: string, entry: SessionCacheEntry): void {
  sessionCache.delete(key);
  sessionCache.set(key, entry);
  while (sessionCache.size > MAX_SESSION_CACHE_ENTRIES) {
    const oldestKey = sessionCache.keys().next().value;
    if (oldestKey === undefined) break;
    sessionCache.delete(oldestKey);
  }
}

export function invalidateSessionCache(hostId: string, threadId: string): boolean {
  return sessionCache.delete(`${hostId}:${threadId}`);
}

export function cachedSession(hostId: string, threadId: string): SessionReadResult | null {
  return sessionCache.get(`${hostId}:${threadId}`)?.value ?? null;
}

export function sessionCacheStats(): { entries: number } {
  return { entries: sessionCache.size };
}

export function pruneSessionCache(
  shouldEvict: (entry: {
    key: string;
    hostId: string;
    threadId: string;
    cwd: string | null;
    at: number;
  }) => boolean,
): { evicted: number; remaining: number } {
  let evicted = 0;
  for (const [key, entry] of [...sessionCache.entries()]) {
    const sep = key.indexOf(":");
    const hostId = sep >= 0 ? key.slice(0, sep) : "";
    const threadId = sep >= 0 ? key.slice(sep + 1) : entry.value.session.id;
    if (
      shouldEvict({
        key,
        hostId,
        threadId,
        cwd: entry.value.session.cwd ?? null,
        at: entry.at,
      })
    ) {
      sessionCache.delete(key);
      evicted += 1;
    }
  }
  return { evicted, remaining: sessionCache.size };
}
