import type { SessionSummary } from './api';
import type { SessionIndexWarning } from './sessionIndexWarnings';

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

const cache = new Map<string, SessionIndexCacheEntry>();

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
  cache.set(key, {
    userId,
    filterKey,
    sessionsByHost: copyHostMap(snapshot.sessionsByHost),
    knownSessionsByHost: copyHostMap(snapshot.knownSessionsByHost),
    warnings: snapshot.warnings.slice(),
    fetchedAt: now,
    stale: false,
  });
  return {
    sessionsByHost: copyHostMap(snapshot.sessionsByHost),
    knownSessionsByHost: copyHostMap(snapshot.knownSessionsByHost),
    warnings: snapshot.warnings.slice(),
    fetchedAt: now,
    stale: false,
  };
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
