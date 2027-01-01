import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import express from "express";
import fs from "node:fs";
import http from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { listenOnEphemeralPort } from "./ephemeral-port.ts";

const tempBase = await realpath(os.tmpdir());
const tempDir = await mkdtemp(path.join(tempBase, "codex-ephemeral-turn-lease-"));
process.env.CODEX_HUB_DATA = tempDir;

const {
  db,
  createUser,
  insertHost,
  saveConversationState,
  setUserClaudeResumeMode,
} = await import("../src/db.js");
const { createSessionToken } = await import("../src/auth.js");
const { conversationIdentityKey } = await import("../src/contracts.js");
const { resolveGatewayCodexBinary } = await import("../src/codexTerminalPrereq.js");
const { HostConnection } = await import("../src/rpc/host-connection.js");
const { RpcError } = await import("../src/rpc/transport.js");
const {
  TurnLeaseBusyError,
  TurnLeaseCoordinator,
  turnLeaseCoordinator,
  turnLeaseKey,
} = await import("../src/sessions/turnLease.js");
const {
  codexWriterLockPath,
  inspectLocalCodexExternalBusy,
  resolveCodexHome,
} = await import("../src/providers/codex/writerLock.js");
const {
  closeAllEphemeralCodexTurns,
  hasActiveEphemeralCodexWorker,
  interruptLocalCodexEphemeralTurn,
  isLocalCodexThreadHubOwned,
  listEphemeralPendingRequests,
  respondEphemeralRequest,
  sendLocalCodexEphemeralMessage,
  startLocalEphemeralCodexThread,
  subscribeEphemeralCodexEvents,
  waitForEphemeralCodexWorkerExit,
} = await import("../src/providers/codex/ephemeralTurn.js");
const { CodexCommandRunnerUnavailableError } = await import(
  "../src/providers/codex/commandRunnerCapability.js"
);
const { injectSessionText, SessionInjectionError } = await import("../src/sessionInjection.js");
const { registerClaudeSessionInputHandler } = await import("../src/routes/sessions/input.js");
const { enrichCodexStreamSummary } = await import("../src/routes/sessions/stream.js");
const { sessionsRouter } = await import("../src/routes/sessions.js");

const userId = "user-codex-lease";
createUser({
  id: userId,
  username: "codex-lease-tester",
  passwordHash: "unused",
  role: "admin",
});

const localCodexHome = path.join(tempDir, "codex-home-fixture");
fs.mkdirSync(path.join(localCodexHome, "thread-writer-locks"), { recursive: true });

const localHost = insertHost(userId, "host-local-codex", {
  name: "Local Codex Fixture",
  kind: "local",
  codexHome: localCodexHome,
});

test.after(async () => {
  registerClaudeSessionInputHandler(null);
  await closeAllEphemeralCodexTurns();
  turnLeaseCoordinator.clear();
  db.close();
  const target = await realpath(tempDir);
  assert.equal(path.dirname(target), tempBase);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface MockRpcChildController {
  child: ChildProcessWithoutNullStreams;
  receivedRequests: Array<{ id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown }>;
  stdinEnded: boolean;
  sendNotification: (method: string, params: Record<string, unknown>) => void;
  sendServerRequest: (id: number | string, method: string, params: Record<string, unknown>) => void;
  exitNow: (code?: number) => void;
}

function createMockAppServerChild(options: {
  onRequest?: (
    req: { id: number | string; method: string; params: Record<string, unknown> },
    respond: (result: unknown) => void,
    respondError: (code: number, message: string) => void,
    ctrl: MockRpcChildController,
  ) => void;
  autoExitOnStdinEnd?: boolean;
} = {}): MockRpcChildController {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const receivedRequests: MockRpcChildController["receivedRequests"] = [];
  let exited = false;
  let exitCode: number | null = null;

  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 424242,
    killed: false,
    signalCode: null as NodeJS.Signals | null,
    get exitCode() {
      return exitCode;
    },
    kill: () => {
      if (!exited) ctrl.exitNow(0);
      return true;
    },
  }) as unknown as ChildProcessWithoutNullStreams;

  const ctrl: MockRpcChildController = {
    child,
    receivedRequests,
    stdinEnded: false,
    sendNotification: (method, params) => {
      stdout.write(`${JSON.stringify({ method, params })}\n`);
    },
    sendServerRequest: (id, method, params) => {
      stdout.write(`${JSON.stringify({ id, method, params })}\n`);
    },
    exitNow: (code = 0) => {
      if (exited) return;
      exited = true;
      exitCode = code;
      stdout.end();
      stderr.end();
      emitter.emit("exit", code, null);
      emitter.emit("close", code, null);
    },
  };

  const rl = readline.createInterface({ input: stdin });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as {
      id?: number | string;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
    };
    receivedRequests.push(msg);
    if (msg.method && msg.id !== undefined) {
      const respond = (result: unknown) => {
        stdout.write(`${JSON.stringify({ id: msg.id, result })}\n`);
      };
      const respondError = (code: number, message: string) => {
        stdout.write(`${JSON.stringify({ id: msg.id, error: { code, message } })}\n`);
      };
      if (options.onRequest) {
        options.onRequest(
          { id: msg.id, method: msg.method, params: msg.params ?? {} },
          respond,
          respondError,
          ctrl,
        );
        return;
      }
      if (msg.method === "initialize") respond({ userAgent: "codex_cli_rs/0.172.0" });
      else if (msg.method === "thread/resume") respond({ thread: { id: msg.params?.threadId } });
      else if (msg.method === "turn/start") respond({ turn: { id: `turn-${receivedRequests.length}` } });
      else if (msg.method === "turn/steer") respond({});
      else if (msg.method === "turn/interrupt") respond({});
      else if (msg.method === "command/exec") {
        respond({ exitCode: 0, stdout: "SOVREL_COMMAND_RUNNER_OK\n", stderr: "" });
      }
      else respond({});
    }
  });

  stdin.on("finish", () => {
    ctrl.stdinEnded = true;
    if (options.autoExitOnStdinEnd !== false) {
      setTimeout(() => ctrl.exitNow(0), 10);
    }
  });

  return ctrl;
}

test("TurnLeaseCoordinator enforces exclusive per-session leases and structured 409 errors", () => {
  const coordinator = new TurnLeaseCoordinator(() => 1_700_000_000_000);
  const key = turnLeaseKey("host-1", "thread-1");
  assert.equal(key, "host-1\0thread-1");
  assert.equal(coordinator.getActiveLease(key), null);
  assert.equal(coordinator.isHubLeased(key), false);

  const lease = coordinator.acquire(key, {
    kind: "hub",
    label: "codex-ephemeral",
    provider: "codex",
    userId: "u1",
  });
  assert.equal(lease.key, key);
  assert.equal(lease.acquiredAt, 1_700_000_000_000);
  assert.equal(coordinator.isHubLeased(key), true);
  assert.equal(coordinator.getActiveLease(key)?.leaseId, lease.leaseId);

  assert.throws(
    () => coordinator.acquire(key, { kind: "hub", label: "second-caller" }),
    (error: unknown) => {
      assert.ok(error instanceof TurnLeaseBusyError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "session_busy_external");
      assert.equal(error.ownerHint, "codex-ephemeral");
      const body = error.toHttpBody();
      assert.equal(body.code, "session_busy_external");
      assert.equal(body.ownerHint, "codex-ephemeral");
      assert.equal(body.message, error.message);
      assert.equal(body.error, error.message);
      return true;
    },
  );

  // Wrong leaseId does not release the active lease.
  assert.equal(coordinator.release(key, "wrong-lease-id"), false);
  assert.equal(coordinator.isHubLeased(key), true);

  assert.equal(coordinator.release(key, lease.leaseId), true);
  assert.equal(coordinator.getActiveLease(key), null);
  assert.equal(coordinator.isHubLeased(key), false);
});

test("writerLock inspects missing, hub-owned, PID-locked, stale, and POSIX flock states", () => {
  const home = path.join(tempDir, "writer-lock-unit");
  const locksDir = path.join(home, "thread-writer-locks");
  fs.mkdirSync(locksDir, { recursive: true });

  assert.equal(resolveCodexHome(home), path.resolve(home));
  assert.equal(codexWriterLockPath("../escape", home), null);
  assert.equal(codexWriterLockPath("bad/id", home), null);

  // 1. Missing lock file
  const missing = inspectLocalCodexExternalBusy("thread-missing", { codexHome: home });
  assert.equal(missing.externalBusy, false);
  assert.equal(missing.reason, "no_lock_file");

  // 2. Hub-owned lock is never treated as external busy
  const hubLockPath = codexWriterLockPath("thread-hub", home)!;
  fs.writeFileSync(hubLockPath, JSON.stringify({ pid: process.pid }));
  const hubRes = inspectLocalCodexExternalBusy("thread-hub", {
    codexHome: home,
    hubOwned: true,
  });
  assert.equal(hubRes.externalBusy, false);
  assert.equal(hubRes.reason, "hub_owned");

  // 3. Live PID lock file -> externalBusy: true
  const livePidRes = inspectLocalCodexExternalBusy("thread-hub", {
    codexHome: home,
    hubOwned: false,
    isPidAlive: (pid) => pid === process.pid,
  });
  assert.equal(livePidRes.externalBusy, true);
  assert.equal(livePidRes.reason, "lock_pid_alive");

  // 4. Dead PID lock file -> stale
  const deadLockPath = codexWriterLockPath("thread-dead", home)!;
  fs.writeFileSync(deadLockPath, JSON.stringify({ pid: 99999999 }));
  const deadRes = inspectLocalCodexExternalBusy("thread-dead", {
    codexHome: home,
    isPidAlive: () => false,
  });
  assert.equal(deadRes.externalBusy, false);
  assert.equal(deadRes.reason, "stale_lock_file");

  // 5. Empty 0-byte leftover file on Windows -> unlocked/stale
  const emptyLockPath = codexWriterLockPath("thread-empty", home)!;
  fs.writeFileSync(emptyLockPath, "");
  const winStale = inspectLocalCodexExternalBusy("thread-empty", {
    codexHome: home,
    platform: "win32",
  });
  assert.equal(winStale.externalBusy, false);
  assert.equal(winStale.reason, "stale_lock_file");

  // 6. Empty 0-byte file on POSIX -> delegates to advisory flock probe
  const posixBusy = inspectLocalCodexExternalBusy("thread-empty", {
    codexHome: home,
    platform: "linux",
    probePosixLock: () => "busy",
  });
  assert.equal(posixBusy.externalBusy, true);
  assert.equal(posixBusy.reason, "posix_flock_busy");

  const posixFree = inspectLocalCodexExternalBusy("thread-empty", {
    codexHome: home,
    platform: "linux",
    probePosixLock: () => "free",
  });
  assert.equal(posixFree.externalBusy, false);
  assert.equal(posixFree.reason, "stale_lock_file");
});

test("HostConnection blocks thread/resume on local hosts to prevent pinning writer locks", async () => {
  const connection = new HostConnection(localHost);
  await assert.rejects(
    connection.request("thread/resume", { threadId: "thread-local-1" }),
    (error: unknown) => {
      assert.ok(error instanceof RpcError);
      assert.equal(error.method, "thread/resume");
      assert.match(error.message, /disabled on the long-lived local Codex HostConnection/i);
      return true;
    },
  );
  await connection.closeAsync();
});

test("ephemeralTurn bridges streaming events, approvals, steer, queued follow-up, and exits cleanly to release lease", async () => {
  const coordinator = new TurnLeaseCoordinator();
  const threadId = "thread-mock-lifecycle";
  const key = turnLeaseKey(localHost.id, threadId);
  let turnCounter = 0;
  let activeCtrl: MockRpcChildController | null = null;

  const events: Array<Record<string, unknown>> = [];
  const unsub = subscribeEphemeralCodexEvents(userId, localHost.id, threadId, (evt) => {
    events.push(evt as unknown as Record<string, unknown>);
  });

  try {
    const startResult = await sendLocalCodexEphemeralMessage({
      userId,
      host: localHost,
      threadId,
      clientId: crypto.randomUUID(),
      items: [{ type: "text", text: "First prompt" }],
      model: "gpt-5.4",
      runtime: {
        codexBinOverride: "mock-codex",
        leaseCoordinator: coordinator,
        inspectExternalBusy: () => ({ externalBusy: false, lockPath: null, reason: "no_lock_file" }),
        spawnFn: () => {
          activeCtrl = createMockAppServerChild({
            onRequest: (req, respond) => {
              if (req.method === "initialize") respond({ userAgent: "codex/0.172.0" });
              else if (req.method === "command/exec") {
                respond({ exitCode: 0, stdout: "SOVREL_COMMAND_RUNNER_OK\n", stderr: "" });
              }
              else if (req.method === "thread/resume") respond({ thread: { id: threadId } });
              else if (req.method === "turn/start") {
                turnCounter += 1;
                respond({ turn: { id: `turn-${turnCounter}` } });
              } else {
                respond({});
              }
            },
          });
          return activeCtrl.child;
        },
      },
    });

    assert.deepEqual(startResult, { mode: "start", turnId: "turn-1" });
    assert.ok(activeCtrl);
    assert.equal(coordinator.isHubLeased(key), true);
    assert.equal(hasActiveEphemeralCodexWorker(localHost.id, threadId), true);
    assert.equal(isLocalCodexThreadHubOwned(localHost.id, threadId, coordinator), true);

    // Emit streaming notifications + approval server request
    activeCtrl!.sendNotification("turn/started", { threadId, turn: { id: "turn-1" } });
    activeCtrl!.sendNotification("item/agentMessage/delta", { threadId, delta: "Hello world" });
    activeCtrl!.sendNotification("turn/plan/updated", { threadId, plan: [{ step: "inspect" }] });
    activeCtrl!.sendServerRequest("native-req-1", "item/commandExecution/requestApproval", {
      threadId,
      command: "echo ok",
    });

    await new Promise((r) => setTimeout(r, 30));
    const pending = listEphemeralPendingRequests(userId, localHost.id, threadId);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.method, "item/commandExecution/requestApproval");

    // Respond to approval request -> forwarded to ephemeral worker stdin
    const outcome = respondEphemeralRequest(
      userId,
      localHost.id,
      pending[0]!.id,
      { decision: "accept" },
      threadId,
    );
    assert.equal(outcome, "accepted");
    assert.equal(listEphemeralPendingRequests(userId, localHost.id, threadId).length, 0);

    // Steer on the active worker
    const steerRes = await sendLocalCodexEphemeralMessage({
      userId,
      host: localHost,
      threadId,
      clientId: crypto.randomUUID(),
      items: [{ type: "text", text: "Steer now" }],
      mode: "steer",
      runtime: { leaseCoordinator: coordinator },
    });
    assert.deepEqual(steerRes, { mode: "steer", turnId: "turn-1" });

    // Queue a follow-up message while turn 1 is still active
    const queueRes = await sendLocalCodexEphemeralMessage({
      userId,
      host: localHost,
      threadId,
      clientId: crypto.randomUUID(),
      items: [{ type: "text", text: "Queued second prompt" }],
      mode: "auto",
      runtime: { leaseCoordinator: coordinator },
    });
    assert.deepEqual(queueRes, { mode: "queue", queued: true, turnId: "turn-1" });

    // Complete turn 1 -> worker must NOT exit yet; it must drain queued turn 2!
    activeCtrl!.sendNotification("turn/completed", {
      threadId,
      turn: { id: "turn-1", status: "completed" },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(activeCtrl!.stdinEnded, false, "worker must stay alive to drain queued follow-up");
    assert.equal(turnCounter, 2, "queued follow-up must trigger turn/start #2");

    // Complete turn 2 with empty queue -> worker must gracefully stdin.end() and release lease!
    activeCtrl!.sendNotification("turn/completed", {
      threadId,
      turn: { id: "turn-2", status: "completed" },
    });
    await waitForEphemeralCodexWorkerExit(localHost.id, threadId);

    assert.equal(activeCtrl!.stdinEnded, true, "worker must close stdin gracefully to release .lock");
    assert.equal(coordinator.isHubLeased(key), false, "lease must be released after worker exit");
    assert.equal(hasActiveEphemeralCodexWorker(localHost.id, threadId), false);
    assert.ok(events.some((e) => e.method === "item/agentMessage/delta"));
    assert.ok(events.some((e) => e.method === "turn/plan/updated"));
    assert.ok(events.some((e) => e.method === "hub/requestInvalidated"));
    assert.ok(
      activeCtrl!.receivedRequests.some(
        (r) => r.id === "native-req-1" && (r.result as { decision?: string })?.decision === "accept",
      ),
    );
  } finally {
    unsub();
  }
});

test("ephemeralTurn interrupts active turn, exits cleanly, and refuses external busy with 409 session_busy_external", async () => {
  const coordinator = new TurnLeaseCoordinator();
  const threadId = "thread-mock-interrupt";
  const key = turnLeaseKey(localHost.id, threadId);

  // External busy check rejects BEFORE spawning any worker
  let spawnedCount = 0;
  await assert.rejects(
    sendLocalCodexEphemeralMessage({
      userId,
      host: localHost,
      threadId,
      clientId: crypto.randomUUID(),
      items: [{ type: "text", text: "Blocked by external lock" }],
      runtime: {
        codexBinOverride: "mock-codex",
        leaseCoordinator: coordinator,
        inspectExternalBusy: () => ({
          externalBusy: true,
          lockPath: "/tmp/mock.lock",
          reason: "os_lock_busy",
        }),
        spawnFn: () => {
          spawnedCount += 1;
          return createMockAppServerChild().child;
        },
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof TurnLeaseBusyError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "session_busy_external");
      return true;
    },
  );
  assert.equal(spawnedCount, 0);
  assert.equal(coordinator.isHubLeased(key), false);

  // Start a turn, then interrupt it -> worker sends turn/interrupt and exits gracefully
  let activeCtrl: MockRpcChildController | null = null;
  await sendLocalCodexEphemeralMessage({
    userId,
    host: localHost,
    threadId,
    clientId: crypto.randomUUID(),
    items: [{ type: "text", text: "Interrupt me" }],
    runtime: {
      codexBinOverride: "mock-codex",
      leaseCoordinator: coordinator,
      inspectExternalBusy: () => ({ externalBusy: false, lockPath: null, reason: "no_lock_file" }),
      spawnFn: () => {
        activeCtrl = createMockAppServerChild({
          onRequest: (req, respond, _err, ctrl) => {
            if (req.method === "initialize") respond({ userAgent: "codex/0.172.0" });
            else if (req.method === "command/exec") {
              respond({ exitCode: 0, stdout: "SOVREL_COMMAND_RUNNER_OK\n", stderr: "" });
            }
            else if (req.method === "thread/resume") respond({ thread: { id: threadId } });
            else if (req.method === "turn/start") respond({ turn: { id: "turn-int-1" } });
            else if (req.method === "turn/interrupt") {
              respond({});
              setTimeout(() => {
                ctrl.sendNotification("turn/interrupted", { threadId, turnId: "turn-int-1" });
              }, 10);
            } else {
              respond({});
            }
          },
        });
        return activeCtrl.child;
      },
    },
  });

  const interrupted = await interruptLocalCodexEphemeralTurn({
    userId,
    host: localHost,
    threadId,
    runtime: { leaseCoordinator: coordinator },
  });
  assert.deepEqual(interrupted, { turnId: "turn-int-1" });
  await waitForEphemeralCodexWorkerExit(localHost.id, threadId);
  assert.equal(activeCtrl!.stdinEnded, true);
  assert.equal(coordinator.isHubLeased(key), false);
});

test("startLocalEphemeralCodexThread parks a new thread and promotes it on first message without thread/resume", async () => {
  const coordinator = new TurnLeaseCoordinator();
  let ctrl: MockRpcChildController | null = null;

  const created = await startLocalEphemeralCodexThread({
    userId,
    host: localHost,
    params: { cwd: tempDir },
    runtime: {
      codexBinOverride: "mock-codex",
      spawnFn: () => {
        ctrl = createMockAppServerChild({
          onRequest: (req, respond) => {
            if (req.method === "initialize") respond({ userAgent: "codex/0.172.0" });
            else if (req.method === "command/exec") {
              respond({ exitCode: 0, stdout: "SOVREL_COMMAND_RUNNER_OK\n", stderr: "" });
            }
            else if (req.method === "thread/start") {
              respond({ thread: { id: "new-thread-1", cwd: tempDir, status: { type: "idle" } } });
            } else if (req.method === "turn/start") {
              respond({ turn: { id: "first-turn-1" } });
            } else {
              respond({});
            }
          },
        });
        return ctrl.child;
      },
    },
  });

  assert.equal(created.sessionId, "new-thread-1");
  assert.equal(isLocalCodexThreadHubOwned(localHost.id, "new-thread-1", coordinator), true);

  const started = await sendLocalCodexEphemeralMessage({
    userId,
    host: localHost,
    threadId: "new-thread-1",
    clientId: crypto.randomUUID(),
    items: [{ type: "text", text: "Materialize first turn" }],
    runtime: { leaseCoordinator: coordinator },
  });
  assert.deepEqual(started, { mode: "start", turnId: "first-turn-1" });
  assert.equal(
    ctrl!.receivedRequests.some((r) => r.method === "thread/resume"),
    false,
    "promoted brand-new thread must call turn/start directly without thread/resume",
  );

  ctrl!.sendNotification("turn/completed", {
    threadId: "new-thread-1",
    turn: { id: "first-turn-1", status: "completed" },
  });
  await waitForEphemeralCodexWorkerExit(localHost.id, "new-thread-1");
  assert.equal(ctrl!.stdinEnded, true);
  assert.equal(coordinator.isHubLeased(turnLeaseKey(localHost.id, "new-thread-1")), false);
});

test("sessionInjection uses ephemeralTurn for local hosts and maps external busy to 409 session_busy_external", async () => {
  const coordinator = new TurnLeaseCoordinator();
  await assert.rejects(
    injectSessionText(userId, localHost.id, "inject-busy-thread", "Worker summary", {
      ephemeralRuntime: {
        leaseCoordinator: coordinator,
        inspectExternalBusy: () => ({
          externalBusy: true,
          lockPath: "/tmp/busy.lock",
          reason: "os_lock_busy",
        }),
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof SessionInjectionError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "session_busy_external");
      return true;
    },
  );

  let ctrl: MockRpcChildController | null = null;
  const injected = await injectSessionText(userId, localHost.id, "inject-ok-thread", "Summary text", {
    ephemeralRuntime: {
      codexBinOverride: "mock-codex",
      leaseCoordinator: coordinator,
      inspectExternalBusy: () => ({ externalBusy: false, lockPath: null, reason: "no_lock_file" }),
      spawnFn: () => {
        ctrl = createMockAppServerChild();
        return ctrl.child;
      },
    },
  });
  assert.equal(injected.mode, "start");
  assert.ok(injected.turnId);
  ctrl!.sendNotification("turn/completed", {
    threadId: "inject-ok-thread",
    turn: { id: injected.turnId, status: "completed" },
  });
  await waitForEphemeralCodexWorkerExit(localHost.id, "inject-ok-thread");
  assert.equal(ctrl!.stdinEnded, true);
});

test("input.ts and stream.ts guard paseo:/claude: boundaries and enrichCodexStreamSummary preserves customTitle + externalBusy", async () => {
  // 1. Test enrichCodexStreamSummary preserves customTitle and externalBusy from writerLock
  const threadId = "thread-meta-preserve";
  const identityKey = conversationIdentityKey({
    providerId: "codex",
    hostId: localHost.id,
    nativeId: threadId,
  });
  saveConversationState({
    userId,
    conversationId: identityKey,
    provider: "codex",
    hostId: localHost.id,
    nativeId: threadId,
    customTitle: "Pinned Custom Title",
  });

  // Simulate an external live PID lock file for this thread
  const lockFile = codexWriterLockPath(threadId, localCodexHome)!;
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid }));

  const enrichedBusy = enrichCodexStreamSummary(userId, localHost, {
    id: threadId,
    title: "Raw Codex Title",
    cwd: tempDir,
    nativeProjectId: null,
    projectId: null,
    source: "codex",
    updatedAt: Date.now(),
    createdAt: Date.now(),
    status: "running",
    model: "gpt-5.4",
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "native-external",
    rolloutPath: null,
    originSource: "paseo",
    paseoAgentId: "agent-paseo-123",
    paseoProvider: "codex",
  });
  assert.equal(enrichedBusy.title, "Pinned Custom Title");
  assert.equal(enrichedBusy.customTitle, "Pinned Custom Title");
  assert.equal(enrichedBusy.originSource, "paseo");
  assert.equal(enrichedBusy.paseoAgentId, "agent-paseo-123");
  assert.equal(enrichedBusy.externalBusy, true);
  assert.equal(enrichedBusy.status, "running");
  assert.equal(enrichedBusy.liveOwner, "external");

  // Remove external lock -> externalBusy flips back to false while preserving title & Paseo metadata
  fs.rmSync(lockFile, { force: true });
  const enrichedIdle = enrichCodexStreamSummary(userId, localHost, {
    id: threadId,
    title: "Raw Codex Title",
    cwd: tempDir,
    nativeProjectId: null,
    projectId: null,
    source: "codex",
    updatedAt: Date.now(),
    createdAt: Date.now(),
    status: "idle",
    model: "gpt-5.4",
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "native-external",
    rolloutPath: null,
    originSource: "paseo",
    paseoAgentId: "agent-paseo-123",
    paseoProvider: "codex",
  });
  assert.equal(enrichedIdle.title, "Pinned Custom Title");
  assert.equal(enrichedIdle.originSource, "paseo");
  assert.equal(enrichedIdle.paseoAgentId, "agent-paseo-123");
  assert.equal(enrichedIdle.externalBusy, false);

  // 2. Test HTTP routes for paseo: and claude: boundaries
  const sessionToken = createSessionToken(userId);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { cookies?: Record<string, string> }).cookies = {
      ch_session: sessionToken,
    };
    next();
  });
  app.use("/api/hosts", sessionsRouter);

  const server = http.createServer(app);
  const { port } = await listenOnEphemeralPort(() => server);
  try {
    const base = `http://127.0.0.1:${port}`;
    // paseo: messages & interrupt blocked with 409
    const paseoMsg = await fetch(`${base}/api/hosts/${localHost.id}/sessions/paseo:agent-1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "nope" }),
    });
    assert.equal(paseoMsg.status, 409);

    const paseoInt = await fetch(`${base}/api/hosts/${localHost.id}/sessions/paseo:agent-1/interrupt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(paseoInt.status, 409);

    // The built-in Claude handler enforces the pty-only mode before dispatch.
    setUserClaudeResumeMode(userId, "pty-only");
    const claudeDefault = await fetch(`${base}/api/hosts/${localHost.id}/sessions/claude:sess-1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    const claudeDefaultBody = await claudeDefault.text();
    assert.equal(claudeDefault.status, 409, claudeDefaultBody);
    setUserClaudeResumeMode(userId, "turn-resume");

    // claude: invokes clean provider hook when registered without touching Codex RPC
    let hookCalledWith: string | null = null;
    registerClaudeSessionInputHandler({
      sendMessage: async (ctx) => {
        hookCalledWith = ctx.nativeId;
        return { ok: true, mode: "claude-hook", nativeId: ctx.nativeId };
      },
    });
    const claudeHooked = await fetch(`${base}/api/hosts/${localHost.id}/sessions/claude:sess-99/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello claude" }),
    });
    assert.equal(claudeHooked.status, 200);
    assert.equal(hookCalledWith, "sess-99");
    registerClaudeSessionInputHandler(null);

    // claude: /stream goes through Claude read-only SSE channel (never Codex RPC)
    const claudeStream = await fetch(
      `${base}/api/hosts/${localHost.id}/sessions/claude:missing-transcript-id/stream`,
    );
    assert.equal(claudeStream.status, 200);
    assert.match(String(claudeStream.headers.get("content-type") ?? ""), /text\/event-stream/i);
    const claudeSseText = await claudeStream.text();
    assert.match(claudeSseText, /event: error/);

    // paseo: /stream goes through Paseo read-only SSE channel (never Codex RPC)
    const paseoStream = await fetch(
      `${base}/api/hosts/${localHost.id}/sessions/paseo:missing-agent-id/stream`,
    );
    assert.equal(paseoStream.status, 200);
    assert.match(String(paseoStream.headers.get("content-type") ?? ""), /text\/event-stream/i);
    const paseoSseText = await paseoStream.text();
    assert.match(paseoSseText, /event: error/);
  } finally {
    registerClaudeSessionInputHandler(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const realCodexBin = resolveGatewayCodexBinary(process.env.CODEX_HUB_CODEX_BIN || "codex");

test(
  "E2E (real codex app-server): isolated CODEX_HOME alternating lock handoff between external app-server and Sovrel ephemeral worker",
  { skip: !realCodexBin },
  async () => {
    const isolatedHome = path.join(tempDir, "real-e2e-codex-home");
    const tid = "01a24d7a-0000-7000-8000-000000000152";
    const sessionsDir = path.join(isolatedHome, "sessions", "2026", "12", "07");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, `rollout-2026-12-07T06-00-00-${tid}.jsonl`),
      `${JSON.stringify({
        timestamp: "2026-12-07T06:00:00.000Z",
        type: "session_meta",
        payload: {
          id: tid,
          timestamp: "2026-12-07T06:00:00.000Z",
          cwd: isolatedHome,
          originator: "codex_cli_rs",
          cli_version: "0.172.0",
          source: "cli",
        },
      })}\n`,
    );

    const e2eHost = insertHost(userId, "host-real-e2e", {
      name: "Real E2E Local Host",
      kind: "local",
      codexHome: isolatedHome,
      codexBin: realCodexBin!,
    });

    function spawnExternalCodex(): {
      child: ChildProcessWithoutNullStreams;
      request: <T = unknown>(method: string, params?: unknown) => Promise<T>;
      exitGracefully: () => Promise<void>;
    } {
      const child = spawn(realCodexBin!, ["app-server", "--stdio"], {
        env: { ...process.env, CODEX_HOME: isolatedHome },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const rl = readline.createInterface({ input: child.stdout });
      let nextId = 1;
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      rl.on("line", (line) => {
        try {
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || "rpc error"));
            else p.resolve(msg.result);
          }
        } catch {
          /* ignore non-JSON output */
        }
      });
      return {
        child,
        request: <T = unknown>(method: string, params: unknown = {}) => {
          const id = nextId++;
          return new Promise<T>((resolve, reject) => {
            pending.set(id, { resolve: (v) => resolve(v as T), reject });
            child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
          });
        },
        exitGracefully: () =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null) return resolve();
            child.once("exit", () => {
              rl.close();
              resolve();
            });
            child.stdin.end();
          }),
      };
    }

    const ext1 = spawnExternalCodex();
    const coordinator = new TurnLeaseCoordinator();
    try {
      // Phase 1: External Codex client resumes thread and acquires OS writer lock
      await ext1.request("initialize", {
        clientInfo: { name: "external_paseo", title: "external_paseo", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      ext1.child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
      await ext1.request("thread/resume", { threadId: tid });

      const busyCheck = inspectLocalCodexExternalBusy(tid, { codexHome: isolatedHome });
      assert.equal(busyCheck.externalBusy, true, `expected externalBusy=true, got ${JSON.stringify(busyCheck)}`);

      // Sovrel ephemeral worker immediately rejects with 409 session_busy_external
      await assert.rejects(
        sendLocalCodexEphemeralMessage({
          userId,
          host: e2eHost,
          threadId: tid,
          clientId: crypto.randomUUID(),
          items: [{ type: "text", text: "Must fail while external holds lock" }],
          runtime: { leaseCoordinator: coordinator, codexHomeOverride: isolatedHome },
        }),
        (error: unknown) => {
          assert.ok(error instanceof TurnLeaseBusyError);
          assert.equal(error.status, 409);
          assert.equal(error.code, "session_busy_external");
          return true;
        },
      );

      // Phase 2: External client exits gracefully -> .lock disappears
      await ext1.exitGracefully();
      const afterExtExit = inspectLocalCodexExternalBusy(tid, { codexHome: isolatedHome });
      assert.equal(afterExtExit.externalBusy, false);

      // Phase 3: Sovrel ephemeral worker takes over, starts a real turn, terminates it (either
      // fast-fail offline or via interrupt), and exits gracefully to release .lock!
      const started = await sendLocalCodexEphemeralMessage({
        userId,
        host: e2eHost,
        threadId: tid,
        clientId: crypto.randomUUID(),
        items: [{ type: "text", text: "Ephemeral turn from Sovrel" }],
        runtime: {
          leaseCoordinator: coordinator,
          codexHomeOverride: isolatedHome,
          interruptExitTimeoutMs: 2_000,
        },
      });
      assert.equal(started.mode, "start");
      assert.ok(started.turnId);

      // Give codex a brief moment to emit turn/started or fast-fail in isolated CODEX_HOME.
      await new Promise((r) => setTimeout(r, 150));
      if (hasActiveEphemeralCodexWorker(e2eHost.id, tid)) {
        try {
          await interruptLocalCodexEphemeralTurn({
            userId,
            host: e2eHost,
            threadId: tid,
            turnId: started.turnId ?? undefined,
            runtime: { leaseCoordinator: coordinator, codexHomeOverride: isolatedHome },
          });
        } catch {
          /* turn may have already completed and begun graceful shutdown */
        }
      }
      await waitForEphemeralCodexWorkerExit(e2eHost.id, tid);

      // Verify lock file is completely released and lease is cleared!
      const lockPath = codexWriterLockPath(tid, isolatedHome)!;
      assert.equal(fs.existsSync(lockPath), false, "ephemeral worker exit must remove .lock file");
      assert.equal(coordinator.isHubLeased(turnLeaseKey(e2eHost.id, tid)), false);

      // Phase 4: Second external Codex client immediately resumes the thread!
      const ext2 = spawnExternalCodex();
      try {
        await ext2.request("initialize", {
          clientInfo: { name: "external_cli", title: "external_cli", version: "0.1.0" },
          capabilities: { experimentalApi: true },
        });
        ext2.child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
        const resumed = await ext2.request<{ thread?: { id?: string } }>("thread/resume", { threadId: tid });
        assert.equal(resumed.thread?.id, tid);
      } finally {
        await ext2.exitGracefully();
      }
    } finally {
      try {
        await ext1.exitGracefully();
      } catch {
        ext1.child.kill();
      }
    }
  },
);

test("a failed constrained-runner preflight blocks before resume or model dispatch", async () => {
  const threadId = "thread-preflight-blocked";
  let control: MockRpcChildController | null = null;
  const runtime = {
    codexBinOverride: "fixture-codex",
    commandRunnerPreflightTimeoutMs: 200,
    spawnFn: () => {
      control = createMockAppServerChild({
        onRequest(request, respond, respondError) {
          if (request.method === "initialize") {
            respond({ userAgent: "codex_cli_rs/0.172.0" });
            return;
          }
          if (request.method === "command/exec") {
            respondError(-32000, "timed out connecting runner pipe-in");
            return;
          }
          respond({});
        },
      });
      return control.child;
    },
  };

  await assert.rejects(
    sendLocalCodexEphemeralMessage({
      userId,
      host: localHost,
      threadId,
      clientId: crypto.randomUUID(),
      items: [{ type: "text", text: "This prompt must never be dispatched" }],
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
      runtime,
    }),
    (error: unknown) => {
      assert.ok(error instanceof CodexCommandRunnerUnavailableError);
      assert.equal(error.code, "command_runner_unavailable");
      assert.equal(error.reasonCode, "runner_pipe_unavailable");
      assert.equal(error.permissionMode, "workspace");
      return true;
    },
  );

  assert.ok(control);
  const requests = (control as MockRpcChildController).receivedRequests;
  const preflight = requests.find((entry) => entry.method === "command/exec");
  assert.deepEqual(preflight?.params, {
    command: [
      process.platform === "win32" ? "cmd.exe" : "/bin/sh",
      ...(process.platform === "win32"
        ? ["/d", "/s", "/c", "echo SOVREL_COMMAND_RUNNER_OK"]
        : ["-c", "printf '%s' 'SOVREL_COMMAND_RUNNER_OK'"]),
    ],
    sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
  });
  assert.equal(requests.some((entry) => entry.method === "thread/resume"), false);
  assert.equal(requests.some((entry) => entry.method === "turn/start"), false);
  assert.equal(hasActiveEphemeralCodexWorker(localHost.id, threadId), false);
});

test("a healthy sandbox preflight completes before the turn is dispatched", async () => {
  const threadId = "thread-preflight-passed";
  let control: MockRpcChildController | null = null;
  const runtime = {
    codexBinOverride: "fixture-codex",
    commandRunnerPreflightTimeoutMs: 200,
    spawnFn: () => {
      const childControl = createMockAppServerChild({
        onRequest(request, respond) {
          if (request.method === "initialize") {
            respond({ userAgent: "codex_cli_rs/0.172.0" });
            return;
          }
          if (request.method === "command/exec") {
            respond({ exitCode: 0, stdout: "SOVREL_COMMAND_RUNNER_OK\n", stderr: "" });
            return;
          }
          if (request.method === "thread/resume") {
            respond({ thread: { id: threadId } });
            return;
          }
          if (request.method === "turn/start") {
            respond({ turn: { id: "turn-preflight-passed" } });
            setTimeout(() => {
              childControl.sendNotification("turn/completed", {
                threadId,
                turn: { id: "turn-preflight-passed", status: "completed" },
              });
            }, 10);
            return;
          }
          respond({});
        },
      });
      control = childControl;
      return childControl.child;
    },
  };

  const started = await sendLocalCodexEphemeralMessage({
    userId,
    host: localHost,
    threadId,
    clientId: crypto.randomUUID(),
    items: [{ type: "text", text: "This prompt may be dispatched" }],
    approvalPolicy: "on-request",
    sandboxPolicy: { type: "readOnly" },
    runtime,
  });
  assert.deepEqual(started, { mode: "start", turnId: "turn-preflight-passed" });
  await waitForEphemeralCodexWorkerExit(localHost.id, threadId);

  assert.ok(control);
  const methods = (control as MockRpcChildController).receivedRequests
    .map((entry) => entry.method)
    .filter((method): method is string => typeof method === "string");
  assert.ok(methods.indexOf("command/exec") >= 0);
  assert.ok(methods.indexOf("command/exec") < methods.indexOf("turn/start"));
});
