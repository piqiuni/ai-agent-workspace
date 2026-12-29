import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-perf-slim-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "hub-data");
process.env.CODEX_HUB_SECRET = "perf-slim-test-secret";
fs.mkdirSync(process.env.CODEX_HUB_DATA, { recursive: true });

const dbMod = await import("../src/db.js");
const {
  clearAgySummariesDbCache,
  loadAgySummaryDbRow,
} = await import("../src/sessions/localSessionUtils.js");
const { LocalAgyTranscriptTailer } = await import("../src/sessions/localAgyTail.js");
const { createLiveHostSpeedAggregator } = await import("../src/usage/liveHostSpeedAggregator.js");
const { getSpeedSnapshot, resetSpeedTracker } = await import("../src/usage/speedTracker.js");
const {
  pruneAllStorageDirLedgers,
  upsertStorageDirLedgerBatch,
} = await import("../src/db/deviceStorageSchema.js");
const {
  DEFAULT_MEMORY_RECLAIM_BUDGETS,
} = await import("../src/memoryReclaim.js");
const { HostConnection } = await import("../src/rpc/host-connection.js");
const {
  closeWindowsPinnedImageReaderHost,
  prewarmWindowsPinnedImageReader,
  runWindowsPinnedImageReader,
} = await import("../src/windowsPinnedImageReader.js");

const user = dbMod.createUser({
  id: "u-perf-slim",
  username: "perf-slim-user",
  passwordHash: "secret-pass",
  role: "admin",
});

test("DEFAULT_MEMORY_RECLAIM_BUDGETS enforces tightened reclaim ceilings", () => {
  assert.equal(DEFAULT_MEMORY_RECLAIM_BUDGETS.maxCachedDiffs, 32);
  assert.equal(DEFAULT_MEMORY_RECLAIM_BUDGETS.maxCachedDiffBytes, 8 * 1024 * 1024);
  assert.equal(DEFAULT_MEMORY_RECLAIM_BUDGETS.staleEntryTtlMs, 10 * 60 * 1000);
  assert.equal(DEFAULT_MEMORY_RECLAIM_BUDGETS.pruneIntervalMs, 2 * 60 * 1000);
  assert.equal(DEFAULT_MEMORY_RECLAIM_BUDGETS.maxGzipCacheEntries, 64);
  assert.equal(DEFAULT_MEMORY_RECLAIM_BUDGETS.maxGzipCacheBytes, 12 * 1024 * 1024);
});

test("loadAgySummaryDbRow performs point lookup with or without conversations_fts", () => {
  clearAgySummariesDbCache();
  const agyRoot = path.join(tempRoot, "agy-point");
  const brainDir = path.join(agyRoot, "brain");
  fs.mkdirSync(brainDir, { recursive: true });
  const dbPath = path.join(agyRoot, "conversation_summaries.db");

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT,
      is_subagent INTEGER
    );
    CREATE TABLE conversations_fts (
      conversation_id TEXT,
      archived INTEGER
    );
  `);
  db.prepare(
    "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)",
  ).run("conv-a", "Alpha", "Preview A", JSON.stringify(["file:///C:/repo/alpha"]), "", 0);
  db.prepare(
    "INSERT INTO conversations_fts VALUES (?, ?)",
  ).run("conv-a", 1);
  db.prepare(
    "INSERT INTO conversations_fts VALUES (?, ?)",
  ).run("conv-fts-only", 1);
  db.close();

  const rowA = loadAgySummaryDbRow(brainDir, "conv-a");
  assert.ok(rowA);
  assert.equal(rowA.title, "Alpha");
  assert.equal(rowA.preview, "Preview A");
  assert.equal(rowA.archived, true);
  assert.equal(rowA.internal, false);

  const ftsOnly = loadAgySummaryDbRow(brainDir, "conv-fts-only");
  assert.ok(ftsOnly);
  assert.equal(ftsOnly.archived, true);

  assert.equal(loadAgySummaryDbRow(brainDir, "missing-id"), undefined);

  // Also test minimal table without conversations_fts
  const minRoot = path.join(tempRoot, "agy-point-min");
  const minBrain = path.join(minRoot, "brain");
  fs.mkdirSync(minBrain, { recursive: true });
  const minDb = new DatabaseSync(path.join(minRoot, "conversation_summaries.db"));
  minDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      workspace_uris TEXT
    );
  `);
  minDb.prepare(
    "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)",
  ).run("conv-min", "Minimal", "P", "");
  minDb.close();
  const minRow = loadAgySummaryDbRow(minBrain, "conv-min");
  assert.equal(minRow?.title, "Minimal");
  assert.equal(minRow?.archived, false);
});

test("LocalAgyTranscriptTailer skips unchanged idle rebuilds and wakes on file growth", () => {
  const brainDir = path.join(tempRoot, "agy-tail-brain");
  const convId = "11111111-2222-3333-4444-555555555555";
  const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const transcript = path.join(logsDir, "transcript_full.jsonl");
  const oldTime = new Date(1_700_000_000_000);
  fs.writeFileSync(
    transcript,
    `${JSON.stringify({ type: "USER_INPUT", content: "hello", timestamp: oldTime.toISOString() })}\n`,
  );
  fs.utimesSync(transcript, oldTime, oldTime);

  let now = 1_700_000_600_000;
  let enrichCalls = 0;
  const tailer = new LocalAgyTranscriptTailer({
    conversationId: convId,
    brainDir,
    now: () => now,
    enrichSession: (s) => {
      enrichCalls += 1;
      return s;
    },
  });
  const init = tailer.initialSnapshot();
  assert.equal(init.session.status, "idle");
  assert.equal(enrichCalls, 1);

  // Within IDLE_STATUS_CHECK_INTERVAL_MS (6s): zero snapshot rebuilds
  now += 1_200;
  assert.equal(tailer.poll(), null);
  now += 1_200;
  assert.equal(tailer.poll(), null);
  assert.equal(enrichCalls, 1, "must not call buildSnapshot/enrichSession while idle and unchanged");

  // Past 6s while still idle: checks activity directly, still avoids buildSnapshot
  now += 5_000;
  assert.equal(tailer.poll(), null);
  assert.equal(enrichCalls, 1, "must not rebuild snapshot when idle status is unchanged");

  // Appending new transcript data wakes immediately and rebuilds snapshot
  now += 1_000;
  fs.appendFileSync(
    transcript,
    `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "world", timestamp: new Date(now).toISOString() })}\n`,
  );
  const tick = tailer.poll();
  assert.ok(tick);
  assert.equal(tick.grew, true);
  assert.equal(enrichCalls, 2);
});

test("liveHostSpeedAggregator throttles full dir discovery while still direct-statting locked AGY convs", () => {
  resetSpeedTracker();
  const base = path.join(tempRoot, "agg-throttle");
  const codexHome = path.join(base, "codex");
  const claudeHome = path.join(base, "claude");
  const agyBrain = path.join(base, "agy-brain");
  const agyPresence = path.join(base, "agy-presence");
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "29"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects"), { recursive: true });
  fs.mkdirSync(agyBrain, { recursive: true });
  fs.mkdirSync(agyPresence, { recursive: true });

  const host = dbMod.insertHost(user.id, "perf-throttle-host", {
    name: "win",
    kind: "local",
    codexHome,
    claudeHome,
    enabled: true,
  });

  let now = 1_800_000_000_000;
  const agg = createLiveHostSpeedAggregator({
    listHosts: () => [host],
    agyBrainDir: agyBrain,
    agyPresenceDir: agyPresence,
    now: () => now,
    pollIntervalMs: 60_000,
    discoveryIntervalMs: 20_000,
  });
  const release = agg.acquireStream(user.id);
  try {
    // Initial poll performs full discovery (empty)
    agg.pollNow();

    // Add an unlocked Codex file within the 20s throttle window: should NOT be scanned yet
    now += 2_000;
    const codexFile = path.join(
      codexHome,
      "sessions",
      "2026",
      "12",
      "29",
      "rollout-2026-12-29-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl",
    );
    fs.writeFileSync(
      codexFile,
      `${JSON.stringify({ timestamp: new Date(now).toISOString(), type: "event_msg", payload: { type: "task_started" } })}\n`,
    );
    fs.utimesSync(codexFile, new Date(now), new Date(now));

    // Add a LOCKED AGY conversation within the 20s throttle window: MUST be discovered immediately via direct stat
    const agyLogs = path.join(agyBrain, "locked-direct-1", ".system_generated", "logs");
    fs.mkdirSync(agyLogs, { recursive: true });
    fs.writeFileSync(
      path.join(agyLogs, "transcript_full.jsonl"),
      `${JSON.stringify({ model: "gemini-4-neon", input_tokens: 10, output_tokens: 5, total_tokens: 15 })}\n`,
    );
    fs.writeFileSync(path.join(agyPresence, "locked-direct-1.lock"), "999");

    agg.pollNow();
    const mid = getSpeedSnapshot(user.id, now);
    const midIds = new Set(mid.activeSessions.filter((s) => s.active).map((s) => s.sessionId));
    assert.ok(midIds.has("agy:locked-direct-1"), "locked AGY conv must be picked up immediately");
    assert.equal(midIds.has("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), false, "unlocked codex discovery must wait for discoveryIntervalMs");

    // Advance past 20s discoveryIntervalMs: unlocked Codex file is now discovered
    now += 20_000;
    agg.pollNow();
    const later = getSpeedSnapshot(user.id, now);
    const laterIds = new Set(later.activeSessions.filter((s) => s.active).map((s) => s.sessionId));
    assert.ok(laterIds.has("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), "unlocked codex file must be discovered after interval");
  } finally {
    release();
    agg.stopAll();
  }
});

test("pruneAllStorageDirLedgers trims bloated hosts to cap", () => {
  const db = new DatabaseSync(":memory:");
  const entries = Array.from({ length: 12 }, (_, idx) => ({
    dirPath: `/dir/${idx}`,
    mtimeMs: 1_700_000_000_000 + idx,
    entryCount: 1,
    bytes: (idx + 1) * 100,
    files: 1,
  }));
  upsertStorageDirLedgerBatch("u1", "h1", entries, db);
  upsertStorageDirLedgerBatch("u1", "h2", entries.slice(0, 3), db);
  const deleted = pruneAllStorageDirLedgers(5, db);
  assert.equal(deleted, 7);
  const h1Count = db.prepare("SELECT COUNT(*) AS n FROM device_storage_dir_ledger WHERE host_id = 'h1'").get() as { n: number };
  const h2Count = db.prepare("SELECT COUNT(*) AS n FROM device_storage_dir_ledger WHERE host_id = 'h2'").get() as { n: number };
  assert.equal(h1Count.n, 5);
  assert.equal(h2Count.n, 3);
  db.close();
});

test("HostConnection canSleepForIdle & sleepForIdle release idle local transport safely", () => {
  const host = dbMod.insertHost(user.id, "perf-idle-conn", {
    name: "local-idle",
    kind: "local",
    enabled: true,
  });
  let closeCalls = 0;
  const fakeTransport = {
    closed: false,
    close() {
      this.closed = true;
      closeCalls += 1;
    },
    setHandlers() {},
    request: async () => ({}),
    notify() {},
    respond() {},
  };
  const conn = new HostConnection(host);
  // Inject fake connected transport via private fields for deterministic lifecycle check
  const internal = conn as unknown as {
    transport: typeof fakeTransport | null;
    activeConnectionEpoch: string | null;
    lastUsedAt: number;
    activeTurnKeys: Set<string>;
  };
  internal.transport = fakeTransport;
  internal.activeConnectionEpoch = "epoch-1";
  internal.lastUsedAt = 1_000;

  assert.equal(conn.canSleepForIdle(5_000, 10_000), false, "not yet idle");
  assert.equal(conn.canSleepForIdle(20_000, 10_000), true, "idle with no listeners/turns");

  // Active subscriber blocks idle sleep
  const unsub = conn.subscribe(() => {});
  assert.equal(conn.canSleepForIdle(20_000, 10_000), false, "subscriber must block sleep");
  unsub();

  // Active turn blocks idle sleep
  internal.activeTurnKeys.add("t1:turn1");
  assert.equal(conn.canSleepForIdle(20_000, 10_000), false, "active turn must block sleep");
  internal.activeTurnKeys.clear();

  conn.sleepForIdle();
  assert.equal(closeCalls, 1);
  assert.equal(conn.connected, false);
  assert.equal(conn.state.status, "unknown");
});

test("windowsPinnedImageReader shuts down idle host and lazily respawns on next use", async () => {
  if (process.platform !== "win32") return;
  let compiles = 0;
  const onCompile = () => {
    compiles += 1;
  };
  try {
    await closeWindowsPinnedImageReaderHost();
    await prewarmWindowsPinnedImageReader({ idleTimeoutMs: 250, onCompile });
    assert.equal(compiles, 1);

    await new Promise((resolve) => setTimeout(resolve, 650));

    await prewarmWindowsPinnedImageReader({ idleTimeoutMs: 0, onCompile });
    assert.equal(compiles, 2, "idle host should have exited and respawned cleanly");

    // Also verify runWindowsPinnedImageReader schedules idle exit AFTER drainWorkQueue clears activeWork
    const sampleRoot = path.join(tempRoot, "pinned-img-root");
    fs.mkdirSync(sampleRoot, { recursive: true });
    await runWindowsPinnedImageReader(sampleRoot, "missing.png", 1024, {
      idleTimeoutMs: 250,
      onCompile,
    });
    assert.equal(compiles, 2, "reuses warm host while active");

    await new Promise((resolve) => setTimeout(resolve, 650));

    await runWindowsPinnedImageReader(sampleRoot, "missing.png", 1024, {
      idleTimeoutMs: 0,
      onCompile,
    });
    assert.equal(compiles, 3, "host must exit after runWindowsPinnedImageReader idle TTL and respawn");
  } finally {
    await closeWindowsPinnedImageReaderHost();
  }
});
