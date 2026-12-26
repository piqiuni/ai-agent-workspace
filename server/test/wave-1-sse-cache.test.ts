import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-wave1-cache-"));
process.env.CODEX_HUB_DATA = tempRoot;
process.env.CODEX_HUB_SECRET = "wave-1-cache-test-secret";

const { BoundedCache } = await import("../src/boundedCache.js");
const {
  MAX_SESSION_CACHE_ENTRIES,
  pruneSessionCache,
  rememberSession,
  sessionCacheStats,
} = await import("../src/sessions/cache.js");
const {
  pruneSessionIndexSnapshots,
  sessionIndexSnapshotStats,
} = await import("../src/sessionIndex.js");
const { registerBuiltinCacheReclaimTargets } = await import(
  "../src/sessionReclaimTargets.js"
);
const {
  getMemoryReclaimStats,
  runMemoryReclaim,
} = await import("../src/memoryReclaim.js");

after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* Windows may keep the test SQLite handle open until process exit. */
  }
});

function makeReadResult(id: string, cwd: string | null) {
  return {
    session: {
      id,
      title: id,
      cwd,
      nativeProjectId: null,
      projectId: null,
      source: null,
      updatedAt: null,
      createdAt: null,
      status: "idle" as const,
      model: null,
      reasoningEffort: null,
      preview: null,
      liveOwner: null,
      ownership: "unknown" as const,
      rolloutPath: null,
    },
    turns: [],
    nextCursor: null,
    warning: null,
    usage: null,
  };
}

test("sessionCache enforces cap and reclaims archived or stale entries while preserving active", () => {
  pruneSessionCache(() => true);
  const now = 1_000_000_000;
  for (let i = 0; i < MAX_SESSION_CACHE_ENTRIES + 8; i += 1) {
    rememberSession(`h1:s-${i}`, {
      at: now + i,
      value: makeReadResult(`s-${i}`, `/repo/${i}`),
    });
  }
  assert.equal(sessionCacheStats().entries, MAX_SESSION_CACHE_ENTRIES);
  pruneSessionCache(() => true);

  const gzipCache = new BoundedCache<string, { at: number; body: Buffer }>({
    maxEntries: 8,
    maxBytes: 1024,
    sizeOf: (entry) => entry.body.byteLength,
  });
  registerBuiltinCacheReclaimTargets(gzipCache);

  rememberSession("h1:active", { at: now - 99_999_999, value: makeReadResult("active", "/active") });
  rememberSession("h1:archived", { at: now, value: makeReadResult("archived", "/archived") });
  rememberSession("h1:stale", { at: now - 20 * 60_000, value: makeReadResult("stale", "/stale") });

  const result = runMemoryReclaim({
    context: {
      now,
      archivedWorkspaceIds: new Set(),
      archivedWorkspaceCwds: new Set(),
      archivedSessionKeys: new Set(["h1:archived"]),
      activeSessionKeys: new Set(["h1:active"]),
      closedAgentIds: new Set(),
    },
  });
  assert.equal(result.byTarget.sessionCache?.evicted, 2);
  assert.equal(result.byTarget.sessionCache?.remaining, 1);
  const stats = getMemoryReclaimStats();
  assert.ok(stats.caches.sessionCache);
  assert.ok(stats.caches.sessionIndexSnapshots);
  assert.equal(pruneSessionIndexSnapshots(now).evicted, 0);
  assert.equal(sessionIndexSnapshotStats().entries, 0);
  pruneSessionCache(() => true);
});
