import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import express from "express";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue179-"));
const dataDir = path.join(tempRoot, "hub-data");
const codexHome = path.join(tempRoot, "codex-home");
const agyBrainDir = path.join(tempRoot, "agy-brain");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "07"), { recursive: true });
fs.mkdirSync(agyBrainDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-179-test-secret";
process.env.ANTIGRAVITY_BRAIN_DIR = agyBrainDir;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const {
  prepareWindowsSpawn,
  resolveWindowsNativeExecutable,
} = await import("../src/providers/windowsShim.js");
const { buildLocalAgyResumeCommand, sendLocalAgyResumeMessage } = await import(
  "../src/providers/agy/localResume.js"
);
const { buildLocalClaudeResumeCommand } = await import("../src/providers/claude/resumeTypes.js");
const {
  clearHostActiveSpeedSessions,
  getSpeedSnapshot,
  recordSpeedEvent,
  resetSpeedTracker,
  subscribeSpeedEvents,
} = await import("../src/usage/speedTracker.js");
const {
  recordCodexNotificationSpeed,
  registerDefaultLiveSpeedProviders,
} = await import("../src/usage/liveTurnSpeedSource.js");
const { recordEphemeralNotificationMetrics } = await import(
  "../src/providers/codex/ephemeralEvents.js"
);
const { createUsageRouter } = await import("../src/routes/usage.js");
const { notifySessionUsageChanged, syncUsageForUser } = await import("../src/usage/sync.js");
const { buildUsageOverview } = await import("../src/usage/aggregation.js");

test("windowsShim unwraps npm codex.cmd/codex.ps1 to native codex.exe and node scripts with shell=false", () => {
  const shimLines = fs
    .readFileSync(path.resolve(import.meta.dirname, "..", "src", "providers", "windowsShim.ts"), "utf8")
    .split("\n").length;
  assert.ok(shimLines <= 160, `windowsShim.ts must be <= 160 lines (got ${shimLines})`);
  const root = path.join(tempRoot, "shim-test");
  const npmDir = path.join(root, "npm");
  const codexBinDir = path.join(npmDir, "node_modules", "@openai", "codex", "bin");
  const nativeDir = path.join(
    npmDir,
    "node_modules",
    "@openai",
    "codex",
    "node_modules",
    "@openai",
    "codex-win32-x64",
    "vendor",
    "x86_64-pc-windows-msvc",
    "bin",
  );
  fs.mkdirSync(codexBinDir, { recursive: true });
  fs.mkdirSync(nativeDir, { recursive: true });

  const codexJs = path.join(codexBinDir, "codex.js");
  const codexExe = path.join(nativeDir, "codex.exe");
  const codexCmd = path.join(npmDir, "codex.cmd");
  const codexPs1 = path.join(npmDir, "codex.ps1");
  fs.writeFileSync(codexJs, "// stub");
  fs.writeFileSync(codexExe, "");
  fs.writeFileSync(
    codexCmd,
    '@ECHO off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
  );
  fs.writeFileSync(
    codexPs1,
    '& "$basedir/node$exe" "$basedir/node_modules/@openai/codex/bin/codex.js" $args\n',
  );

  assert.equal(
    resolveWindowsNativeExecutable(codexCmd, { platform: "win32", arch: "x64" }),
    codexExe,
  );
  assert.equal(
    resolveWindowsNativeExecutable(codexPs1, { platform: "win32", arch: "x64" }),
    codexExe,
  );
  assert.equal(
    resolveWindowsNativeExecutable("codex", { platform: "win32", arch: "x64", envPath: npmDir }),
    codexExe,
  );

  const codexSpec = prepareWindowsSpawn(codexPs1, ["app-server", "--stdio"], {
    platform: "win32",
    arch: "x64",
    nodeExecPath: "C:\\Program Files\\nodejs\\node.exe",
  });
  assert.deepEqual(codexSpec, {
    command: codexExe,
    args: ["app-server", "--stdio"],
    shell: false,
    windowsHide: true,
  });

  // Generic npm CLI wrapper (.cmd -> .js) runs directly via node.exe without cmd.exe.
  const genericJs = path.join(npmDir, "node_modules", "demo-cli", "cli.js");
  const genericCmd = path.join(npmDir, "demo.cmd");
  fs.mkdirSync(path.dirname(genericJs), { recursive: true });
  fs.writeFileSync(genericJs, "// cli");
  fs.writeFileSync(genericCmd, '"%dp0%\\node_modules\\demo-cli\\cli.js" %*\r\n');

  const genericSpec = prepareWindowsSpawn(genericCmd, ["--version"], {
    platform: "win32",
    nodeExecPath: "C:\\nodejs\\node.exe",
  });
  assert.deepEqual(genericSpec, {
    command: "C:\\nodejs\\node.exe",
    args: [genericJs, "--version"],
    shell: false,
    windowsHide: true,
  });

  // Empty test stubs must never falsely resolve.
  const emptyCmd = path.join(npmDir, "empty.cmd");
  fs.writeFileSync(emptyCmd, "");
  assert.equal(resolveWindowsNativeExecutable(emptyCmd, { platform: "win32" }), null);

  if (process.platform === "win32") {
    const agyCmd = path.join(npmDir, "agy.cmd");
    const agyJs = path.join(npmDir, "node_modules", "agy-cli", "index.js");
    fs.mkdirSync(path.dirname(agyJs), { recursive: true });
    fs.writeFileSync(agyJs, "// agy");
    fs.writeFileSync(agyCmd, '"%dp0%\\node_modules\\agy-cli\\index.js" %*\r\n');

    const agyBuilt = buildLocalAgyResumeCommand({
      hostConfig: { name: "local", kind: "local" },
      conversationId: "1111aaaa-2222-3333-4444-555566667777",
      prompt: "hi",
      binaryOverride: agyCmd,
    });
    assert.equal(agyBuilt.shell, false);
    assert.equal(agyBuilt.command, process.execPath);
    assert.equal(agyBuilt.args[0], agyJs);

    const claudeBuilt = buildLocalClaudeResumeCommand({
      hostConfig: { name: "local", kind: "local" },
      sessionId: "1111aaaa-2222-3333-4444-555566667777",
      binaryOverride: genericCmd,
    });
    assert.equal(claudeBuilt.shell, false);
    assert.equal(claudeBuilt.command, process.execPath);
    assert.equal(claudeBuilt.args[0], genericJs);
  }
});

test("speedTracker notifies subscribers, handles Codex nested tokenUsage + AGY stream deltas, and exposes /speed/stream SSE", async () => {
  resetSpeedTracker();
  const user = dbMod.createUser({
    id: "user-speed-179",
    username: "speed-user-179",
    passwordHash: authMod.hashPassword("pass-179"),
    role: "member",
  });
  const token = authMod.createSessionToken(user.id);
  const host = dbMod.insertHost(user.id, "host-speed-179", {
    name: "Local Speed Box",
    kind: "local",
    codexHome,
    enabled: true,
  });

  let subscriberCalls = 0;
  const unsub = subscribeSpeedEvents(user.id, () => {
    subscriberCalls += 1;
  });

  // 1. Codex ephemeral notification metrics: immediate active + nested tokenUsage.total + delta
  recordEphemeralNotificationMetrics({
    userId: user.id,
    host,
    threadId: "codex-thread-1",
    model: "gpt-5.2",
    shuttingDown: false,
    notification: { method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "t1" } } },
  });
  assert.equal(getSpeedSnapshot(user.id).activeConcurrency, 1);
  assert.ok(subscriberCalls >= 1);

  recordEphemeralNotificationMetrics({
    userId: user.id,
    host,
    threadId: "codex-thread-1",
    model: "gpt-5.2",
    shuttingDown: false,
    notification: {
      method: "item/agentMessage/delta",
      params: { delta: "This is sixteen chars" },
    },
  });
  recordEphemeralNotificationMetrics({
    userId: user.id,
    host,
    threadId: "codex-thread-1",
    model: "gpt-5.2",
    shuttingDown: false,
    notification: {
      method: "thread/tokenUsage/updated",
      params: { tokenUsage: { total: { outputTokens: 120, totalTokens: 600 } } },
    },
  });
  const midSnap = getSpeedSnapshot(user.id);
  assert.ok(midSnap.outputTokens60s > 0);
  assert.ok(midSnap.currentTps > 0);

  recordEphemeralNotificationMetrics({
    userId: user.id,
    host,
    threadId: "codex-thread-1",
    model: "gpt-5.2",
    shuttingDown: false,
    notification: {
      method: "turn/completed",
      params: { threadId: "codex-thread-1", turn: { id: "t1", status: "completed" } },
    },
  });
  assert.equal(getSpeedSnapshot(user.id).activeConcurrency, 0);

  // 2. AGY resume turn immediately emits active: true on start, parses delta + nested usage, and active: false on close
  const fakeChild = new EventEmitter() as unknown as ChildProcessWithoutNullStreams & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    pid: number;
    kill: () => boolean;
  };
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  fakeChild.stdin = new PassThrough();
  fakeChild.pid = 424242;
  fakeChild.kill = () => true;

  const agyConvId = "aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const agyLogsDir = path.join(agyBrainDir, agyConvId, ".system_generated", "logs");
  fs.mkdirSync(agyLogsDir, { recursive: true });
  const agyLogFile = path.join(agyLogsDir, "transcript.jsonl");
  const oldTime = Date.now() - 60_000;
  fs.writeFileSync(
    agyLogFile,
    `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", created_at: new Date(oldTime).toISOString(), content: "ok" })}\n`,
  );
  fs.utimesSync(agyLogFile, new Date(oldTime), new Date(oldTime));

  await sendLocalAgyResumeMessage({
    userId: user.id,
    host,
    conversationId: agyConvId,
    text: "hello speed",
    model: "gemini-2.5-pro",
    brainDir: agyBrainDir,
    paseoDir: path.join(tempRoot, "no-paseo"),
    binaryOverride: "agy",
    spawnGraceMs: 15,
    spawnFn: () => fakeChild,
  });

  // Immediately active before any stdout line arrives.
  assert.equal(getSpeedSnapshot(user.id).activeConcurrency, 1);

  fakeChild.stdout.write(`${JSON.stringify({ event: "assistant", delta: { text: "Streaming reply tokens here" } })}\n`);
  fakeChild.stdout.write(`${JSON.stringify({ planner_response: { usage: { output_tokens: 90, total_tokens: 300 } } })}\n`);
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(getSpeedSnapshot(user.id).outputTokens60s > midSnap.outputTokens60s);

  fakeChild.emit("close", 0, null);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(getSpeedSnapshot(user.id).activeConcurrency, 0);
  unsub();

  // 3. GET /api/usage/speed/stream delivers SSE initial + live speed update
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const header = req.headers.cookie ?? "";
    const parsed: Record<string, string> = {};
    for (const part of header.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) parsed[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = parsed;
    next();
  });
  app.use("/api/usage", createUsageRouter());
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  try {
    const port = (server.address() as { port: number }).port;
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/usage/speed/stream`, {
      headers: { Cookie: `ch_session=${token}` },
      signal: ac.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = res.body!.getReader();
    const firstChunk = await reader.read();
    const firstText = new TextDecoder().decode(firstChunk.value);
    assert.match(firstText, /event: speed/);

    recordSpeedEvent({
      userId: user.id,
      hostId: host.id,
      hostName: host.config.name,
      provider: "agy",
      sessionId: "agy:sse-check",
      deltaOutputTokens: 25,
      active: true,
    });
    const secondChunk = await reader.read();
    const secondText = new TextDecoder().decode(secondChunk.value);
    assert.match(secondText, /"activeConcurrency":1/);
    ac.abort();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("collectorAgy prefers transcript_full.jsonl and notifySessionUsageChanged + force sync record latest turn tokens immediately", async () => {
  const user = dbMod.createUser({
    id: "user-usage-sync-179",
    username: "usage-sync-179",
    passwordHash: authMod.hashPassword("pass-179"),
    role: "member",
  });
  const host = dbMod.insertHost(user.id, "host-usage-sync-179", {
    name: "Local Sync Box",
    kind: "local",
    codexHome,
    enabled: true,
  });

  const convId = "cccc3333-dddd-4eee-8fff-111122223333";
  const logsDir = path.join(agyBrainDir, convId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  // Older compact transcript.jsonl with 1 turn
  const compactPath = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(
    compactPath,
    `${JSON.stringify({
      type: "PLANNER_RESPONSE",
      timestamp: "2026-12-07T10:00:00.000Z",
      model: "gemini-2.5-pro",
      input_tokens: 100,
      output_tokens: 20,
    })}\n`,
  );

  // Newer transcript_full.jsonl with fuller 2nd turn tokens
  const fullPath = path.join(logsDir, "transcript_full.jsonl");
  fs.writeFileSync(
    fullPath,
    [
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        timestamp: "2026-12-07T10:00:00.000Z",
        model: "gemini-2.5-pro",
        input_tokens: 100,
        output_tokens: 20,
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        timestamp: "2026-12-07T10:05:00.000Z",
        model: "gemini-2.5-pro",
        input_tokens: 400,
        output_tokens: 80,
      }),
    ].join("\n") + "\n",
  );

  await notifySessionUsageChanged({
    userId: user.id,
    hostId: host.id,
    provider: "agy",
    sessionId: `agy:${convId}`,
  });

  const overviewAfterNotify = buildUsageOverview(user.id, { range: "all" });
  assert.equal(overviewAfterNotify.totals.inputTokens, 500);
  assert.equal(overviewAfterNotify.totals.outputTokens, 100);

  // Append a 3rd turn with same mtimeMs simulated via force sync
  fs.appendFileSync(
    fullPath,
    `${JSON.stringify({
      type: "PLANNER_RESPONSE",
      timestamp: "2026-12-07T10:06:00.000Z",
      model: "gemini-2.5-pro",
      input_tokens: 200,
      output_tokens: 50,
    })}\n`,
  );
  const syncRes = await syncUsageForUser(user.id, { force: true });
  assert.ok(syncRes.updatedSessions >= 1);
  const overviewAfterForce = buildUsageOverview(user.id, { range: "all" });
  assert.equal(overviewAfterForce.totals.inputTokens, 700);
  assert.equal(overviewAfterForce.totals.outputTokens, 150);
});

test("#612 speedTracker keeps thinking/executing sessions active past 15s, fuses turn_activity, streams tok/s, and returns cleanly to idle", () => {
  resetSpeedTracker();
  registerDefaultLiveSpeedProviders();
  const user = dbMod.createUser({
    id: "user-speed-612",
    username: "speed-user-612",
    passwordHash: authMod.hashPassword("pass-612"),
    role: "member",
  });
  const host = dbMod.insertHost(user.id, "host-speed-612", {
    name: "Remote GPU Node",
    kind: "local",
    codexHome,
    enabled: true,
  });

  const t0 = 1_800_000_000_000;

  // 1. Active thinking/executing turn (`lifecycle: true`) stays active well beyond old 15s TTL.
  recordSpeedEvent({
    userId: user.id,
    hostId: host.id,
    hostName: host.config.name,
    provider: "agy",
    sessionId: "agy:thinking-session",
    model: "gemini-4-neon",
    active: true,
    lifecycle: true,
    activeReason: "thinking",
    timestamp: t0,
  });

  const thinkingSnap = getSpeedSnapshot(user.id, t0 + 45_000);
  assert.equal(thinkingSnap.activeConcurrency, 1, "lifecycle active thinking turn must not drop to 0 after 15s");
  assert.equal(thinkingSnap.thinkingConcurrency, 1);
  assert.equal(thinkingSnap.streamingConcurrency, 0);
  assert.equal(thinkingSnap.currentTps, 0);
  assert.equal(thinkingSnap.slowdownDetected, false, "thinking with zero tokens must not flag slowdown");
  assert.equal(thinkingSnap.activeSessions[0]?.activityState, "thinking");

  // 2. Streaming token deltas (non-lifecycle) preserve lifecycle active state and report live tok/s.
  recordSpeedEvent({
    userId: user.id,
    hostId: host.id,
    hostName: host.config.name,
    provider: "agy",
    sessionId: "agy:thinking-session",
    model: "gemini-4-neon",
    deltaOutputTokens: 250,
    active: true,
    timestamp: t0 + 46_000,
  });
  const streamingSnap = getSpeedSnapshot(user.id, t0 + 48_000);
  assert.equal(streamingSnap.activeConcurrency, 1);
  assert.equal(streamingSnap.streamingConcurrency, 1);
  assert.equal(streamingSnap.thinkingConcurrency, 0);
  assert.equal(streamingSnap.currentTps, 25);
  assert.equal(streamingSnap.activeSessions[0]?.activityState, "streaming");

  // Subsequent silent tool/thinking pause after streaming still stays active until active: false.
  const postStreamThinking = getSpeedSnapshot(user.id, t0 + 70_000);
  assert.equal(postStreamThinking.activeConcurrency, 1);
  assert.equal(postStreamThinking.thinkingConcurrency, 1);

  // 3. Explicit turn completion returns cleanly to idle.
  recordSpeedEvent({
    userId: user.id,
    hostId: host.id,
    hostName: host.config.name,
    provider: "agy",
    sessionId: "agy:thinking-session",
    active: false,
    timestamp: t0 + 71_000,
  });
  const idleSnap = getSpeedSnapshot(user.id, t0 + 71_500);
  assert.equal(idleSnap.activeConcurrency, 0);
  assert.equal(idleSnap.thinkingConcurrency, 0);

  // 3b. Non-lifecycle polled `active: true` expires cleanly after 15s ACTIVE_TTL_MS (no 30-min zombie).
  recordSpeedEvent({
    userId: user.id,
    hostId: host.id,
    hostName: host.config.name,
    provider: "agy",
    sessionId: "agy:polled-non-lifecycle",
    active: true,
    timestamp: t0 + 72_000,
  });
  assert.equal(getSpeedSnapshot(user.id, t0 + 80_000).activeConcurrency, 1);
  assert.equal(
    getSpeedSnapshot(user.id, t0 + 90_000).activeConcurrency,
    0,
    "non-lifecycle polled active:true must expire after 15s TTL",
  );

  // 4. Authoritative `turn_activity` row with status="running" fuses into speed snapshots even without speed events.
  let notified = 0;
  const unsub = subscribeSpeedEvents(user.id, () => {
    notified += 1;
  });
  dbMod.recordTurnActivity({
    userId: user.id,
    hostId: host.id,
    threadId: "codex-turn-activity-612",
    turnId: "turn-612-a",
    status: "running",
    at: t0 + 91_000,
  });
  assert.ok(notified >= 1, "turn_activity write should notify speed SSE subscribers");
  const fusedSnap = getSpeedSnapshot(user.id, t0 + 120_000);
  assert.equal(fusedSnap.activeConcurrency, 1);
  assert.equal(fusedSnap.thinkingConcurrency, 1);
  assert.equal(fusedSnap.activeSessions[0]?.sessionId, "codex-turn-activity-612");
  assert.equal(fusedSnap.activeSessions[0]?.activityState, "thinking");

  // Completing the turn_activity row returns snapshot to idle.
  dbMod.recordTurnActivity({
    userId: user.id,
    hostId: host.id,
    threadId: "codex-turn-activity-612",
    turnId: "turn-612-a",
    status: "completed",
    at: t0 + 125_000,
  });
  assert.equal(getSpeedSnapshot(user.id, t0 + 125_100).activeConcurrency, 0);

  // 5. Persistent Codex HostConnection notification helper feeds speedTracker, ignores trailing
  // tokenUsage after turn/completed (no zombie resurrection), and clears on disconnect.
  recordCodexNotificationSpeed(host, {
    method: "turn/started",
    params: { threadId: "codex-persistent-612", turn: { id: "t-p-1" } },
  });
  recordCodexNotificationSpeed(host, {
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "codex-persistent-612",
      tokenUsage: { total: { outputTokens: 150, totalTokens: 500 } },
    },
  });
  assert.equal(getSpeedSnapshot(user.id).activeConcurrency, 1);
  recordCodexNotificationSpeed(host, {
    method: "turn/completed",
    params: { threadId: "codex-persistent-612", turn: { id: "t-p-1", status: "completed" } },
  });
  assert.equal(getSpeedSnapshot(user.id).activeConcurrency, 0);

  // Trailing / replayed tokenUsage notification after completion must NOT resurrect session as active.
  recordCodexNotificationSpeed(host, {
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "codex-persistent-612",
      tokenUsage: { total: { outputTokens: 150, totalTokens: 500 } },
    },
  });
  assert.equal(
    getSpeedSnapshot(user.id).activeConcurrency,
    0,
    "trailing tokenUsage after turn/completed must not resurrect idle session",
  );

  // Replayed tokenUsage on a brand-new thread/resume (first cumulative snapshot = 0 delta) also stays idle.
  recordCodexNotificationSpeed(host, {
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "codex-resumed-idle-612",
      tokenUsage: { total: { outputTokens: 420, totalTokens: 1200 } },
    },
  });
  assert.equal(
    getSpeedSnapshot(user.id).activeConcurrency,
    0,
    "initial thread/resume tokenUsage replay must not mark idle thread active",
  );

  recordCodexNotificationSpeed(host, {
    method: "turn/started",
    params: { threadId: "codex-disconnect-612", turn: { id: "t-p-2" } },
  });
  assert.equal(getSpeedSnapshot(user.id).activeConcurrency, 1);
  clearHostActiveSpeedSessions(user.id, host.id, "codex");
  assert.equal(getSpeedSnapshot(user.id).activeConcurrency, 0);
  unsub();
});
