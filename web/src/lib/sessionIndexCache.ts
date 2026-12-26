import type { SessionSummary } from './api';
import type { SessionIndexWarning } from './sessionIndexWarnings';
import { MEMORY_TRIM_EVENT } from './transcriptWindow';

/**
 * Navigation-level session snapshots. A remount may paint cached rows
 * immediately while a stale snapshot refreshes in the background.
 */
export interface SessionIndexSnapshot {
  sessionsByHost: Map<string, SessionSummary[]>;
  knownSessionsByHost: Map<string, SessionSummary[]>;
  warnings: SessionIndexWarning[];
  fetchedAt: number;
  stale: boolean;
}

interface SessionIndexCacheEntry extends SessionIndexSnapshot {
  userId: string;
  filterKey: string;
}

export const SESSION_INDEX_FRESH_MS = 30_000;
export const SESSION_INDEX_RETENTION_MS = 5 * 60_000;
export const MAX_SESSION_INDEX_CACHE_ENTRIES = 16;
const TRIM_KEEP_RECENT_ENTRIES = 2;

const cache = new Map<string, SessionIndexCacheEntry>();
let trimListenerAttached = false;

function ensureTrimListener(): void {
  if (trimListenerAttached || typeof window === 'undefined') return;
  trimListenerAttached = true;
  window.addEventListener(MEMORY_TRIM_EVENT, () => {
    trimSessionIndexCache();
  });
}

ensureTrimListener();

function copyHostMap(
  source: ReadonlyMap<string, SessionSummary[]>,
): Map<string, SessionSummary[]> {
  return new Map(
    [...source.entries()].map(([hostId, sessions]) => [hostId, sessions.slice()]),
  );
}

export function sessionIndexCacheKey(
  userId: string,
  filterKey: string,
): string {
  return `${userId}\u0000${filterKey}`;
}

export function readSessionIndexCache(
  userId: string,
  filterKey: string,
  now = Date.now(),
): SessionIndexSnapshot | null {
  const key = sessionIndexCacheKey(userId, filterKey);
  const entry = cache.get(key);
  if (!entry) return null;
  const age = Math.max(0, now - entry.fetchedAt);
  if (age > SESSION_INDEX_RETENTION_MS) {
    cache.delete(key);
    return null;
  }
  return {
    sessionsByHost: copyHostMap(entry.sessionsByHost),
    knownSessionsByHost: copyHostMap(entry.knownSessionsByHost),
    warnings: entry.warnings.slice(),
    fetchedAt: entry.fetchedAt,
    stale: age > SESSION_INDEX_FRESH_MS,
  };
}

export function writeSessionIndexCache(
  userId: string,
  filterKey: string,
  snapshot: {
    sessionsByHost: ReadonlyMap<string, SessionSummary[]>;
    knownSessionsByHost: ReadonlyMap<string, SessionSummary[]>;
    warnings: readonly SessionIndexWarning[];
  },
  now = Date.now(),
): SessionIndexSnapshot {
  const key = sessionIndexCacheKey(userId, filterKey);
  cache.delete(key);
  cache.set(key, {
    userId,
    filterKey,
    sessionsByHost: copyHostMap(snapshot.sessionsByHost),
    knownSessionsByHost: copyHostMap(snapshot.knownSessionsByHost),
    warnings: snapshot.warnings.slice(),
    fetchedAt: now,
    stale: false,
  });
  while (cache.size > MAX_SESSION_INDEX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return {
    sessionsByHost: copyHostMap(snapshot.sessionsByHost),
    knownSessionsByHost: copyHostMap(snapshot.knownSessionsByHost),
    warnings: snapshot.warnings.slice(),
    fetchedAt: now,
    stale: false,
  };
}

export function trimSessionIndexCache(now = Date.now()): number {
  let evicted = 0;
  for (const [key, entry] of [...cache.entries()]) {
    if (now - entry.fetchedAt > SESSION_INDEX_FRESH_MS) {
      cache.delete(key);
      evicted += 1;
    }
  }
  if (cache.size > TRIM_KEEP_RECENT_ENTRIES) {
    const sorted = [...cache.entries()].sort((left, right) => left[1].fetchedAt - right[1].fetchedAt);
    while (sorted.length > TRIM_KEEP_RECENT_ENTRIES) {
      const oldest = sorted.shift();
      if (!oldest) break;
      if (cache.delete(oldest[0])) evicted += 1;
    }
  }
  return evicted;
}

export function invalidateSessionIndexCache(
  userId?: string,
  filterKey?: string,
): void {
  if (userId && filterKey) {
    cache.delete(sessionIndexCacheKey(userId, filterKey));
    return;
  }
  for (const [key, entry] of cache) {
    if (userId && entry.userId !== userId) continue;
    cache.delete(key);
  }
}

export function sessionIndexCacheSize(): number {
  return cache.size;
}
