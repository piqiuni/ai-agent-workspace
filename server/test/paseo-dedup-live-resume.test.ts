import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue-144-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-144-test-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { conversationIdentityKey } = await import("../src/contracts.js");
const {
  discoverLocalPaseoSessions,
  extractPaseoUnderlyingRef,
} = await import("../src/sessions/localPaseoSessions.js");
const {
  discoverLocalAgySessions,
  EXTERNAL_ACTIVE_WINDOW_MS,
  inspectLocalAgyBusyState,
  isLocalAgyHubTurnActive,
} = await import("../src/sessions/localAgySessions.js");
const { mergePaseoIntoNativeSessions } = await import("../src/sessions/paseoMerge.js");
const { LocalAgyTranscriptTailer } = await import("../src/sessions/localAgyTail.js");
const {
  activeLocalAgyTurns,
  buildLocalAgyResumeCommand,
  interruptLocalAgyResume,
  LocalAgyResumeError,
  sendLocalAgyResumeMessage,
} = await import("../src/providers/agy/localResume.js");
const { importLocalPaseoForHost } = await import("../src/sessions/paseoImport.js");

const user = dbMod.createUser({
  id: "user-144",
  username: "issue144-user",
  passwordHash: authMod.hashPassword("secret-pass-144"),
  role: "member",
});

const localHost = dbMod.insertHost(user.id, "host-local-144", {
  name: "Local Test Host",
  kind: "local",
  enabled: true,
});

function writeAgyTranscript(brainDir: string, cid: string, lines: Record<string, unknown>[], mtimeMs?: number): string {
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

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 42424;
  killed = false;
  writtenInput = "";

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.writtenInput += chunk;
    });
  }

  kill(): boolean {
    this.killed = true;
    this.emit("close", null, "SIGTERM");
    return true;
  }
}

test("#144-1 Paseo underlying ref extraction & deduplication merges AGY/Codex cleanly and retains orphan mirrors", () => {
  const agyUuid = "587f9740-3eda-4d55-afc3-cc74a92808ed";
  const codexUuid = "01a249ac-8476-70e3-b201-9a39d3b12958";

  const agyRef = extractPaseoUnderlyingRef({
    provider: "antigravity",
    runtimeInfo: {
      provider: "antigravity",
      sessionId: `plugin:{"version":1,"data":{"sessionId":"${agyUuid}"}}`,
    },
  });
  assert.deepEqual(agyRef, { underlyingProvider: "agy", underlyingSessionId: agyUuid });

  const codexRef = extractPaseoUnderlyingRef({
    provider: "codex",
    persistence: {
      provider: "codex",
      sessionId: codexUuid,
      nativeHandle: codexUuid,
    },
  });
  assert.deepEqual(codexRef, { underlyingProvider: "codex", underlyingSessionId: codexUuid });

  const paseoDir = path.join(tempRoot, "paseo-dedup");
  const agentsDir = path.join(paseoDir, "agents", "C-Projects-Demo");
  fs.mkdirSync(agentsDir, { recursive: true });

  const now = Date.now();
  fs.writeFileSync(
    path.join(agentsDir, "paseo-agy-1.json"),
    JSON.stringify({
      id: "paseo-agy-1",
      provider: "antigravity",
      cwd: "C:\\Projects\\Demo",
      title: "检查远程zgca开题进展",
      lastStatus: "closed",
      lastActivityAt: now - 30_000,
      runtimeInfo: {
        provider: "antigravity",
        sessionId: `plugin:{"version":1,"data":{"sessionId":"${agyUuid}"}}`,
      },
    }),
  );
  fs.writeFileSync(
    path.join(agentsDir, "paseo-codex-1.json"),
    JSON.stringify({
      id: "paseo-codex-1",
      provider: "codex",
      cwd: "C:\\Projects\\Demo",
      title: "开题报告深度审阅 - GPT",
      lastStatus: "running",
      lastActivityAt: now - 2_000,
      persistence: {
        provider: "codex",
        sessionId: codexUuid,
      },
    }),
  );
  fs.writeFileSync(
    path.join(agentsDir, "paseo-orphan-1.json"),
    JSON.stringify({
      id: "paseo-orphan-1",
      provider: "antigravity",
      cwd: "C:\\Projects\\Demo",
      title: "仅存镜像的旧对话",
      lastStatus: "closed",
      lastActivityAt: now - 60_000,
      runtimeInfo: {
        provider: "antigravity",
        sessionId: `plugin:{"version":1,"data":{"sessionId":"99999999-8888-4777-8666-555555555555"}}`,
      },
    }),
  );

  const paseoSessions = discoverLocalPaseoSessions({ paseoDir });
  assert.equal(paseoSessions.length, 3);

  const nativeSessions = [
    {
      id: `agy:${agyUuid}`,
      provider: "agy" as const,
      nativeId: agyUuid,
      title: "查看",
      cwd: null,
      updatedAt: now - 40_000,
      status: "idle",
      liveOwner: null,
      ownership: "native-external",
    },
    {
      id: codexUuid,
      provider: "codex" as const,
      nativeId: codexUuid,
      title: "Codex · 01a249ac",
      cwd: "C:\\Projects\\Demo",
      updatedAt: now - 5_000,
      status: "idle",
      liveOwner: null,
      ownership: "unknown",
    },
  ];

  const { mergedNative, unmatchedPaseo, dedupedCount } = mergePaseoIntoNativeSessions(
    nativeSessions,
    paseoSessions,
    { now },
  );

  assert.equal(dedupedCount, 2);
  assert.equal(unmatchedPaseo.length, 1);
  assert.equal(unmatchedPaseo[0]!.agentId, "paseo-orphan-1");

  const mergedAgy = mergedNative.find((s) => s.provider === "agy")!;
  assert.equal(mergedAgy.title, "检查远程zgca开题进展");
  assert.equal(mergedAgy.cwd, "C:\\Projects\\Demo");
  assert.equal(mergedAgy.originSource, "paseo");
  assert.equal(mergedAgy.paseoAgentId, "paseo-agy-1");
  assert.equal(mergedAgy.status, "idle");
  assert.equal(mergedAgy.externalBusy, false);

  const mergedCodex = mergedNative.find((s) => s.provider === "codex")!;
  assert.equal(mergedCodex.title, "开题报告深度审阅 - GPT");
  assert.equal(mergedCodex.originSource, "paseo");
  assert.equal(mergedCodex.paseoAgentId, "paseo-codex-1");
  // The canonical native snapshot is idle. Fresh Paseo metadata may enrich the
  // title and model, but it must not resurrect an external owner for an idle
  // conversation observed after #349.
  assert.equal(mergedCodex.status, "idle");
  assert.equal(mergedCodex.externalBusy, false);
  assert.equal(mergedCodex.liveOwner, null);
});

test("#144-2 Local AGY live tail increments on appended lines and accurately transitions running -> idle without false positives on old files", () => {
  const brainDir = path.join(tempRoot, "agy-tail-brain");
  const cid = "22222222-3333-4444-8555-666666666666";
  const oldMtime = Date.now() - 3_600_000; // 1 hour old

  // Historical file that even ended mid-turn MUST stay idle (no false positive!)
  const filePath = writeAgyTranscript(
    brainDir,
    cid,
    [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date(oldMtime - 5000).toISOString(),
        content: "<USER_REQUEST>历史对话第一轮</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(oldMtime).toISOString(),
        model: "gemini-4-neon",
        input_tokens: 500,
        output_tokens: 100,
        content: "历史回复完毕。",
      },
    ],
    oldMtime,
  );

  let fakeNow = Date.now();
  const discovered = discoverLocalAgySessions({ brainDir, paseoDir: path.join(tempRoot, "no-paseo"), now: fakeNow });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0]!.status, "idle");
  assert.equal(discovered[0]!.externalBusy, false);

  const tailer = new LocalAgyTranscriptTailer({
    conversationId: cid,
    brainDir,
    paseoDir: path.join(tempRoot, "no-paseo"),
    now: () => fakeNow,
  });
  const init = tailer.initialSnapshot();
  assert.equal(init.session.status, "idle");
  assert.equal(init.turns.length, 1);

  // External process appends a new user turn + thinking + tool call
  fs.appendFileSync(
    filePath,
    [
      JSON.stringify({
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date(fakeNow).toISOString(),
        content: "<USER_REQUEST>实时检查构建状态</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(fakeNow + 1000).toISOString(),
        model: "gemini-4-neon",
        input_tokens: 900,
        output_tokens: 120,
        thinking: "Running build check...",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"npm run build"' } }],
      }),
    ].join("\n") + "\n",
  );

  fakeNow += 1_500;
  const tick1 = tailer.poll();
  assert.ok(tick1);
  assert.equal(tick1.grew, true);
  assert.equal(tick1.statusChanged, true);
  assert.equal(tick1.snapshot.session.status, "running");
  assert.equal(tick1.snapshot.session.externalBusy, true);
  assert.equal(tick1.snapshot.session.liveOwner, "external");
  assert.equal(tick1.changedTurns.length, 1);
  assert.equal(tick1.changedTurns[0]!.items.some((i) => i.type === "reasoning"), true);
  assert.equal(tick1.changedTurns[0]!.items.some((i) => i.type === "commandExecution"), true);

  // External process appends tool output + final answer
  fs.appendFileSync(
    filePath,
    [
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        created_at: new Date(fakeNow + 500).toISOString(),
        content: "Command exited with code 0.\nCommand output:\nBuild succeeded",
      }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(fakeNow + 1000).toISOString(),
        model: "gemini-4-neon",
        input_tokens: 1000,
        output_tokens: 200,
        content: "构建成功，没有错误。",
      }),
    ].join("\n") + "\n",
  );

  fakeNow += 1_500;
  const tick2 = tailer.poll();
  assert.ok(tick2);
  assert.equal(tick2.grew, true);
  const latestTurn = tick2.changedTurns.at(-1)!;
  assert.equal(latestTurn.items.find((i) => i.type === "agentMessage")?.text, "构建成功，没有错误。");
  assert.equal(latestTurn.items.find((i) => i.type === "commandExecution")?.tool?.exitCode, 0);
  assert.ok((tick2.snapshot.usage?.totalTokens ?? 0) >= 2820);

  // After > EXTERNAL_ACTIVE_WINDOW_MS quiet period, transitions cleanly back to idle!
  fakeNow += EXTERNAL_ACTIVE_WINDOW_MS + 2_000;
  const tick3 = tailer.poll();
  assert.ok(tick3);
  assert.equal(tick3.statusChanged, true);
  assert.equal(tick3.snapshot.session.status, "idle");
  assert.equal(tick3.snapshot.session.externalBusy, false);
  assert.equal(tick3.snapshot.session.liveOwner, null);
});

test("#144-3 Direct local AGY resume builds exact argv, blocks external busy with 409 session_busy_external, and enforces per-session mutex", async () => {
  const brainDir = path.join(tempRoot, "agy-resume-brain");
  const workspaceDir = path.join(tempRoot, "agy-resume-cwd");
  fs.mkdirSync(workspaceDir, { recursive: true });

  const busyCid = "33333333-4444-4555-8666-777777777777";
  const idleCid = "44444444-5555-4666-8777-888888888888";
  const now = Date.now();

  // Active external turn (recent mtime + open USER_INPUT step)
  writeAgyTranscript(
    brainDir,
    busyCid,
    [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date(now - 500).toISOString(),
        cwd: workspaceDir,
        content: "<USER_REQUEST>正在被外部进程执行</USER_REQUEST>",
      },
    ],
    now - 500,
  );

  // Idle conversation (completed answer 60s ago)
  writeAgyTranscript(
    brainDir,
    idleCid,
    [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date(now - 70_000).toISOString(),
        cwd: workspaceDir,
        content: "<USER_REQUEST>初始问题</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(now - 60_000).toISOString(),
        content: "已完成回复。",
      },
    ],
    now - 60_000,
  );

  // 1. Command spec verification
  const spec = buildLocalAgyResumeCommand({
    hostConfig: localHost.config,
    conversationId: idleCid,
    prompt: "继续第二步修复",
    cwd: workspaceDir,
    model: "gemini-4-neon",
    effort: "high",
    mode: "auto",
    binaryOverride: "agy",
  });
  assert.equal(spec.command, "agy");
  assert.equal(spec.deliveryMode, "arg");
  assert.deepEqual(spec.args, [
    "--output-format=stream-json",
    `--resume=${idleCid}`,
    "--model=gemini-4-neon",
    "--effort=high",
    "--mode=auto",
    "--print=继续第二步修复",
  ]);
  assert.equal(spec.cwd, workspaceDir);

  // 2. External busy check returns structured 409 session_busy_external
  const busyInspection = inspectLocalAgyBusyState(busyCid, {
    brainDir,
    paseoDir: path.join(tempRoot, "no-paseo"),
    now,
  });
  assert.equal(busyInspection.externalBusy, true);

  let spawnCalled = false;
  await assert.rejects(
    () =>
      sendLocalAgyResumeMessage({
        userId: user.id,
        host: localHost,
        conversationId: busyCid,
        text: "不应该启动",
        brainDir,
        paseoDir: path.join(tempRoot, "no-paseo"),
        binaryOverride: "agy",
        now,
        spawnFn: () => {
          spawnCalled = true;
          return new FakeChildProcess() as unknown as ChildProcessWithoutNullStreams;
        },
      }),
    (err: unknown) =>
      err instanceof LocalAgyResumeError &&
      err.status === 409 &&
      err.code === "session_busy_external",
  );
  assert.equal(spawnCalled, false);

  // 3. Idle conversation launches cleanly, writes prompt to stdin, holds mutex, and releases on finish
  let spawnedChild: FakeChildProcess | null = null;
  let capturedArgs: readonly string[] = [];
  let capturedCwd: string | undefined;

  const result = await sendLocalAgyResumeMessage({
    userId: user.id,
    host: localHost,
    conversationId: idleCid,
    text: "继续第二步修复",
    brainDir,
    paseoDir: path.join(tempRoot, "no-paseo"),
    binaryOverride: "agy",
    now,
    spawnFn: (_cmd, args, opts) => {
      capturedArgs = args;
      capturedCwd = opts.cwd;
      spawnedChild = new FakeChildProcess();
      return spawnedChild as unknown as ChildProcessWithoutNullStreams;
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.mode, "resume");
  assert.equal(result.conversationId, idleCid);
  assert.deepEqual(capturedArgs, [
    "--output-format=stream-json",
    `--resume=${idleCid}`,
    "--print=继续第二步修复",
  ]);
  assert.equal(capturedCwd, workspaceDir);
  assert.equal(spawnedChild!.writtenInput.trim(), "");
  assert.equal(activeLocalAgyTurns.has(idleCid), true);
  assert.equal(isLocalAgyHubTurnActive(idleCid), true);

  // Concurrent second send while mutex held -> 409 conflict
  await assert.rejects(
    () =>
      sendLocalAgyResumeMessage({
        userId: user.id,
        host: localHost,
        conversationId: idleCid,
        text: "并发消息",
        brainDir,
        paseoDir: path.join(tempRoot, "no-paseo"),
        binaryOverride: "agy",
        now,
      }),
    (err: unknown) => err instanceof LocalAgyResumeError && err.status === 409 && err.code === "conflict",
  );

  // Interrupt cleans up lock cleanly
  const interrupted = interruptLocalAgyResume(idleCid);
  assert.equal(interrupted.ok, true);
  assert.equal(spawnedChild!.killed, true);
  assert.equal(activeLocalAgyTurns.has(idleCid), false);
  assert.equal(isLocalAgyHubTurnActive(idleCid), false);
});

test("#144-4 Zero-destructive import-paseo imports workspaces, syncs custom titles idempotently, and never touches Paseo files", () => {
  const paseoDir = path.join(tempRoot, "paseo-import");
  const agentsDir = path.join(paseoDir, "agents", "C-Projects-Alpha");
  fs.mkdirSync(agentsDir, { recursive: true });

  const wsA = path.join(tempRoot, "project-alpha");
  const wsB = path.join(tempRoot, "project-beta");
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  const agyUuid = "55555555-6666-4777-8888-999999999999";
  const codexUuid = "01a25555-6666-7777-8888-999999999999";
  const agentAFile = path.join(agentsDir, "imp-agy-1.json");
  const agentAContent = JSON.stringify({
    id: "imp-agy-1",
    provider: "antigravity",
    cwd: wsA,
    title: "重构 Alpha 前端路由",
    lastStatus: "closed",
    lastActivityAt: Date.now() - 10_000,
    runtimeInfo: {
      provider: "antigravity",
      sessionId: `plugin:{"version":1,"data":{"sessionId":"${agyUuid}"}}`,
    },
  });
  fs.writeFileSync(agentAFile, agentAContent, "utf8");
  const beforeStat = fs.statSync(agentAFile);

  fs.writeFileSync(
    path.join(agentsDir, "imp-codex-1.json"),
    JSON.stringify({
      id: "imp-codex-1",
      provider: "codex",
      cwd: wsB,
      title: "Beta 服务端性能优化",
      lastStatus: "closed",
      lastActivityAt: Date.now() - 5_000,
      persistence: { provider: "codex", sessionId: codexUuid },
    }),
    "utf8",
  );
  // Broad root path should be ignored safely
  fs.writeFileSync(
    path.join(agentsDir, "imp-root-skip.json"),
    JSON.stringify({
      id: "imp-root-skip",
      provider: "codex",
      cwd: "C:\\",
      title: "Paseo · imp-root",
      lastStatus: "closed",
    }),
    "utf8",
  );

  // First import
  const first = importLocalPaseoForHost(user.id, localHost, { paseoDir });
  assert.equal(first.ok, true);
  assert.equal(first.scannedAgents, 3);
  assert.equal(first.addedWorkspaces, 2);
  assert.equal(first.skippedWorkspaces, 0);
  assert.equal(first.syncedTitles, 2);
  assert.equal(first.linkedSessions, 2);

  // Verify DB workspaces and synced custom titles
  const workspaces = dbMod.listWorkspaces(user.id).filter((w) => w.hostId === localHost.id);
  assert.equal(workspaces.length, 2);

  const agyState = dbMod.getConversationState(
    user.id,
    conversationIdentityKey({ providerId: "agy", hostId: localHost.id, nativeId: agyUuid }),
  );
  assert.equal(agyState?.customTitle, "重构 Alpha 前端路由");

  const codexState = dbMod.getConversationState(
    user.id,
    conversationIdentityKey({ providerId: "codex", hostId: localHost.id, nativeId: codexUuid }),
  );
  assert.equal(codexState?.customTitle, "Beta 服务端性能优化");

  // Second import is completely idempotent (0 new workspaces, 2 skipped, 0 newly synced titles)
  const second = importLocalPaseoForHost(user.id, localHost, { paseoDir });
  assert.equal(second.addedWorkspaces, 0);
  assert.equal(second.skippedWorkspaces, 2);
  assert.equal(second.syncedTitles, 0);
  assert.equal(second.linkedSessions, 2);

  // Paseo files are strictly untouched!
  const afterStat = fs.statSync(agentAFile);
  assert.equal(fs.readFileSync(agentAFile, "utf8"), agentAContent);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
});

test.after(() => {
  dbMod.db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
