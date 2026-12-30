import { BoundedCache } from "./boundedCache.js";

const inFlight = new Map<string, Promise<unknown>>();

/**
 * Pure-read single-flight deduplication.
 * Errors are never cached and propagate to every waiting caller.
 */
export function singleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const task = Promise.resolve()
    .then(fn)
    .finally(() => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    });
  inFlight.set(key, task);
  return task;
}

export interface SwrReadCacheOptions<T> {
  id: string;
  maxEntries: number;
  maxBytes?: number;
  freshTtlMs: number;
  staleTtlMs: number;
  sizeOf?: (value: T) => number;
  now?: () => number;
  onRefreshError?: (code: string) => void;
}

interface SwrCacheEntry<T> {
  value: T;
  storedAt: number;
}

export interface SwrReadCacheStats {
  id: string;
  entries: number;
  bytes: number;
  hitsFresh: number;
  hitsStale: number;
  misses: number;
  backgroundRefreshErrors: number;
}

export interface SwrReadCache<T> {
  read: (tenantKey: string, loader: () => Promise<T>, options?: { bypass?: boolean }) => Promise<T>;
  invalidatePrefix: (prefix: string) => number;
  clear: () => void;
  stats: () => SwrReadCacheStats;
}

function safeErrorCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code).slice(0, 40);
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name) return name.slice(0, 40);
  }
  return "refresh_failed";
}

function assertTenantKey(key: string): void {
  const sep = key.indexOf(":");
  if (sep <= 0 || sep >= key.length - 1) {
    throw new Error("readCache key must be prefixed with non-empty tenant userId:");
  }
}

/**
 * Bounded, tenant-keyed stale-while-revalidate read cache with single-flight coalescing.
 * Strictly for idempotent read-only queries; never cache or replay mutations.
 */
export function createSwrReadCache<T>(options: SwrReadCacheOptions<T>): SwrReadCache<T> {
  const nowFn = options.now ?? (() => Date.now());
  const cache = new BoundedCache<string, SwrCacheEntry<T>>({
    maxEntries: options.maxEntries,
    maxBytes: options.maxBytes ?? Math.max(options.maxEntries * 64 * 1024, 256 * 1024),
    sizeOf: (entry) => (options.sizeOf ? Math.max(1, options.sizeOf(entry.value)) : 1024),
  });
  let hitsFresh = 0;
  let hitsStale = 0;
  let misses = 0;
  let backgroundRefreshErrors = 0;

  const flightPrefix = `${options.id}\0`;
  const runLoad = async (tenantKey: string, loader: () => Promise<T>): Promise<T> => {
    const value = await loader();
    cache.set(tenantKey, { value, storedAt: nowFn() });
    return value;
  };

  return {
    async read(tenantKey, loader, readOpts = {}) {
      assertTenantKey(tenantKey);
      if (readOpts.bypass) {
        misses += 1;
        return await runLoad(tenantKey, loader);
      }
      const existing = cache.get(tenantKey);
      const ageMs = existing ? Math.max(0, nowFn() - existing.storedAt) : Infinity;
      if (existing && ageMs <= options.freshTtlMs) {
        hitsFresh += 1;
        return existing.value;
      }
      if (existing && ageMs <= options.staleTtlMs) {
        hitsStale += 1;
        void singleFlight(`${flightPrefix}${tenantKey}`, () => runLoad(tenantKey, loader)).catch((err) => {
          backgroundRefreshErrors += 1;
          options.onRefreshError?.(safeErrorCode(err));
        });
        return existing.value;
      }
      misses += 1;
      return await singleFlight(`${flightPrefix}${tenantKey}`, () => runLoad(tenantKey, loader));
    },
    invalidatePrefix(prefix) {
      let removed = 0;
      for (const key of [...cache.keys()]) {
        if (key.startsWith(prefix)) {
          cache.delete(key);
          removed += 1;
        }
      }
      return removed;
    },
    clear() {
      cache.clear();
    },
    stats() {
      return {
        id: options.id,
        entries: cache.size,
        bytes: cache.byteSize,
        hitsFresh,
        hitsStale,
        misses,
        backgroundRefreshErrors,
      };
    },
  };
}
