import type { BoundedCache } from "./boundedCache.js";
import { hasActiveCodexTerminalsForHost } from "./codexTerminal/launch.js";
import {
  observedManagedConnectionStats,
  reapIdleLocalConnections,
} from "./hub.js";
import { acpPoolStats } from "./providers/acp.js";
import { registerMemoryReclaimTarget } from "./memoryReclaim.js";
import {
  pruneSessionCache,
  SESSION_CACHE_STALE_TTL_MS,
  sessionCacheStats,
} from "./sessions/cache.js";
import {
  pruneSessionIndexSnapshots,
  sessionIndexSnapshotStats,
} from "./sessionIndex.js";

function normalizeCwd(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!trimmed) return null;
  return /^[A-Za-z]:/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

export function registerBuiltinCacheReclaimTargets(
  gzipCache: BoundedCache<string, { at: number; body: Buffer }>,
): void {
  registerMemoryReclaimTarget({
    id: "gzipAssets",
    prune: (_ctx, budgets) => {
      const overWatermark =
        gzipCache.size > Math.floor(budgets.maxGzipCacheEntries * 0.75) ||
        gzipCache.byteSize > Math.floor(budgets.maxGzipCacheBytes * 0.75);
      if (!overWatermark) {
        return { evicted: 0, remaining: gzipCache.size, bytes: gzipCache.byteSize };
      }
      const evicted = gzipCache.size;
      gzipCache.clear();
      return { evicted, remaining: 0, bytes: 0 };
    },
    stats: () => ({ entries: gzipCache.size, bytes: gzipCache.byteSize }),
  });

  registerMemoryReclaimTarget({
    id: "sessionCache",
    prune: (context, budgets) => {
      const maxAge =
        budgets.staleEntryTtlMs > 0
          ? Math.min(budgets.staleEntryTtlMs, SESSION_CACHE_STALE_TTL_MS)
          : SESSION_CACHE_STALE_TTL_MS;
      return pruneSessionCache((entry) => {
        if (
          context.activeSessionKeys.has(`${entry.hostId}:${entry.threadId}`) ||
          context.activeSessionKeys.has(entry.threadId)
        ) {
          return false;
        }
        if (
          context.archivedSessionKeys.has(`${entry.hostId}:${entry.threadId}`) ||
          context.archivedSessionKeys.has(entry.threadId)
        ) {
          return true;
        }
        const normalized = normalizeCwd(entry.cwd);
        if (normalized && context.archivedWorkspaceCwds.has(normalized)) {
          return true;
        }
        return context.now - entry.at > maxAge;
      });
    },
    stats: () => sessionCacheStats(),
  });

  registerMemoryReclaimTarget({
    id: "sessionIndexSnapshots",
    prune: (context) => pruneSessionIndexSnapshots(context.now),
    stats: () => sessionIndexSnapshotStats(),
  });

  registerMemoryReclaimTarget({
    id: "idleLocalConnections",
    prune: (context) => {
      const evicted = reapIdleLocalConnections(
        context.now,
        undefined,
        hasActiveCodexTerminalsForHost,
      );
      return { evicted, remaining: observedManagedConnectionStats().entries };
    },
    stats: () => observedManagedConnectionStats(),
  });

  registerMemoryReclaimTarget({
    id: "acpSessions",
    prune: () => ({ evicted: 0, remaining: acpPoolStats().entries }),
    stats: () => ({ ...acpPoolStats() }),
  });
}
