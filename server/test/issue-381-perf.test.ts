import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

test("readSession coalesces concurrent timeline/list RPCs and caps default timelineLimit", async () => {
  const { readSession } = await import(distModule("sessions/read.js"));
  let calls = 0;
  let capturedLimit: number | null = null;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const connection = {
    host: {
      id: "host-coalesce",
      config: { name: "remote-fixture", kind: "ssh" as const },
    },
    async request(method: string, params: Record<string, unknown>) {
      if (method === "thread/read") {
        throw new Error("thread not loaded");
      }
      if (method === "thread/timeline/list") {
        calls += 1;
        capturedLimit = Number(params.limit ?? 0);
        await gate;
        return {
          data: [
            { type: "turnStarted", turnId: "t1", startedAt: 1_700_000_000_000 },
            {
              type: "item",
              turnId: "t1",
              item: { id: "i1", type: "userMessage", text: "hi" },
            },
            {
              type: "item",
              turnId: "t1",
              item: { id: "i2", type: "agentMessage", text: "hello" },
            },
            {
              type: "turnCompleted",
              turnId: "t1",
              status: "completed",
              completedAt: 1_700_000_001_000,
            },
          ],
        };
      }
      throw new Error(`unexpected method: ${method}`);
    },
  } as never;

  const p1 = readSession(connection, "host-coalesce", "thread-coalesce-1", {
    turns: 80,
    fresh: true,
  });
  const p2 = readSession(connection, "host-coalesce", "thread-coalesce-1", {
    turns: 80,
    fresh: true,
  });

  await new Promise((resolve) => setTimeout(resolve, 15));
  release();
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(calls, 1);
  assert.equal(capturedLimit, 4000);
  assert.equal(r1.turns.length, 1);
  assert.equal(r2.turns.length, 1);
  assert.equal(r1.turns[0]?.items.length, 2);
});

test("findLocalRolloutPath caches misses until explicitly cleared", async () => {
  const { findLocalRolloutPath, clearLocalRolloutMissCache } = await import(
    distModule("sessions/read.js")
  );
  clearLocalRolloutMissCache();

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-rollout-miss-"));
  const threadId = "99999999-8888-7777-6666-555555555555";
  try {
    // Initial lookup misses (no sessions dir yet).
    assert.equal(findLocalRolloutPath(home, threadId), null);

    // Even after creating the file, negative cache returns null within TTL.
    const dayDir = path.join(home, "sessions", "2026", "12", "18");
    fs.mkdirSync(dayDir, { recursive: true });
    const target = path.join(dayDir, `rollout-2026-12-18-${threadId}.jsonl`);
    fs.writeFileSync(target, "{}\n");
    assert.equal(findLocalRolloutPath(home, threadId), null);

    // Clearing the cache discovers the new file immediately.
    clearLocalRolloutMissCache();
    assert.equal(findLocalRolloutPath(home, threadId), target);
  } finally {
    clearLocalRolloutMissCache();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("PASEO_INDEX_TTL_MS exceeds SSE poll intervals and db core sets WAL tuning + checkpoint", async () => {
  const { PASEO_INDEX_TTL_MS } = await import(distModule("sessions/localPaseoSessions.js"));
  assert.ok(PASEO_INDEX_TTL_MS >= 10_000, `expected >= 10000ms, got ${PASEO_INDEX_TTL_MS}`);

  const { db, checkpointDatabase } = await import(distModule("db/core.js"));
  const busyTimeout = db.prepare("PRAGMA busy_timeout").get() as { timeout?: number } | undefined;
  const syncMode = db.prepare("PRAGMA synchronous").get() as { synchronous?: number } | undefined;
  const autocheckpoint = db.prepare("PRAGMA wal_autocheckpoint").get() as
    | { wal_autocheckpoint?: number }
    | undefined;

  assert.equal(Number(busyTimeout?.timeout), 5000);
  // SQLite synchronous=NORMAL is 1.
  assert.equal(Number(syncMode?.synchronous), 1);
  assert.equal(Number(autocheckpoint?.wal_autocheckpoint), 1000);
  assert.doesNotThrow(() => checkpointDatabase());
});
