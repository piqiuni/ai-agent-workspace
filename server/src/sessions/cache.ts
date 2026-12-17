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
const MAX_SESSION_CACHE_ENTRIES = 64;

export function getSessionCacheEntry(key: string): SessionCacheEntry | undefined {
  return sessionCache.get(key);
}

export function rememberSession(key: string, entry: SessionCacheEntry): void {
  sessionCache.set(key, entry);
  while (sessionCache.size > MAX_SESSION_CACHE_ENTRIES) {
    const oldest = [...sessionCache.entries()].sort(
      (left, right) => left[1].at - right[1].at,
    )[0];
    if (!oldest) break;
    sessionCache.delete(oldest[0]);
  }
}

export function cachedSession(hostId: string, threadId: string): SessionReadResult | null {
  return sessionCache.get(`${hostId}:${threadId}`)?.value ?? null;
}
