import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import express from "express";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue-153-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-153-test-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { conversationIdentityKey } = await import("../src/contracts.js");
const {
  clearLocalAgyHubTurnGrace,
  evaluateLocalAgyRuntimeActivity,
  EXTERNAL_ACTIVE_WINDOW_MS,
  HUB_TURN_GRACE_WINDOW_MS,
  isLocalAgyHubTurnActive,
  setLocalAgyHubTurnActive,
  subscribeLocalAgyTurnErrors,
} = await import("../src/sessions/localAgySessions.js");
const { LocalAgyTranscriptTailer, startLocalAgyLiveTail } = await import("../src/sessions/localAgyTail.js");
const { enrichNativeSessionWithPaseo, isPaseoAgentActivelyRunning } = await import("../src/sessions/paseoMerge.js");
const {
  activeLocalAgyTurns,
  buildLocalAgyResumeCommand,
  closeAllLocalAgyResumeTurns,
  interruptLocalAgyResume,
  LocalAgyResumeError,
  sendLocalAgyResumeMessage,
} = await import("../src/providers/agy/localResume.js");
const { terminateProcessTree } = await import("../src/providers/processTree.js");
const {
  acpSessionFor,
  acpSessionSnapshot,
  closeAllAcpSessions,
  createAcpSession,
  pendingAcpPermissionsFor,
  respondAcpPermission,
  startAcpPrompt,
  subscribeAcpState,
} = await import("../src/providers/acp.js");
const {
  activeLocalClaudeTurns,
  buildLocalClaudeResumeCommand,
  closeAllLocalClaudeResumeTurns,
  createLocalClaudeSession,
  interruptLocalClaudeResume,
  LocalClaudeResumeError,
  sendLocalClaudeResumeMessage,
  subscribeLocalClaudeStream,
} = await import("../src/providers/claude/localResume.js");
const {
  discoverLocalPaseoSessions,
  findLocalPaseoAgentForUnderlying,
  invalidateLocalPaseoCache,
  listAllLocalPaseoSessions,
  PASEO_INDEX_TTL_MS,
  readLocalPaseoSessionTranscript,
} = await import("../src/sessions/localPaseoSessions.js");
const { importLocalPaseoForHost } = await import("../src/sessions/paseoImport.js");
const { claudeResumeRouter, claudeSettingsRouter } = await import("../src/routes/claudeResume.js");
const { sessionListRouter } = await import("../src/routes/sessions/list.js");
const { conversationsRouter } = await import("../src/routes/conversations.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const acpFixture = path.resolve(here, "../../scripts/fixtures/acp/agent-fixture.mjs");

const user = dbMod.createUser({
  id: "user-153",
  username: "issue153-user",
  passwordHash: authMod.hashPassword("secret-pass-153"),
  role: "member",
});

const claudeHome = path.join(tempRoot, "claude-home");
fs.mkdirSync(path.join(claudeHome, "projects", "demo-proj"), { recursive: true });

const localHost = dbMod.insertHost(user.id, "host-local-153", {
  name: "Local 153 Host",
  kind: "local",
  claudeHome,
  claudeBin: "claude",
  agyBin: process.execPath,
  enabled: true,
});

class DelayedExitFakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 51530;
  killed = false;
  writtenInput = "";

  constructor(private readonly autoCloseOnKill = false) {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.writtenInput += chunk;
    });
  }

  kill(): boolean {
    this.killed = true;
    if (this.autoCloseOnKill) {
      this.emit("close", null, "SIGTERM");
    }
    return true;
  }
}

function writeAgyTranscript(
  brainDir: string,
  cid: string,
  lines: Record<string, unknown>[],
  mtimeMs?: number,
): string {
  const logsDir = path.join(brainDir, cid, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  if (mtimeMs !== undefined) {
    const dt = new Date(mtimeMs);
    fs.utimesSync(filePath, dt, dt);
  }
  return filePath;
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("#153-1 AGY triple ghost-lock eliminated: Hub growth split, Paseo stale mtime isolation, and post-Hub grace window", () => {
  const brainDir = path.join(tempRoot, "agy-ghost-lock");
  const paseoDir = path.join(tempRoot, "agy-ghost-paseo");
  const cid = "1111aaaa-2222-4333-8444-555566667777";
  let fakeNow = Date.now();

  // Seed a stale Paseo record stuck in `running` from 5 minutes ago (120s+ stale!)
  const paseoAgentsDir = path.join(paseoDir, "agents", "C-Projects-Demo");
  fs.mkdirSync(paseoAgentsDir, { recursive: true });
  fs.writeFileSync(
    path.join(paseoAgentsDir, "stale-paseo-agy.json"),
    JSON.stringify({
      id: "stale-paseo-agy",
      provider: "antigravity",
      cwd: "C:\\Projects\\Demo",
      title: "Stale Paseo AGY",
      lastStatus: "running",
      lastActivityAt: fakeNow - 300_000,
      runtimeInfo: {
        provider: "antigravity",
        sessionId: `plugin:{"version":1,"data":{"sessionId":"${cid}"}}`,
      },
    }),
  );

  // (a) isPaseoAgentActivelyRunning MUST NOT mix referenceActivityMs (fileMtimeMs) into Math.max
  assert.equal(
    isPaseoAgentActivelyRunning(
      { status: "running", updatedAt: fakeNow - 300_000 },
      fakeNow - 100,
      fakeNow,
    ),
    false,
  );
  assert.equal(
    isPaseoAgentActivelyRunning(
      { status: "running", updatedAt: fakeNow - 5_000 },
      fakeNow - 900_000,
      fakeNow,
    ),
    true,
  );

  // Enriching with stale Paseo running agent MUST NOT set externalBusy even with fresh native updatedAt
  const enriched = enrichNativeSessionWithPaseo(
    {
      id: `agy:${cid}`,
      provider: "agy",
      nativeId: cid,
      title: "Test AGY",
      cwd: "C:\\Projects\\Demo",
      updatedAt: fakeNow - 100,
      status: "idle",
      liveOwner: null,
      ownership: "native-external",
      externalBusy: false,
    },
    {
      id: "paseo:stale-paseo-agy",
      agentId: "stale-paseo-agy",
      nativeId: "paseo:stale-paseo-agy",
      provider: "agy",
      paseoProvider: "antigravity",
      underlyingProvider: "agy",
      underlyingSessionId: cid,
      title: "Stale Paseo AGY",
      cwd: "C:\\Projects\\Demo",
      nativeProjectId: null,
      projectId: null,
      source: "paseo",
      updatedAt: fakeNow - 300_000,
      createdAt: fakeNow - 600_000,
      status: "running",
      model: null,
      reasoningEffort: null,
      preview: null,
      liveOwner: null,
      ownership: "linked-readonly",
      rolloutPath: null,
    },
    { now: fakeNow },
  );
  assert.equal(enriched.externalBusy, false);
  assert.equal(enriched.status, "idle");

  // (b) LocalAgyTranscriptTailer splits Hub growth vs external growth
  const filePath = writeAgyTranscript(
    brainDir,
    cid,
    [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date(fakeNow - 60_000).toISOString(),
        content: "<USER_REQUEST>第一轮</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(fakeNow - 50_000).toISOString(),
        content: "完成。",
      },
    ],
    fakeNow - 50_000,
  );

  const tailer = new LocalAgyTranscriptTailer({
    conversationId: cid,
    brainDir,
    paseoDir,
    now: () => fakeNow,
  });
  const init = tailer.initialSnapshot();
  assert.equal(init.session.status, "idle");
  assert.equal(init.session.externalBusy, false);

  // Hub starts a turn -> writes to transcript.jsonl -> MUST record hubGrowthAt, NOT externalGrowthAt
  setLocalAgyHubTurnActive(cid, true, fakeNow);
  fs.appendFileSync(
    filePath,
    JSON.stringify({
      step_index: 2,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: new Date(fakeNow).toISOString(),
      content: "<USER_REQUEST>Hub 发起的续聊</USER_REQUEST>",
    }) + "\n",
  );
  fakeNow += 500;
  const hubTick = tailer.poll();
  assert.ok(hubTick);
  assert.equal(hubTick.snapshot.session.status, "running");
  assert.equal(hubTick.snapshot.session.liveOwner, "hub");
  assert.equal(hubTick.snapshot.session.externalBusy, false);
  assert.ok(tailer.hubGrowthAt !== null);
  assert.equal(tailer.externalGrowthAt, null);

  // Hub interrupts/ends mid-turn (hasOpenTurn === true & fresh mtime): within 12s grace MUST be idle (no self-lock!)
  setLocalAgyHubTurnActive(cid, false, fakeNow);
  // Trailing flush right after Hub exit still goes to hubGrowthAt!
  fs.appendFileSync(
    filePath,
    JSON.stringify({
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: new Date(fakeNow + 200).toISOString(),
      tool_calls: [{ name: "run_command", args: { CommandLine: '"echo ok"' } }],
    }) + "\n",
  );
  fakeNow += 400;
  const afterHubTick = tailer.poll();
  assert.ok(afterHubTick);
  assert.equal(afterHubTick.snapshot.session.status, "idle");
  assert.equal(afterHubTick.snapshot.session.externalBusy, false);
  assert.equal(afterHubTick.snapshot.session.liveOwner, null);
  assert.equal(tailer.externalGrowthAt, null);

  // Direct evaluateLocalAgyRuntimeActivity with recentMtime && hasOpenTurn is also exempted during grace window
  const graceEval = evaluateLocalAgyRuntimeActivity({
    conversationId: cid,
    fileMtimeMs: fakeNow - 100,
    hasOpenTurn: true,
    paseoDir,
    now: fakeNow,
  });
  assert.equal(graceEval.status, "idle");
  assert.equal(graceEval.externalBusy, false);

  // After grace window expires, genuine external write IS detected as externalBusy!
  fakeNow += HUB_TURN_GRACE_WINDOW_MS + 1_000;
  fs.appendFileSync(
    filePath,
    JSON.stringify({
      step_index: 4,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: new Date(fakeNow).toISOString(),
      content: "<USER_REQUEST>外部终端写入</USER_REQUEST>",
    }) + "\n",
  );
  const extTick = tailer.poll();
  assert.ok(extTick);
  assert.equal(extTick.snapshot.session.status, "running");
  assert.equal(extTick.snapshot.session.liveOwner, "external");
  assert.equal(extTick.snapshot.session.externalBusy, true);
  assert.ok(tailer.externalGrowthAt !== null);

  // Clean up
  clearLocalAgyHubTurnGrace(cid);
  assert.ok(EXTERNAL_ACTIVE_WINDOW_MS > 0);
});

test("#153-2 AGY process tree termination (Windows taskkill /T /F & POSIX -pid), wait-for-close unlock, post-180ms error reporting, and flag validation", async () => {
  // (a) Windows terminateProcessTree calls taskkill /PID <pid> /T /F
  const winCalls: Array<{ cmd: string; args: readonly string[] }> = [];
  const fakeWinChild = new DelayedExitFakeChild();
  fakeWinChild.pid = 77889;
  terminateProcessTree(fakeWinChild as unknown as ChildProcessWithoutNullStreams, {
    platform: "win32",
    spawnFn: ((cmd: string, args: readonly string[]) => {
      winCalls.push({ cmd, args });
      const killer = new EventEmitter();
      setImmediate(() => killer.emit("exit", 0));
      return killer;
    }) as unknown as typeof import("node:child_process").spawn,
  });
  assert.equal(winCalls.length, 1);
  assert.equal(winCalls[0]!.cmd, "taskkill");
  assert.deepEqual(winCalls[0]!.args, ["/PID", "77889", "/T", "/F"]);

  // (b) POSIX terminateProcessTree kills process group -pid with SIGTERM
  const posixSignals: Array<{ pid: number; signal: unknown }> = [];
  const fakePosixChild = new DelayedExitFakeChild();
  fakePosixChild.pid = 66778;
  terminateProcessTree(fakePosixChild as unknown as ChildProcessWithoutNullStreams, {
    platform: "linux",
    processKillFn: (pid, signal) => {
      posixSignals.push({ pid, signal });
    },
    sigkillDelayMs: 50,
  });
  assert.deepEqual(posixSignals, [{ pid: -66778, signal: "SIGTERM" }]);
  fakePosixChild.emit("close", 0, null);

  // (c) Flag validation rejects invalid mode/effort/model
  assert.throws(
    () =>
      buildLocalAgyResumeCommand({
        hostConfig: localHost.config,
        conversationId: "2222bbbb-3333-4444-8555-666677778888",
        mode: "invalid-mode",
        binaryOverride: "agy",
      }),
    (err: unknown) => err instanceof LocalAgyResumeError && err.status === 400 && err.code === "validation_failed",
  );
  assert.throws(
    () =>
      buildLocalAgyResumeCommand({
        hostConfig: localHost.config,
        conversationId: "2222bbbb-3333-4444-8555-666677778888",
        effort: "ultra",
        binaryOverride: "agy",
      }),
    (err: unknown) => err instanceof LocalAgyResumeError && err.status === 400 && err.code === "validation_failed",
  );
  assert.throws(
    () =>
      buildLocalAgyResumeCommand({
        hostConfig: localHost.config,
        conversationId: "2222bbbb-3333-4444-8555-666677778888",
        model: "--inject-flag",
        binaryOverride: "agy",
      }),
    (err: unknown) => err instanceof LocalAgyResumeError && err.status === 400 && err.code === "validation_failed",
  );
  const validSpec = buildLocalAgyResumeCommand({
    hostConfig: localHost.config,
    conversationId: "2222bbbb-3333-4444-8555-666677778888",
    prompt: "continue step 2",
    mode: "accept-edits",
    model: "gemini-4-neon",
    effort: "xhigh",
    binaryOverride: "agy",
  });
  assert.equal(validSpec.deliveryMode, "arg");
  assert.equal(validSpec.stdinPayload, null);
  assert.deepEqual(validSpec.args, [
    "--output-format=stream-json",
    "--resume=2222bbbb-3333-4444-8555-666677778888",
    "--model=gemini-4-neon",
    "--effort=xhigh",
    "--mode=accept-edits",
    "--print=continue step 2",
  ]);
  // No bare `--print` may ever precede another flag (agy 1.5.25 swallows the next flag!)
  assert.equal(validSpec.args.includes("--print"), false);

  const longPrompt = "A".repeat(4_000);
  const longSpec = buildLocalAgyResumeCommand({
    hostConfig: localHost.config,
    conversationId: "2222bbbb-3333-4444-8555-666677778888",
    prompt: longPrompt,
    mode: "auto",
    binaryOverride: "agy",
  });
  assert.equal(longSpec.deliveryMode, "stream-json");
  assert.deepEqual(longSpec.args, [
    "--output-format=stream-json",
    "--resume=2222bbbb-3333-4444-8555-666677778888",
    "--mode=auto",
    "--input-format=stream-json",
  ]);
  assert.deepEqual(JSON.parse(longSpec.stdinPayload ?? "{}"), {
    event: "user",
    message: { content: longPrompt },
  });

  // (d) interruptLocalAgyResume MUST NOT release lock before `close` fires!
  const brainDir = path.join(tempRoot, "agy-resume-lock");
  const cid = "2222bbbb-3333-4444-8555-666677778888";
  const oldTime = Date.now() - 60_000;
  writeAgyTranscript(
    brainDir,
    cid,
    [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(oldTime).toISOString(), content: "<USER_REQUEST>init</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(oldTime + 1000).toISOString(), content: "done" },
    ],
    oldTime,
  );

  let delayedChild: DelayedExitFakeChild | null = null;
  let killTreeCalled = false;
  await sendLocalAgyResumeMessage({
    userId: user.id,
    host: localHost,
    conversationId: cid,
    text: "run long task",
    brainDir,
    paseoDir: path.join(tempRoot, "no-paseo"),
    binaryOverride: "agy",
    spawnGraceMs: 25,
    spawnFn: () => {
      delayedChild = new DelayedExitFakeChild(false);
      return delayedChild as unknown as ChildProcessWithoutNullStreams;
    },
    killTreeFn: (child) => {
      killTreeCalled = true;
      child.kill();
    },
  });

  assert.equal(activeLocalAgyTurns.has(cid), true);
  assert.equal(isLocalAgyHubTurnActive(cid), true);

  const interrupted = interruptLocalAgyResume(cid);
  assert.equal(interrupted.ok, true);
  assert.equal(killTreeCalled, true);
  // Lock MUST STILL BE HELD until `close` fires!
  assert.equal(activeLocalAgyTurns.has(cid), true);
  assert.equal(isLocalAgyHubTurnActive(cid), true);

  delayedChild!.emit("close", null, "SIGTERM");
  assert.equal(activeLocalAgyTurns.has(cid), false);
  assert.equal(isLocalAgyHubTurnActive(cid), false);
  clearLocalAgyHubTurnGrace(cid);

  // (e) Post-SPAWN_GRACE_MS non-zero exit pushes stderr to SSE warning/error AND persists to turn_failures!
  const sseEvents: Array<{ event: string; data: unknown }> = [];
  const liveTail = startLocalAgyLiveTail({
    conversationId: cid,
    brainDir,
    paseoDir: path.join(tempRoot, "no-paseo"),
    pollIntervalMs: 5_000,
    userId: user.id,
    hostId: localHost.id,
    hostName: localHost.config.name,
    send: (event, data) => sseEvents.push({ event, data }),
  });

  const busErrors: Array<{ message: string; code: string }> = [];
  const unsubErr = subscribeLocalAgyTurnErrors(cid, (ev) => busErrors.push(ev));

  let failingChild: DelayedExitFakeChild | null = null;
  try {
    await sendLocalAgyResumeMessage({
      userId: user.id,
      host: localHost,
      conversationId: cid,
      text: "trigger late error",
      brainDir,
      paseoDir: path.join(tempRoot, "no-paseo"),
      binaryOverride: "agy",
      spawnGraceMs: 25,
      spawnFn: () => {
        failingChild = new DelayedExitFakeChild(false);
        return failingChild as unknown as ChildProcessWithoutNullStreams;
      },
    });

    // Fail AFTER spawnGraceMs has already resolved!
    failingChild!.stderr.write("Fatal: AGY upstream quota exhausted\n");
    failingChild!.emit("close", 2, null);

    assert.equal(busErrors.length, 1);
    assert.ok(busErrors[0]!.message.includes("AGY upstream quota exhausted"));
    assert.equal(busErrors[0]!.code, "exit_2");

    assert.equal(
      sseEvents.some(
        (e) =>
          e.event === "warning" &&
          String((e.data as Record<string, unknown>)?.message ?? "").includes("AGY upstream quota exhausted"),
      ),
      true,
    );
    assert.equal(
      sseEvents.some(
        (e) =>
          e.event === "error" &&
          String((e.data as Record<string, unknown>)?.message ?? "").includes("AGY upstream quota exhausted"),
      ),
      true,
    );

    const failures = dbMod.listTurnFailures(user.id, { hostId: localHost.id });
    const match = failures.find((f) => f.threadId === `agy:${cid}`);
    assert.ok(match, "expected post-grace AGY failure persisted to turn_failures");
    assert.equal(match.errorCode, "exit_2");
    assert.ok(match.error?.includes("AGY upstream quota exhausted"));
  } finally {
    unsubErr();
    liveTail.stop();
    closeAllLocalAgyResumeTurns();
  }
});

test("#153-3 ACP idle auto-release closes subprocess after idle threshold and emits handoff to localAgyTail", async () => {
  const workDir = path.join(tempRoot, "acp-idle-cwd");
  fs.mkdirSync(workDir, { recursive: true });
  try {
    const state = await createAcpSession(
      user.id,
      localHost,
      workDir,
      { command: process.execPath, args: [acpFixture] },
      { idleReleaseMs: 120 },
    );

    const events: Array<{ event: string; data: unknown }> = [];
    const unsub = subscribeAcpState(state, (event, data) => events.push({ event, data }));

    await startAcpPrompt(user.id, localHost.id, state.canonicalId, "Hello ACP idle release");
    await waitFor(
      () => pendingAcpPermissionsFor(user.id, localHost.id).length === 1,
      "ACP permission pending",
    );

    // Wait longer than idleReleaseMs while pending permission -> MUST NOT release!
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(state.adapter.alive, true);
    assert.ok(acpSessionFor(user.id, localHost.id, state.canonicalId));

    const pending = pendingAcpPermissionsFor(user.id, localHost.id)[0]!;
    assert.equal(
      await respondAcpPermission(user.id, localHost.id, pending.requestId, "approved"),
      "ok",
    );

    await waitFor(
      () => acpSessionSnapshot(state).session.status === "idle",
      "ACP turn completed",
    );

    // After turn completes and idleReleaseMs (120ms) passes, ACP gracefully closes & releases!
    await waitFor(
      () => !state.adapter.alive && acpSessionFor(user.id, localHost.id, state.canonicalId) === null,
      "ACP idle auto-release",
      3_000,
    );

    const handoff = events.find((e) => e.event === "handoff");
    assert.ok(handoff, "expected handoff SSE event on ACP idle release");
    assert.equal((handoff.data as Record<string, unknown>).reason, "idle_release");
    assert.equal((handoff.data as Record<string, unknown>).target, "localAgyTail");
    unsub();
  } finally {
    closeAllAcpSessions();
  }
});

test("#153-4 Claude Code localResume: argv builder, stream-json NDJSON parsing, mutex/wait-for-close, external busy 409, and turn-resume/pty-only settings toggle", async () => {
  const workDir = path.join(tempRoot, "claude-work");
  fs.mkdirSync(workDir, { recursive: true });
  const existingId = "claude-existing-153";
  const busyId = "claude-busy-153";
  const now = Date.now();

  fs.writeFileSync(
    path.join(claudeHome, "projects", "demo-proj", `${existingId}.jsonl`),
    [
      JSON.stringify({
        type: "user",
        cwd: workDir,
        timestamp: new Date(now - 60_000).toISOString(),
        message: { role: "user", content: [{ type: "text", text: "Hello Claude" }] },
      }),
      JSON.stringify({
        type: "assistant",
        cwd: workDir,
        timestamp: new Date(now - 55_000).toISOString(),
        message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Hi!" }] },
      }),
    ].join("\n") + "\n",
  );
  const oldDt = new Date(now - 55_000);
  fs.utimesSync(path.join(claudeHome, "projects", "demo-proj", `${existingId}.jsonl`), oldDt, oldDt);

  // Active external Claude JSONL (recent write + open user turn)
  fs.writeFileSync(
    path.join(claudeHome, "projects", "demo-proj", `${busyId}.jsonl`),
    JSON.stringify({
      type: "user",
      cwd: workDir,
      timestamp: new Date(now - 500).toISOString(),
      message: { role: "user", content: [{ type: "text", text: "Working externally..." }] },
    }) + "\n",
  );

  // (a) Command builder for resume & new session
  const resumeSpec = buildLocalClaudeResumeCommand({
    hostConfig: localHost.config,
    sessionId: `claude:${existingId}`,
    cwd: workDir,
    model: "claude-sonnet-4-6",
    effort: "high",
    permissionMode: "acceptEdits",
    binaryOverride: "claude",
  });
  assert.deepEqual(resumeSpec.args, [
    "--resume",
    existingId,
    "-p",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
    "--model",
    "claude-sonnet-4-6",
    "--effort",
    "high",
    "--permission-mode",
    "acceptEdits",
  ]);
  assert.equal(resumeSpec.cwd, workDir);
  assert.equal(resumeSpec.env.CLAUDE_CONFIG_DIR, claudeHome);

  const createSpec = buildLocalClaudeResumeCommand({
    hostConfig: localHost.config,
    newSession: true,
    cwd: workDir,
    permissionMode: "plan",
    binaryOverride: "claude",
  });
  assert.equal(createSpec.args.includes("--resume"), false);
  assert.deepEqual(createSpec.args, [
    "-p",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
    "--permission-mode",
    "plan",
  ]);

  assert.throws(
    () =>
      buildLocalClaudeResumeCommand({
        hostConfig: localHost.config,
        sessionId: existingId,
        permissionMode: "invalid-mode",
        binaryOverride: "claude",
      }),
    (err: unknown) => err instanceof LocalClaudeResumeError && err.status === 400 && err.code === "validation_failed",
  );

  // (b) External JSONL occupancy -> 409 session_busy_external
  let busySpawnCalled = false;
  await assert.rejects(
    () =>
      sendLocalClaudeResumeMessage({
        userId: user.id,
        host: localHost,
        sessionId: busyId,
        text: "Should block",
        paseoDir: path.join(tempRoot, "no-paseo"),
        binaryOverride: "claude",
        now,
        spawnFn: () => {
          busySpawnCalled = true;
          return new DelayedExitFakeChild(false) as unknown as ChildProcessWithoutNullStreams;
        },
      }),
    (err: unknown) =>
      err instanceof LocalClaudeResumeError &&
      err.status === 409 &&
      err.code === "session_busy_external",
  );
  assert.equal(busySpawnCalled, false);

  // (c) Real-time stream-json NDJSON parsing + release on close
  const streamEvents: Array<{ event: string; data: unknown }> = [];
  const unsub = subscribeLocalClaudeStream(existingId, (event, data) => streamEvents.push({ event, data }));
  let claudeChild: DelayedExitFakeChild | null = null;
  try {
    const res = await sendLocalClaudeResumeMessage({
      userId: user.id,
      host: localHost,
      sessionId: existingId,
      text: "Explain lock release",
      model: "claude-sonnet-4-6",
      effort: "medium",
      permissionMode: "default",
      paseoDir: path.join(tempRoot, "no-paseo"),
      binaryOverride: "claude",
      spawnGraceMs: 25,
      spawnFn: () => {
        claudeChild = new DelayedExitFakeChild(false);
        return claudeChild as unknown as ChildProcessWithoutNullStreams;
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.mode, "resume");
    assert.equal(activeLocalClaudeTurns.has(existingId), true);

    // Concurrent send blocked with 409 conflict
    await assert.rejects(
      () =>
        sendLocalClaudeResumeMessage({
          userId: user.id,
          host: localHost,
          sessionId: existingId,
          text: "Concurrent",
          paseoDir: path.join(tempRoot, "no-paseo"),
          binaryOverride: "claude",
        }),
      (err: unknown) => err instanceof LocalClaudeResumeError && err.status === 409 && err.code === "conflict",
    );

    claudeChild!.stdout.write(
      [
        JSON.stringify({ type: "system", subtype: "init", session_id: existingId, model: "claude-sonnet-4-6" }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Thinking..." } },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "world!" } },
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          session_id: existingId,
          result: "Hello world!",
          usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 25 },
        }),
      ].join("\n") + "\n",
    );

    assert.equal(streamEvents.some((e) => e.event === "delta" && (e.data as { delta?: string }).delta === "Hello "), true);
    assert.equal(streamEvents.some((e) => e.event === "usage"), true);

    // Interrupt waits strictly for `close` before releasing mutex
    const intRes = interruptLocalClaudeResume(existingId);
    assert.equal(intRes.ok, true);
    assert.equal(activeLocalClaudeTurns.has(existingId), true);

    claudeChild!.emit("close", 0, null);
    assert.equal(activeLocalClaudeTurns.has(existingId), false);
    assert.equal(
      streamEvents.at(-1)?.event === "status" &&
        (streamEvents.at(-1)?.data as { status?: string }).status === "idle",
      true,
    );
  } finally {
    unsub();
    closeAllLocalClaudeResumeTurns();
  }

  // (d) New session creation without --resume
  const created = await createLocalClaudeSession({
    userId: user.id,
    host: localHost,
    cwd: workDir,
    model: "claude-sonnet-4-6",
    binaryOverride: "claude",
  });
  assert.ok(created.sessionId.startsWith("claude:"));
  assert.equal(created.session.cwd, workDir);

  // (e) HTTP settings toggle (default turn-resume -> pty-only -> turn-resume) + liveOwner='hub' preservation
  const app = express();
  app.use(express.json());
  const sessionToken = authMod.createSessionToken(user.id);
  app.use((req, _res, next) => {
    (req as express.Request & { cookies?: Record<string, string>; user?: unknown }).cookies = {
      ch_session: sessionToken,
    };
    (req as express.Request & { user?: unknown }).user = user;
    next();
  });
  app.use("/api/settings", claudeSettingsRouter);
  app.use("/api/hosts", claudeResumeRouter);
  app.use("/api/hosts", sessionListRouter);
  app.use("/api/sessions", conversationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  const callApi = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };

  try {
    // Default mode is turn-resume
    const defMode = await callApi("GET", "/api/settings/claude-mode");
    assert.equal(defMode.status, 200);
    assert.equal(defMode.body.mode, "turn-resume");

    // In turn-resume mode, POST /api/hosts/:id/sessions for claude-code creates session (201)
    const createdHttp = await callApi("POST", `/api/hosts/${localHost.id}/sessions`, {
      provider: "claude-code",
      cwd: workDir,
    });
    assert.equal(createdHttp.status, 201);
    assert.ok(String(createdHttp.body.sessionId).startsWith("claude:"));

    // Switch to pty-only -> persists & blocks session creation and /messages with 409
    const setPty = await callApi("PUT", "/api/settings/claude-mode", { mode: "pty-only" });
    assert.equal(setPty.status, 200);
    assert.equal(setPty.body.mode, "pty-only");

    const blockedCreate = await callApi("POST", `/api/hosts/${localHost.id}/sessions`, {
      provider: "claude-code",
      cwd: workDir,
    });
    assert.equal(blockedCreate.status, 409);

    const blockedMsg = await callApi("POST", `/api/hosts/${localHost.id}/sessions/claude:${existingId}/messages`, {
      text: "blocked in pty-only",
    });
    assert.equal(blockedMsg.status, 409);

    // Invalid mode returns 400
    const badMode = await callApi("PUT", "/api/settings/claude-mode", { mode: "unknown-mode" });
    assert.equal(badMode.status, 400);

    // Switch back to turn-resume
    const setResume = await callApi("PUT", "/api/settings/claude-mode", { mode: "turn-resume" });
    assert.equal(setResume.status, 200);
    assert.equal(dbMod.getUserClaudeResumeMode(user.id), "turn-resume");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeAllLocalClaudeResumeTurns();
  }
});

test("#153-5 Paseo O(1) cache index (<5ms hot query), archivedAt filtering, customTitle protection, and projects.json/workspaces.json import", () => {
  const paseoDir = path.join(tempRoot, "paseo-perf-archive");
  const agentsDir = path.join(paseoDir, "agents", "C-Projects-Perf");
  const projectsDir = path.join(paseoDir, "projects");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });

  const now = Date.now();
  const activeCount = 100;
  const archivedCount = 13;

  for (let i = 0; i < activeCount; i += 1) {
    const id = `active-agent-${String(i).padStart(3, "0")}`;
    const nativeId = `native-agy-${String(i).padStart(3, "0")}`;
    fs.writeFileSync(
      path.join(agentsDir, `${id}.json`),
      JSON.stringify({
        id,
        provider: "antigravity",
        cwd: "C:\\Projects\\Perf",
        title: `Active task ${i}`,
        lastStatus: "closed",
        lastActivityAt: now - i * 1_000,
        archivedAt: null,
        runtimeInfo: {
          provider: "antigravity",
          sessionId: `plugin:{"version":1,"data":{"sessionId":"${nativeId}"}}`,
        },
      }),
    );
  }

  for (let i = 0; i < archivedCount; i += 1) {
    const id = `archived-agent-${String(i).padStart(2, "0")}`;
    fs.writeFileSync(
      path.join(agentsDir, `${id}.json`),
      JSON.stringify({
        id,
        provider: "codex",
        cwd: "C:\\Projects\\Perf",
        title: `Archived task ${i}`,
        lastStatus: "closed",
        lastActivityAt: now - 500_000 - i * 1_000,
        archivedAt: "2026-12-06T16:03:51.395Z",
      }),
    );
  }

  invalidateLocalPaseoCache(paseoDir);

  // Active list filters out all 13 archived agents by default
  const activeList = listAllLocalPaseoSessions({ paseoDir, now });
  assert.equal(activeList.length, activeCount);
  assert.equal(activeList.some((s) => s.archived), false);

  const discoveredActive = discoverLocalPaseoSessions({ paseoDir, now });
  assert.equal(discoveredActive.length, activeCount);

  // includeArchived: true returns all 113
  const allList = listAllLocalPaseoSessions({ paseoDir, includeArchived: true, now });
  assert.equal(allList.length, activeCount + archivedCount);

  // Explicit transcript read still finds archived agent via byAgentId O(1) map
  const archivedRead = readLocalPaseoSessionTranscript("paseo:archived-agent-00", { paseoDir });
  assert.equal(archivedRead.session.title, "Archived task 0");

  // Hot query performance: 200 lookups hit O(1) cached Map index (well under <5ms avg, <20ms total)
  const startNs = process.hrtime.bigint();
  for (let i = 0; i < 200; i += 1) {
    const idx = i % activeCount;
    const hit = findLocalPaseoAgentForUnderlying("agy", `native-agy-${String(idx).padStart(3, "0")}`, {
      paseoDir,
      now: now + 500,
    });
    assert.equal(hit?.agentId, `active-agent-${String(idx).padStart(3, "0")}`);
  }
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
  assert.ok(elapsedMs < 50, `Expected 200 cached Paseo lookups < 50ms total, got ${elapsedMs.toFixed(2)}ms`);

  // TTL expiration re-scans after PASEO_INDEX_TTL_MS
  const afterTtl = findLocalPaseoAgentForUnderlying("agy", "native-agy-000", {
    paseoDir,
    now: now + PASEO_INDEX_TTL_MS + 500,
  });
  assert.equal(afterTtl?.agentId, "active-agent-000");

  // paseoImport: customTitle protection + projects.json & workspaces.json merge (filtering archivedAt != null)
  const importPaseoDir = path.join(tempRoot, "paseo-import-153");
  const importAgentsDir = path.join(importPaseoDir, "agents", "C-Projects-Imp");
  const importProjectsDir = path.join(importPaseoDir, "projects");
  fs.mkdirSync(importAgentsDir, { recursive: true });
  fs.mkdirSync(importProjectsDir, { recursive: true });

  const projRootActive = path.join(tempRoot, "proj-active-root");
  const projRootArchived = path.join(tempRoot, "proj-archived-root");
  const wsActive = path.join(tempRoot, "ws-active-dir");
  const wsArchived = path.join(tempRoot, "ws-archived-dir");
  const wsUnderArchivedProj = path.join(tempRoot, "ws-under-archived-proj");
  for (const dir of [projRootActive, projRootArchived, wsActive, wsArchived, wsUnderArchivedProj]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(
    path.join(importProjectsDir, "projects.json"),
    JSON.stringify([
      {
        projectId: "prj_active",
        rootPath: projRootActive,
        displayName: "Active Project Name",
        archivedAt: null,
      },
      {
        projectId: "prj_archived",
        rootPath: projRootArchived,
        displayName: "Archived Project Name",
        archivedAt: "2026-12-01T10:00:00.000Z",
      },
    ]),
  );

  fs.writeFileSync(
    path.join(importProjectsDir, "workspaces.json"),
    JSON.stringify([
      {
        workspaceId: "wks_active",
        projectId: "prj_active",
        cwd: wsActive,
        displayName: "Active Workspace",
        branch: "feat/demo",
        archivedAt: null,
      },
      {
        workspaceId: "wks_archived",
        projectId: "prj_active",
        cwd: wsArchived,
        displayName: "Archived Workspace",
        archivedAt: "2026-12-02T10:00:00.000Z",
      },
      {
        workspaceId: "wks_under_archived_proj",
        projectId: "prj_archived",
        cwd: wsUnderArchivedProj,
        displayName: "Orphan Under Archived Project",
        archivedAt: null,
      },
    ]),
  );

  const protectedNativeId = "88888888-7777-4666-8555-444444444444";
  const newNativeId = "99999999-7777-4666-8555-444444444444";
  const protectedKey = conversationIdentityKey({
    providerId: "agy",
    hostId: localHost.id,
    nativeId: protectedNativeId,
  });
  dbMod.saveConversationState({
    userId: user.id,
    conversationId: protectedKey,
    provider: "agy",
    hostId: localHost.id,
    nativeId: protectedNativeId,
    customTitle: "用户在 Sovrel 手工改过的标题",
  });

  fs.writeFileSync(
    path.join(importAgentsDir, "agent-protected.json"),
    JSON.stringify({
      id: "agent-protected",
      provider: "antigravity",
      cwd: projRootActive,
      title: "Paseo 旧标题不应覆盖",
      lastStatus: "closed",
      archivedAt: null,
      runtimeInfo: {
        provider: "antigravity",
        sessionId: `plugin:{"version":1,"data":{"sessionId":"${protectedNativeId}"}}`,
      },
    }),
  );
  fs.writeFileSync(
    path.join(importAgentsDir, "agent-fresh.json"),
    JSON.stringify({
      id: "agent-fresh",
      provider: "antigravity",
      cwd: projRootActive,
      title: "Paseo 新标题可以同步",
      lastStatus: "closed",
      archivedAt: null,
      runtimeInfo: {
        provider: "antigravity",
        sessionId: `plugin:{"version":1,"data":{"sessionId":"${newNativeId}"}}`,
      },
    }),
  );

  const imp = importLocalPaseoForHost(user.id, localHost, { paseoDir: importPaseoDir });
  assert.equal(imp.ok, true);
  assert.equal(imp.addedWorkspaces, 2); // projRootActive + wsActive ONLY (archived skipped!)
  const importedCwds = imp.workspaces.map((w) => w.cwd);
  assert.equal(importedCwds.includes(projRootActive), true);
  assert.equal(importedCwds.includes(wsActive), true);
  assert.equal(importedCwds.includes(projRootArchived), false);
  assert.equal(importedCwds.includes(wsArchived), false);
  assert.equal(importedCwds.includes(wsUnderArchivedProj), false);

  // customTitle protection: user-edited title untouched, fresh title synced!
  assert.equal(imp.syncedTitles, 1);
  assert.equal(dbMod.getConversationState(user.id, protectedKey)?.customTitle, "用户在 Sovrel 手工改过的标题");
  const freshKey = conversationIdentityKey({
    providerId: "agy",
    hostId: localHost.id,
    nativeId: newNativeId,
  });
  assert.equal(dbMod.getConversationState(user.id, freshKey)?.customTitle, "Paseo 新标题可以同步");
});

test("#153-6 conversations route preserves status='running' when local AGY has liveOwner='hub' and hides archived Paseo sessions", async () => {
  const prevBrain = process.env.ANTIGRAVITY_BRAIN_DIR;
  const prevPaseo = process.env.PASEO_HOME;
  const brainDir = path.join(tempRoot, "conv-route-brain");
  const paseoDir = path.join(tempRoot, "conv-route-paseo");
  const cid = "6666cccc-7777-4888-8999-aaaaaaaaaaaa";
  writeAgyTranscript(
    brainDir,
    cid,
    [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date(Date.now() - 10_000).toISOString(),
        content: "<USER_REQUEST>Hub 正在执行的 AGY 对话</USER_REQUEST>",
      },
    ],
    Date.now() - 10_000,
  );
  const paseoAgentsDir = path.join(paseoDir, "agents", "C-Projects-Conv");
  fs.mkdirSync(paseoAgentsDir, { recursive: true });
  fs.writeFileSync(
    path.join(paseoAgentsDir, "conv-archived.json"),
    JSON.stringify({
      id: "conv-archived",
      provider: "antigravity",
      cwd: "C:\\Projects\\Conv",
      title: "Archived Paseo Must Stay Hidden",
      lastStatus: "closed",
      archivedAt: "2026-12-06T12:00:00.000Z",
    }),
  );

  process.env.ANTIGRAVITY_BRAIN_DIR = brainDir;
  process.env.PASEO_HOME = paseoDir;
  invalidateLocalPaseoCache(paseoDir);
  setLocalAgyHubTurnActive(cid, true);

  const app = express();
  const sessionToken = authMod.createSessionToken(user.id);
  app.use((req, _res, next) => {
    (req as express.Request & { cookies?: Record<string, string>; user?: unknown }).cookies = {
      ch_session: sessionToken,
    };
    (req as express.Request & { user?: unknown }).user = user;
    next();
  });
  app.use("/api/sessions", conversationsRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const resp = await fetch(`http://127.0.0.1:${port}/api/sessions?provider=agy&host=${localHost.id}`);
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as {
      sessions: Array<{ nativeId: string; status: string; liveOwner?: string | null; title?: string }>;
    };
    const agyRow = body.sessions.find((s) => s.nativeId === cid);
    assert.ok(agyRow, "expected local AGY session in /api/sessions");
    assert.equal(agyRow.liveOwner, "hub");
    assert.equal(agyRow.status, "running", "liveOwner==='hub' must NOT be demoted to idle");
    assert.equal(
      body.sessions.some((s) => s.title === "Archived Paseo Must Stay Hidden"),
      false,
      "archived Paseo session must be filtered from active /api/sessions",
    );
  } finally {
    setLocalAgyHubTurnActive(cid, false);
    clearLocalAgyHubTurnGrace(cid);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevBrain === undefined) delete process.env.ANTIGRAVITY_BRAIN_DIR;
    else process.env.ANTIGRAVITY_BRAIN_DIR = prevBrain;
    if (prevPaseo === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseo;
  }
});

test.after(() => {
  closeAllLocalAgyResumeTurns();
  closeAllLocalClaudeResumeTurns();
  closeAllAcpSessions();
  dbMod.db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
