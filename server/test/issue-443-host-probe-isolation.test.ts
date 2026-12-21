import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import express from "express";
import type { HostConfig, HostRow } from "../src/db.js";
import type { AgentSession } from "../src/agents/types.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue-443-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-443-test-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { responseAbortSignal } = await import("../src/httpAbort.js");
const {
  HOST_PROBE_LIMITS,
  hostProbeSchedulerSnapshotForTests,
  resetHostProbeSchedulerPeaksForTests,
  resetHostProbeSchedulerRuntimeForTests,
  runHostProbeTask,
} = await import("../src/hostProbeScheduler.js");
const { runWithHostProbeLane } = await import("../src/hostProbeContext.js");
const { setAgentStagedTransportTtlForTests } = await import(
  "../src/agents/stagedTransportExpiry.js"
);
const { clearHostTelemetry, sampleHostTelemetry } = await import("../src/telemetry.js");
const { clearProviderProbes, probeProvider } = await import("../src/provider-probe.js");
const { agentExec } = await import("../src/agents/operations.js");
const { snapshotCurrentCodexAccount } = await import("../src/accounts/codexAccounts.js");
const { createProviderAccountsRouter } = await import("../src/routes/providerAccounts.js");
const { agentsRouter } = await import("../src/routes/agents.js");
const agentsMod = await import("../src/agents.js");
const {
  Agent,
  runLocalCommand,
  runTaskkillTree,
  terminateChildTree,
} = await import("../../agent/codex-hub-agent.mjs");
const { runRemoteInputAsync } = await import("../src/usage/collectorRemote.js");
const { collectLocalUsageInWorker } = await import("../src/usage/localUsageCollector.js");
const { syncUsageForUser } = await import("../src/usage/sync.js");

function makeHost(
  id: string,
  kind: HostConfig["kind"] = "ssh",
  extra: Partial<HostConfig> = {},
): HostRow {
  return {
    id,
    userId: "issue-443-user",
    config: {
      id,
      name: id,
      kind,
      enabled: true,
      ...(kind === "ssh" ? { sshTarget: `fixture@${id}.invalid` } : {}),
      ...extra,
    },
    createdAt: 1,
    updatedAt: 1,
  } as HostRow;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function waitForPrompt<T>(promise: Promise<T>, message: string, timeoutMs = 2_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${message} timed out`)), timeoutMs);
      timer.unref?.();
    }),
  ]);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function registerAgentFixture(
  userId: string,
  instanceId: string,
  alias = "fixture",
): {
  session: AgentSession;
  token: string;
  agentId: string;
  hostId: string;
} {
  const agentId = `issue-443-${userId}`;
  const token = `issue-443-agent-token-${userId}`;
  dbMod.createUser({
    id: userId,
    username: userId,
    passwordHash: "unused-test-hash",
    role: "member",
  });
  dbMod.insertAgent(userId, agentId, "Issue 443 agent", agentsMod.agentTokenHash(token));
  const session = agentsMod.pollAgentFrames(token, instanceId)!.session;
  agentsMod.handleAgentFrame(session, {
    t: "hello",
    instanceId,
    hosts: [{ alias, label: "Fixture", state: "online", platform: "posix" }],
  });
  return {
    session,
    token,
    agentId,
    hostId: agentsMod.hostIdForAlias(agentId, alias),
  };
}

async function listen(app: express.Express): Promise<{ server: http.Server; base: string }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test port");
  return { server, base: `http://127.0.0.1:${address.port}` };
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

after(() => {
  try {
    dbMod.db.close();
  } catch {
    /* already closed after a failed setup */
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("#443 lanes cap concurrency, stay independent, and cancel queued work", async () => {
  resetHostProbeSchedulerPeaksForTests();
  let active = 0;
  let peak = 0;
  const release = deferred();
  const tasks = Array.from({ length: 5 }, () =>
    runHostProbeTask(
      "telemetry",
      async (signal) => {
        active += 1;
        peak = Math.max(peak, active);
        await Promise.race([
          release.promise,
          new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
        ]);
        active -= 1;
        return "done";
      },
      { timeoutMs: 1_000 },
    ),
  );

  await new Promise((resolve) => setTimeout(resolve, 10));
  const independentStarted = performance.now();
  assert.equal(
    await runHostProbeTask("provider-cli", () => "cli", { timeoutMs: 200 }),
    "cli",
  );
  assert.ok(performance.now() - independentStarted < 100);
  assert.equal(peak, HOST_PROBE_LIMITS.telemetry);
  assert.equal(hostProbeSchedulerSnapshotForTests().telemetry.peak, HOST_PROBE_LIMITS.telemetry);

  release.resolve();
  await Promise.all(tasks);

  const queuedController = new AbortController();
  const queued = runHostProbeTask(
    "telemetry",
    () => new Promise<void>(() => undefined),
    { timeoutMs: 10_000, signal: queuedController.signal },
  );
  queuedController.abort();
  await assert.rejects(queued, (error: Error) => error.name === "AbortError");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(hostProbeSchedulerSnapshotForTests().telemetry.queued, 0);
});

test("#443 an injected ten-second probe is bounded and records timeout without blocking other work", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const slow = runHostProbeTask(
    "telemetry",
    (signal) =>
      new Promise<void>((resolve) => {
        const tenSeconds = setTimeout(resolve, 10_000);
        signal.addEventListener(
          "abort",
          () => {
            cancelled = true;
            clearTimeout(tenSeconds);
            resolve();
          },
          { once: true },
        );
      }),
    { timeoutMs: 35, signal: controller.signal },
  );
  const started = performance.now();
  await assert.rejects(slow, (error: Error & { code?: string }) => error.code === "host_probe_timeout");
  assert.ok(performance.now() - started < 250);
  assert.equal(cancelled, true);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(hostProbeSchedulerSnapshotForTests().telemetry.active, 0);
});

test("#443 an actual HTTP telemetry disconnect aborts the sampler", async () => {
  const host = makeHost("http-telemetry-cancel", "ssh");
  clearHostTelemetry("issue-443-http", host.id);
  const started = deferred();
  const aborted = deferred();
  const app = express();
  app.get("/slow", async (_req, res) => {
    const signal = responseAbortSignal(res);
    try {
      await sampleHostTelemetry(
        "issue-443-http",
        host,
        Date.now(),
        (_config, _now, samplerSignal) =>
          new Promise((_resolve, reject) => {
            started.resolve();
            const tenSeconds = setTimeout(() => reject(new Error("unexpected completion")), 10_000);
            samplerSignal?.addEventListener(
              "abort",
              () => {
                clearTimeout(tenSeconds);
                aborted.resolve();
                reject(samplerSignal.reason);
              },
              { once: true },
            );
          }),
        { fresh: true, timeoutMs: 10_000, signal },
      );
      if (!res.destroyed) res.json({ ok: true });
    } catch {
      if (!res.destroyed) res.status(502).end();
    }
  });
  const { server, base } = await listen(app);
  try {
    const req = http.get(`${base}/slow`);
    req.on("error", () => undefined);
    await waitForPrompt(started.promise, "telemetry sampler start");
    const disconnectedAt = performance.now();
    req.destroy();
    await waitForPrompt(aborted.promise, "telemetry sampler abort");
    assert.ok(performance.now() - disconnectedAt < 500);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(hostProbeSchedulerSnapshotForTests().telemetry.active, 0);
  } finally {
    await closeServer(server);
  }
});

test("#443 responseAbortSignal notices a disconnect that happened before late attachment", async () => {
  const entered = deferred();
  const release = deferred();
  const captured = deferred();
  let lateSignal: AbortSignal | undefined;
  const app = express();
  app.get("/late", async (_req, res) => {
    entered.resolve();
    await release.promise;
    lateSignal = responseAbortSignal(res);
    captured.resolve();
    if (!lateSignal.aborted && !res.destroyed) res.end("ok");
  });
  const { server, base } = await listen(app);
  try {
    const request = http.get(`${base}/late`);
    request.on("error", () => undefined);
    await waitForPrompt(entered.promise, "late route entry");
    request.destroy();
    await new Promise((resolve) => setTimeout(resolve, 40));
    release.resolve();
    await waitForPrompt(captured.promise, "late abort attachment");
    assert.equal(lateSignal?.aborted, true);
  } finally {
    await closeServer(server);
  }
});

test("#443 shared telemetry protects a live observer and cancels the underlying sampler on the last", async () => {
  const host = makeHost("shared-telemetry", "ssh");
  const user = "issue-443-shared-telemetry";
  clearHostTelemetry(user, host.id);
  const started = deferred();
  const release = deferred();
  const aborted = deferred();
  let samplerSignal: AbortSignal | undefined;
  let starts = 0;
  const sampler = (
    _config: HostConfig,
    now: number,
    signal?: AbortSignal,
  ): Promise<{
    status: "fresh";
    sampledAt: number;
    expiresAt: number;
    cpuPercent: number;
    load1: number;
    cpuCount: number;
    memory: { usedBytes: number; totalBytes: number; percent: number };
    disk: { mount: string; usedBytes: number; totalBytes: number; percent: number };
    gpu: null;
    error: null;
  }> =>
    new Promise((resolve, reject) => {
      starts += 1;
      samplerSignal = signal;
      started.resolve();
      signal?.addEventListener(
        "abort",
        () => {
          aborted.resolve();
          reject(signal.reason);
        },
        { once: true },
      );
      void release.promise.then(() =>
        resolve({
          status: "fresh",
          sampledAt: now,
          expiresAt: now + 15_000,
          cpuPercent: 10,
          load1: 0.1,
          cpuCount: 4,
          memory: { usedBytes: 1, totalBytes: 4, percent: 25 },
          disk: { mount: "/", usedBytes: 1, totalBytes: 4, percent: 25 },
          gpu: null,
          error: null,
        }),
      );
    });

  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = sampleHostTelemetry(user, host, 1_800_000_000_000, sampler, {
    fresh: true,
    timeoutMs: 10_000,
    signal: firstController.signal,
  });
  const second = sampleHostTelemetry(user, host, 1_800_000_000_000, sampler, {
    fresh: true,
    timeoutMs: 10_000,
    signal: secondController.signal,
  });
  await waitForPrompt(started.promise, "shared telemetry sampler start");
  assert.equal(starts, 1);

  firstController.abort();
  await assert.rejects(first, (error: Error) => error.name === "AbortError");
  assert.equal(samplerSignal?.aborted, false);
  release.resolve();
  const result = await second;
  assert.equal(result.cpuPercent, 10);

  const lastHost = makeHost("last-telemetry", "ssh");
  const lastStarted = deferred();
  const lastAborted = deferred();
  let lastSignal: AbortSignal | undefined;
  const lastController = new AbortController();
  const last = sampleHostTelemetry(
    user,
    lastHost,
    1_800_000_000_000,
    (_config, _now, signal) =>
      new Promise((_resolve, reject) => {
        lastSignal = signal;
        lastStarted.resolve();
        signal?.addEventListener(
          "abort",
          () => {
            lastAborted.resolve();
            reject(signal.reason);
          },
          { once: true },
        );
      }),
    { fresh: true, timeoutMs: 10_000, signal: lastController.signal },
  );
  await waitForPrompt(lastStarted.promise, "last telemetry sampler start");
  lastController.abort();
  await assert.rejects(last, (error: Error) => error.name === "AbortError");
  await waitForPrompt(lastAborted.promise, "last telemetry abort");
  assert.equal(lastSignal?.aborted, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(hostProbeSchedulerSnapshotForTests().telemetry.active, 0);
  clearHostTelemetry(user, host.id);
  clearHostTelemetry(user, lastHost.id);
});

test("#443 Agent telemetry receives cancellation and aborted exec work releases both probe slots", async () => {
  const agentHost = makeHost("agent-telemetry-cancel", "agent", {
    agentAlias: "local",
    agentId: "agent-443",
    platform: "posix",
  });
  const controller = new AbortController();
  const execStarted = deferred();
  const execAborted = deferred();
  let forwardedSignal: AbortSignal | undefined;
  let forwardedTimeoutMs: number | undefined;
  const pendingTelemetry = sampleHostTelemetry(
    "issue-443-agent",
    agentHost,
    1_800_000_000_000,
    undefined,
    {
      fresh: true,
      timeoutMs: 8_000,
      signal: controller.signal,
      agentExec: async (_config, _command, _cwd, timeoutMs, signal) => {
        forwardedSignal = signal;
        forwardedTimeoutMs = timeoutMs;
        execStarted.resolve();
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              execAborted.resolve();
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
    },
  );
  await waitForPrompt(execStarted.promise, "Agent telemetry exec start");
  assert.equal(forwardedTimeoutMs, 5_000);
  controller.abort();
  await assert.rejects(pendingTelemetry, (error: Error) => error.name === "AbortError");
  await waitForPrompt(execAborted.promise, "Agent telemetry exec abort");
  assert.equal(forwardedSignal?.aborted, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(hostProbeSchedulerSnapshotForTests().telemetry.active, 0);

  const makeSession = (): {
    session: AgentSession;
    frames: Array<Record<string, unknown>>;
  } => {
    const frames: Array<Record<string, unknown>> = [];
    const session = {
      socket: null,
      outbox: frames,
      execPending: new Map(),
    } as unknown as AgentSession;
    return { session, frames };
  };
  const first = makeSession();
  const second = makeSession();
  const firstController = new AbortController();
  const secondController = new AbortController();
  const firstExec = runHostProbeTask(
    "provider-cli",
    (signal) => agentExec(first.session, "host-exec-a", "sleep 10", "", 10_000, signal),
    { timeoutMs: 10_000, signal: firstController.signal },
  );
  const secondExec = runHostProbeTask(
    "provider-cli",
    (signal) => agentExec(second.session, "host-exec-b", "sleep 10", "", 10_000, signal),
    { timeoutMs: 10_000, signal: secondController.signal },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  firstController.abort();
  secondController.abort();
  await assert.rejects(firstExec, (error: Error) => error.name === "AbortError");
  await assert.rejects(secondExec, (error: Error) => error.name === "AbortError");
  assert.equal(first.session.execPending.size, 1);
  assert.equal(second.session.execPending.size, 1);
  const firstCancel = first.frames.find((frame) => frame.t === "execCancel");
  const secondCancel = second.frames.find((frame) => frame.t === "execCancel");
  assert.ok(firstCancel);
  assert.ok(secondCancel);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].active, 2);
  const acknowledge = (
    session: AgentSession,
    frame: Record<string, unknown>,
    terminated = true,
    reason: string | null = null,
  ): void => {
    const id = Number(frame.id);
    const pending = session.execPending.get(id);
    assert.ok(pending);
    session.execPending.delete(id);
    assert.ok(pending.cancelAck);
    pending.cancelAck(terminated, reason);
  };
  acknowledge(first.session, firstCancel);
  acknowledge(second.session, secondCancel);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(first.session.execPending.size, 0);
  assert.equal(second.session.execPending.size, 0);
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].active, 0);
  assert.equal(
    await runHostProbeTask("provider-cli", () => "released", { timeoutMs: 200 }),
    "released",
  );

  const timed = makeSession();
  let timedSettled = false;
  const timedExec = agentExec(timed.session, "host-timeout", "sleep 10", "", 25).finally(() => {
    timedSettled = true;
  });
  const deadline = Date.now() + 1_000;
  let timeoutCancel: Record<string, unknown> | undefined;
  while (Date.now() < deadline) {
    timeoutCancel = timed.frames.find((frame) => frame.t === "execCancel");
    if (timeoutCancel) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(timeoutCancel, "Agent exec timeout must send execCancel");
  assert.equal(timedSettled, false, "timeout waits for remote termination acknowledgement");
  acknowledge(timed.session, timeoutCancel);
  await assert.rejects(timedExec, /agent exec timed out/);
});

test("#443 capacity-hold errors survive the real platform-probe telemetry path and reserve its lane", async () => {
  const userId = "issue443-telemetry-capacity-path";
  const fixture = registerAgentFixture(userId, "telemetry-capacity-instance", "local");
  const host = {
    id: fixture.hostId,
    userId,
    config: {
      id: fixture.hostId,
      name: "Agent telemetry capacity fixture",
      kind: "agent",
      agentId: fixture.agentId,
      agentAlias: "local",
      enabled: true,
    },
    createdAt: 1,
    updatedAt: 1,
  } as HostRow;
  clearHostTelemetry(userId, host.id);
  const pending = sampleHostTelemetry(
    userId,
    host,
    1_800_000_000_000,
    undefined,
    { fresh: true, timeoutMs: 8_000 },
  );
  let execFrame: Record<string, unknown> | undefined;
  let cancelFrame: Record<string, unknown> | undefined;
  const deadline = Date.now() + 6_500;
  while ((!execFrame || !cancelFrame) && Date.now() < deadline) {
    const frames = agentsMod.pollAgentFrames(
      fixture.token,
      "telemetry-capacity-instance",
    )?.frames ?? [];
    execFrame ??= frames.find((frame) => frame.t === "exec");
    cancelFrame ??= frames.find((frame) => frame.t === "execCancel");
    if (!cancelFrame) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(execFrame);
  assert.ok(cancelFrame, "the 5-second Agent command timeout must emit execCancel");
  agentsMod.handleAgentFrame(fixture.session, {
    t: "execCancelAck",
    hostId: fixture.hostId,
    id: cancelFrame.id,
    terminated: false,
    reason: "platform probe process tree still alive",
    processHandle: 6161,
  });
  await assert.rejects(
    pending,
    (error: Error & { capacityHoldId?: string; code?: string }) =>
      error.code === "agent_exec_termination_unconfirmed" &&
      typeof error.capacityHoldId === "string",
  );
  assert.deepEqual(
    agentsMod.agentCapacityQuarantineFor(fixture.agentId)?.handles,
    ["6161"],
  );
  assert.equal(
    hostProbeSchedulerSnapshotForTests().telemetry.reserved,
    1,
    "the telemetry slot is reserved before the capacity error is surfaced",
  );
  agentsMod.recoverAgentCapacity(fixture.agentId, {
    actor: "operator:telemetry-test",
    reason: "verified platform probe tree terminated",
    evidence: "pid 6161 absent",
  });
  assert.equal(hostProbeSchedulerSnapshotForTests().telemetry.reserved, 0);
  clearHostTelemetry(userId, host.id);
  agentsMod.clearAgentQuarantineForTests(fixture.agentId);
});

test("#443 Agent cancellation kills a non-cooperative child and descendant before resolving", async () => {
  const script = path.join(tempRoot, "non-cooperative-tree.cjs");
  const pidFile = path.join(tempRoot, "descendant.pid");
  fs.writeFileSync(
    script,
    [
      'const fs = require("node:fs");',
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      "fs.writeFileSync(process.argv[2], String(child.pid));",
      'process.on("SIGTERM", () => {});',
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  const quote = (value: string): string =>
    process.platform === "win32"
      ? `'${value.replaceAll("'", "''")}'`
      : `'${value.replaceAll("'", "'\\''")}'`;
  const command =
    process.platform === "win32"
      ? `& ${quote(process.execPath)} ${quote(script)} ${quote(pidFile)}`
      : `${quote(process.execPath)} ${quote(script)} ${quote(pidFile)}`;
  const controller = new AbortController();
  const running = runLocalCommand(command, tempRoot, controller.signal);
  let descendantPid: number | null = null;
  try {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      if (fs.existsSync(pidFile)) {
        const parsed = Number(fs.readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(parsed) && parsed > 0) {
          descendantPid = parsed;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(descendantPid, "test descendant did not start");
    assert.equal(processAlive(descendantPid), true);
    controller.abort();
    const result = (await waitForPrompt(running, "process-tree cancellation", 8_000)) as {
      exitCode: number;
      stderr: string;
    };
    assert.equal(result.exitCode, -1);
    assert.match(result.stderr, /command cancelled/);
    const deadline = Date.now() + 2_000;
    while (processAlive(descendantPid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(processAlive(descendantPid), false, "descendant must be gone before resolution");
  } finally {
    if (descendantPid && processAlive(descendantPid)) {
      try {
        process.kill(descendantPid, "SIGKILL");
      } catch {
        /* best-effort test cleanup */
      }
    }
  }
});

test("#443 staged pre-hello transports cannot evict a healthy owner or consume its outbox", async () => {
  const userId = "issue443-staged-transport";
  const fixture = registerAgentFixture(userId, "healthy-instance");
  let closed = false;
  let terminated = false;
  const stagedSocket = {
    readyState: 1,
    send: () => undefined,
    close: () => {
      closed = true;
    },
    terminate: () => {
      terminated = true;
    },
  };
  const stagedWs = agentsMod.registerAgentSocket(
    stagedSocket as never,
    fixture.token,
  );
  assert.ok(stagedWs);
  assert.equal(agentsMod.agentSessionFor(userId, fixture.hostId), fixture.session);
  agentsMod.handleAgentFrame(stagedWs, {
    t: "hello",
    instanceId: "intruder-instance",
    hosts: [{ alias: "fixture", label: "Intruder", state: "online", platform: "posix" }],
  });
  assert.equal(closed || terminated, true, "rejected staged transport must close");
  assert.equal(
    agentsMod.agentSessionFor(userId, fixture.hostId),
    fixture.session,
    "an unbound WebSocket hello must not evict the healthy owner",
  );
  assert.equal(
    agentsMod.pollAgentFrames(fixture.token),
    null,
    "token alone cannot poll an owner outbox",
  );

  const stagedHttp = agentsMod.pollAgentFrames(fixture.token, "intruder-http")!;
  assert.deepEqual(stagedHttp.frames, []);
  assert.notEqual(stagedHttp.session, fixture.session);
  assert.equal(agentsMod.agentSessionFor(userId, fixture.hostId), fixture.session);
  const controller = new AbortController();
  const exec = agentExec(
    fixture.session,
    fixture.hostId,
    "echo isolated",
    "",
    10_000,
    controller.signal,
  );
  const intruderFrames =
    agentsMod.pollAgentFrames(fixture.token, "intruder-http")!.frames;
  assert.equal(intruderFrames.some((frame) => frame.t === "exec"), false);
  const ownerFrames =
    agentsMod.pollAgentFrames(fixture.token, "healthy-instance")!.frames;
  const execFrame = ownerFrames.find((frame) => frame.t === "exec");
  assert.ok(execFrame);
  controller.abort();
  const cancelFrame = agentsMod
    .pollAgentFrames(fixture.token, "healthy-instance")!
    .frames.find((frame) => frame.t === "execCancel");
  assert.ok(cancelFrame);
  agentsMod.handleAgentFrame(fixture.session, {
    t: "execCancelAck",
    hostId: fixture.hostId,
    id: cancelFrame.id,
    terminated: true,
    reason: "terminated",
  });
  await assert.rejects(exec, (error: Error) => error.name === "AbortError");
  agentsMod.dropAgentSocket(fixture.agentId, stagedHttp.session);
  agentsMod.dropAgentSocket(fixture.agentId, fixture.session);
  agentsMod.clearAgentQuarantineForTests(fixture.agentId);
});

test("#443 Agent HTTP polling and event flush bind every request to its instanceId", async () => {
  const agent = new Agent({
    hubUrl: "http://127.0.0.1:1",
    token: "fixture-token",
    hosts: [],
  });
  const seen: Array<Record<string, string>> = [];
  agent.fetchWithTimeout = async (_url: string, options: { headers: Record<string, string> }) => {
    seen.push({ ...options.headers });
    return new Response(JSON.stringify({ frames: [], needHello: false }), { status: 200 });
  };
  agent.lastPollOk = Date.now();
  agent.events.push({ t: "hello", instanceId: agent.instanceId, hosts: [] });
  await agent.poll();
  await agent.flush();
  assert.equal(seen.length, 2);
  assert.equal(seen[0]?.["x-sovrel-agent-instance"], agent.instanceId);
  assert.equal(seen[1]?.["x-sovrel-agent-instance"], agent.instanceId);
});

test("#443 staged transports are TTL- and count-bounded per Agent without affecting another Agent", async () => {
  const userId = "issue443-staged-bounds";
  const fixture = registerAgentFixture(userId, "bounds-owner");
  const other = registerAgentFixture("issue443-staged-bounds-other", "other-owner");
  const sockets: Array<{ closed: boolean; terminated: boolean }> = [];
  const staged: AgentSession[] = [];
  for (let index = 0; index < 10; index += 1) {
    const state = { closed: false, terminated: false };
    sockets.push(state);
    const session = agentsMod.registerAgentSocket(
      {
        readyState: 1,
        send: () => undefined,
        close: () => {
          state.closed = true;
        },
        terminate: () => {
          state.terminated = true;
        },
      } as never,
      fixture.token,
    )!;
    staged.push(session);
  }
  assert.equal(
    agentsMod.stagedAgentTransportCountForTests(fixture.agentId),
    8,
    "staged transports must be capped per Agent",
  );
  assert.equal(
    sockets.slice(0, 2).every((state) => state.closed || state.terminated),
    true,
    "the oldest staged transports must be closed as replacements arrive",
  );
  assert.equal(
    agentsMod.stagedAgentTransportCountForTests(other.agentId),
    0,
    "one Agent's staged transports do not consume another Agent's budget",
  );
  assert.equal(agentsMod.agentSessionFor(userId, fixture.hostId), fixture.session);

  const oldStaged = agentsMod.pollAgentFrames(fixture.token, "ttl-stage")!.session;
  oldStaged.lastFrameAt = Date.now() - 31_000;
  agentsMod.pruneStagedAgentTransportsForTests(fixture.agentId);
  assert.equal(agentsMod.isAgentTransportCurrent(oldStaged), false);
  const replacement = agentsMod.pollAgentFrames(fixture.token, "ttl-stage")!.session;
  assert.notEqual(replacement, oldStaged);
  for (const session of staged) agentsMod.dropAgentSocket(fixture.agentId, session);
  agentsMod.dropAgentSocket(fixture.agentId, replacement);
  agentsMod.dropAgentSocket(fixture.agentId, fixture.session);
  agentsMod.dropAgentSocket(other.agentId, other.session);
  agentsMod.clearAgentQuarantineForTests(fixture.agentId);
  agentsMod.clearAgentQuarantineForTests(other.agentId);
});

test("#443 idle staged transports expire without another Agent request", async () => {
  const userId = "issue443-staged-auto-expiry";
  const fixture = registerAgentFixture(userId, "auto-expiry-owner");
  const socketState = { closed: false, terminated: false };
  let staged: AgentSession | undefined;
  setAgentStagedTransportTtlForTests(40);
  try {
    staged = agentsMod.registerAgentSocket(
      {
        readyState: 1,
        send: () => undefined,
        close: () => {
          socketState.closed = true;
        },
        terminate: () => {
          socketState.terminated = true;
        },
      } as never,
      fixture.token,
    )!;
    const deadline = Date.now() + 2_000;
    while (agentsMod.isAgentTransportCurrent(staged) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(agentsMod.isAgentTransportCurrent(staged), false);
    assert.equal(agentsMod.stagedAgentTransportCountForTests(fixture.agentId), 0);
    assert.equal(socketState.closed || socketState.terminated, true);
    assert.equal(agentsMod.agentSessionFor(userId, fixture.hostId), fixture.session);
  } finally {
    if (staged) agentsMod.dropAgentSocket(fixture.agentId, staged);
    agentsMod.dropAgentSocket(fixture.agentId, fixture.session);
    setAgentStagedTransportTtlForTests();
    agentsMod.clearAgentQuarantineForTests(fixture.agentId);
  }
});

test("#443 failed termination retains process handles and capacity across fresh-instance recovery until audited recovery", async () => {
  const userId = "issue443-quarantine-failed";
  const fixture = registerAgentFixture(userId, "fixture-instance-a");
  const controller = new AbortController();
  const exec = agentExec(
    fixture.session,
    fixture.hostId,
    "sleep 10",
    "",
    10_000,
    controller.signal,
    1_000,
  );
  const sent = agentsMod.pollAgentFrames(fixture.token, "fixture-instance-a")?.frames ?? [];
  const execFrame = sent.find((frame) => frame.t === "exec");
  assert.ok(execFrame);
  controller.abort();
  const cancelFrames =
    agentsMod.pollAgentFrames(fixture.token, "fixture-instance-a")?.frames ?? [];
  const cancelFrame = cancelFrames.find((frame) => frame.t === "execCancel");
  assert.ok(cancelFrame);
  agentsMod.handleAgentFrame(fixture.session, {
    t: "execCancelAck",
    hostId: fixture.hostId,
    id: cancelFrame.id,
    terminated: false,
    reason: "tree kill failed",
    processHandle: 4242,
  });
  await assert.rejects(
    exec,
    (error: Error & { code?: string }) =>
      error.code === "agent_exec_termination_unconfirmed" &&
      /tree kill failed/.test(error.message),
  );
  assert.match(agentsMod.agentQuarantineFor(fixture.agentId) ?? "", /tree kill failed/);
  assert.equal(agentsMod.agentSessionFor(userId, fixture.hostId), null);
  assert.deepEqual(agentsMod.agentCapacityQuarantineFor(fixture.agentId)?.handles, ["4242"]);
  assert.equal(
    agentsMod.pollAgentFrames(fixture.token, "fixture-instance-a"),
    null,
    "the retired instance is rejected before it can stage another transport",
  );

  const restarted = agentsMod.pollAgentFrames(
    fixture.token,
    "fixture-instance-b",
  )!.session;
  agentsMod.handleAgentFrame(restarted, {
    t: "hello",
    instanceId: "fixture-instance-b",
    hosts: [{ alias: "fixture", label: "Fixture", state: "online", platform: "posix" }],
  });
  assert.equal(agentsMod.agentSessionFor(userId, fixture.hostId), restarted);
  assert.equal(
    agentsMod.agentHostState(userId, fixture.hostId).state,
    "online",
    "a fresh Agent instance restores ownership",
  );
  assert.match(
    agentsMod.agentQuarantineFor(fixture.agentId) ?? "",
    /tree kill failed/,
    "fresh ownership must not clear capacity quarantine",
  );
  await assert.rejects(
    agentExec(restarted, fixture.hostId, "echo blocked", "", 1_000),
    (error: Error & { code?: string }) =>
      error.code === "agent_capacity_quarantined",
  );
  assert.equal(
    agentsMod.pollAgentFrames(fixture.token, "fixture-instance-a"),
    null,
    "fresh recovery must not reclaim the retired instance ID",
  );
  const recoveryStage = agentsMod.pollAgentFrames(
    fixture.token,
    "recovery-staged-instance",
  )!.session;
  assert.equal(
    recoveryStage.capacityQuarantineId,
    agentsMod.agentCapacityQuarantineFor(fixture.agentId)?.id,
  );
  assert.throws(
    () =>
      agentsMod.recoverAgentCapacity(fixture.agentId, {
        actor: "",
        reason: "missing operator identity",
        evidence: "none",
      }),
    /requires actor, reason, and ownership\/proof evidence/,
  );
  const recovery = agentsMod.recoverAgentCapacity(fixture.agentId, {
    actor: "operator:test",
    reason: "verified failed process tree is gone",
    evidence: "pid 4242 absent; host task list checked",
  });
  assert.deepEqual(recovery.handles, ["4242"]);
  assert.ok(recovery.releasedHolds.length >= 1);
  const audit = agentsMod.listAgentCapacityRecoveryAuditForTests();
  assert.equal(audit.at(-1)?.actor, "operator:test");
  assert.match(audit.at(-1)?.evidence ?? "", /pid 4242 absent/);
  assert.equal(agentsMod.agentCapacityQuarantineFor(fixture.agentId), null);
  assert.equal(
    recoveryStage.capacityQuarantineId,
    null,
    "operator recovery clears stale staged-session quarantine IDs",
  );
  assert.equal(
    agentsMod.pollAgentFrames(fixture.token, "fixture-instance-a"),
    null,
    "operator recovery restores capacity but never clears retired ownership",
  );
  agentsMod.dropAgentSocket(fixture.agentId, restarted);
  agentsMod.dropAgentSocket(fixture.agentId, recoveryStage);
  agentsMod.clearAgentQuarantineForTests(fixture.agentId);
});

test("#443 capacity recovery is owner-authenticated, explicitly confirmed, and durably audited", async () => {
  const ownerId = "issue443-recovery-owner";
  const fixture = registerAgentFixture(ownerId, "recovery-instance");
  agentsMod.quarantineAgentSession(fixture.session, "forced recovery test", 9911);
  agentsMod.registerAgentCapacityHold(
    fixture.agentId,
    "recovery-test-hold",
    "forced recovery test",
    9911,
  );
  dbMod.createUser({
    id: "issue443-recovery-other",
    username: "issue443-recovery-other",
    passwordHash: "unused-test-hash",
    role: "member",
  });
  const ownerToken = authMod.createSessionToken(ownerId);
  const otherToken = authMod.createSessionToken("issue443-recovery-other");
  const app = express();
  app.use((req, _res, next) => {
    const cookies: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const [rawKey, ...rest] = part.trim().split("=");
      if (rawKey) cookies[rawKey] = rest.join("=");
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use(express.json());
  app.use("/api/agents", agentsRouter);
  const { server, base } = await listen(app);
  const recoveryUrl = `${base}/api/agents/${fixture.agentId}/capacity-recovery`;
  try {
    const agentOnly = await fetch(recoveryUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fixture.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ confirm: true, reason: "worker", evidence: "agent token" }),
    });
    assert.equal(agentOnly.status, 401, "Agent token must not authorize owner recovery");

    const otherOwner = await fetch(recoveryUrl, {
      method: "POST",
      headers: { Cookie: `ch_session=${otherToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true, reason: "worker", evidence: "other user" }),
    });
    assert.equal(otherOwner.status, 404);

    const unconfirmed = await fetch(recoveryUrl, {
      method: "POST",
      headers: { Cookie: `ch_session=${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "operator", evidence: "pid checked" }),
    });
    assert.equal(unconfirmed.status, 400);
    assert.equal((await unconfirmed.json()).code, "confirmation_required");
    assert.match(agentsMod.agentQuarantineFor(fixture.agentId) ?? "", /forced recovery test/);
    const blockedDelete = await fetch(`${base}/api/agents/${fixture.agentId}`, {
      method: "DELETE",
      headers: { Cookie: `ch_session=${ownerToken}` },
    });
    assert.equal(blockedDelete.status, 409);
    const blockedBody = (await blockedDelete.json()) as {
      code?: string;
      recoveryRequired?: boolean;
    };
    assert.equal(blockedBody.code, "capacity_quarantine_active");
    assert.equal(blockedBody.recoveryRequired, true);

    const accepted = await fetch(recoveryUrl, {
      method: "POST",
      headers: { Cookie: `ch_session=${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        confirm: true,
        reason: "verified tree termination",
        evidence: "owner checked pid 9911 and descendants are absent",
      }),
    });
    assert.equal(accepted.status, 200);
    const acceptedBody = (await accepted.json()) as {
      ok: boolean;
      recovery: { handles: string[]; releasedHolds: string[] };
    };
    assert.equal(acceptedBody.ok, true);
    assert.deepEqual(acceptedBody.recovery.handles, ["9911"]);
    assert.ok(acceptedBody.recovery.releasedHolds.length >= 1);

    const second = await fetch(recoveryUrl, {
      method: "POST",
      headers: { Cookie: `ch_session=${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true, reason: "duplicate", evidence: "duplicate" }),
    });
    assert.equal(second.status, 409);
    const audit = agentsMod.listAgentCapacityRecoveryAudit(fixture.agentId);
    assert.equal(audit.length, 1, "recovery audit is append-only and not duplicated");
    assert.equal(audit[0]?.actor, `${ownerId}:${ownerId}`);
    assert.deepEqual(audit[0]?.handles, ["9911"]);
  } finally {
    await closeServer(server);
    agentsMod.clearAgentQuarantineForTests(fixture.agentId);
  }
});

test("#443 DELETE aborts with 409 when socket teardown creates a capacity quarantine", async () => {
  const ownerId = "issue443-delete-race-owner";
  const instanceId = "delete-race-instance";
  const fixture = registerAgentFixture(ownerId, instanceId);
  const ownerToken = authMod.createSessionToken(ownerId);
  const controller = new AbortController();
  const laneTask = runHostProbeTask(
    "provider-cli",
    () =>
      agentExec(
        fixture.session,
        fixture.hostId,
        "sleep 10",
        "",
        10_000,
        controller.signal,
        10_000,
      ),
    { timeoutMs: 20_000 },
  );
  const laneRejection = assert.rejects(
    laneTask,
    (error: Error & { capacityHoldId?: string }) =>
      typeof error.capacityHoldId === "string",
  );
  let execFrame: Record<string, unknown> | undefined;
  const deadline = Date.now() + 1_000;
  while (!execFrame && Date.now() < deadline) {
    const frames =
      agentsMod.pollAgentFrames(fixture.token, instanceId)?.frames ?? [];
    execFrame = frames.find((frame) => frame.t === "exec");
    if (!execFrame) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(execFrame);
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 20));

  const app = express();
  app.use((req, _res, next) => {
    const cookies: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const [rawKey, ...rest] = part.trim().split("=");
      if (rawKey) cookies[rawKey] = rest.join("=");
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use(express.json());
  app.use("/api/agents", agentsRouter);
  const { server, base } = await listen(app);
  try {
    const blocked = await fetch(`${base}/api/agents/${fixture.agentId}`, {
      method: "DELETE",
      headers: { Cookie: `ch_session=${ownerToken}` },
    });
    await laneRejection;
    assert.equal(blocked.status, 409);
    const body = (await blocked.json()) as {
      code?: string;
      recoveryRequired?: boolean;
      handles?: string[];
    };
    assert.equal(body.code, "capacity_quarantine_active");
    assert.equal(body.recoveryRequired, true);
    assert.ok(body.handles?.includes("unknown"));
    assert.equal(
      dbMod.listAgents(ownerId).some((agent) => agent.id === fixture.agentId),
      true,
      "teardown quarantine must prevent destructive Agent revoke",
    );
    assert.equal(
      dbMod.listHosts(ownerId).some((host) => host.config.agentId === fixture.agentId),
      true,
      "teardown quarantine must retain Agent hosts for recovery",
    );
    assert.ok(agentsMod.agentCapacityQuarantineFor(fixture.agentId));
    const durable = dbMod.db
      .prepare(
        `SELECT reserved, lane FROM agent_capacity_holds
         WHERE agent_id = ? AND released_at IS NULL`,
      )
      .get(fixture.agentId) as { reserved: number; lane: string } | undefined;
    assert.equal(durable?.reserved, 1);
    assert.equal(durable?.lane, "provider-cli");
    assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved, 1);
  } finally {
    await closeServer(server);
    agentsMod.recoverAgentCapacity(fixture.agentId, {
      actor: "operator:delete-race",
      reason: "verified socket teardown process tree termination",
      evidence: "test confirmed no child process remains",
    });
    agentsMod.clearAgentQuarantineForTests(fixture.agentId);
  }
});

test("#443 lost cancel acknowledgement holds the lane until quarantine drops the old session", async () => {
  const userId = "issue443-lost-ack";
  const fixture = registerAgentFixture(userId, "lost-ack-instance");
  const controller = new AbortController();
  const laneTask = runHostProbeTask(
    "provider-cli",
    (signal) =>
      agentExec(
        fixture.session,
        fixture.hostId,
        "sleep 10",
        "",
        10_000,
        signal,
        45,
      ),
    { timeoutMs: 10_000, signal: controller.signal },
  );
  let execFrame: Record<string, unknown> | undefined;
  const execDeadline = Date.now() + 1_000;
  while (!execFrame && Date.now() < execDeadline) {
    const frames =
      agentsMod.pollAgentFrames(fixture.token, "lost-ack-instance")?.frames ?? [];
    execFrame = frames.find((frame) => frame.t === "exec");
    if (!execFrame) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(execFrame);
  controller.abort();
  await assert.rejects(laneTask, (error: Error) => error.name === "AbortError");
  const cancelFrames =
    agentsMod.pollAgentFrames(fixture.token, "lost-ack-instance")?.frames ?? [];
  assert.ok(cancelFrames.some((frame) => frame.t === "execCancel"));
  assert.equal(
    hostProbeSchedulerSnapshotForTests()["provider-cli"].active,
    1,
    "the lane remains fenced while cancellation acknowledgement is outstanding",
  );
  const deadline = Date.now() + 1_500;
  while (
    !(agentsMod.agentCapacityQuarantineFor(fixture.agentId)?.reason.includes("timed out")) &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.match(
    agentsMod.agentQuarantineFor(fixture.agentId) ?? "",
    /acknowledgement timed out/,
  );
  assert.ok(
    agentsMod.agentCapacityQuarantineFor(fixture.agentId)?.handles.includes("unknown"),
    "a lost acknowledgement must still retain an explicit unknown process handle",
  );
  assert.equal(agentsMod.agentSessionFor(userId, fixture.hostId), null);
  assert.equal(
    hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved,
    1,
    "the failed Agent keeps its lane ownership reserved after quarantine",
  );
  assert.equal(
    await runHostProbeTask("provider-cli", () => "independent", { timeoutMs: 200 }),
    "independent",
    "another Agent can still use the remaining independent lane slot",
  );
  const fresh = agentsMod.pollAgentFrames(
    fixture.token,
    "lost-ack-fresh-instance",
  )!.session;
  agentsMod.handleAgentFrame(fresh, {
    t: "hello",
    instanceId: "lost-ack-fresh-instance",
    hosts: [{ alias: "fixture", label: "Fixture", state: "online", platform: "posix" }],
  });
  assert.equal(agentsMod.agentSessionFor(userId, fixture.hostId), fresh);
  await assert.rejects(
    agentExec(fresh, fixture.hostId, "echo blocked", "", 1_000),
    (error: Error & { code?: string }) =>
      error.code === "agent_capacity_quarantined",
  );
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved, 1);
  agentsMod.recoverAgentCapacity(fixture.agentId, {
    actor: "operator:test",
    reason: "verified quarantined process tree terminated",
    evidence: "host process table shows no matching child or descendant",
  });
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved, 0);
  assert.equal(agentsMod.agentCapacityQuarantineFor(fixture.agentId), null);
  agentsMod.dropAgentSocket(fixture.agentId, fresh);
  agentsMod.clearAgentQuarantineForTests(fixture.agentId);
});

test("#443 durable ownership and reserved lane capacity survive a simulated Gateway restart", async () => {
  const userId = "issue443-restart";
  const fixture = registerAgentFixture(userId, "restart-instance-a");
  const controller = new AbortController();
  const laneTask = runHostProbeTask(
    "provider-cli",
    (signal) =>
      agentExec(
        fixture.session,
        fixture.hostId,
        "sleep 10",
        "",
        10_000,
        signal,
        45,
      ),
    { timeoutMs: 10_000, signal: controller.signal },
  );
  let execFrame: Record<string, unknown> | undefined;
  const execDeadline = Date.now() + 1_000;
  while (!execFrame && Date.now() < execDeadline) {
    const frames =
      agentsMod.pollAgentFrames(fixture.token, "restart-instance-a")?.frames ?? [];
    execFrame = frames.find((frame) => frame.t === "exec");
    if (!execFrame) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(execFrame);
  controller.abort();
  await assert.rejects(laneTask, (error: Error) => error.name === "AbortError");
  const cancelFrames =
    agentsMod.pollAgentFrames(fixture.token, "restart-instance-a")?.frames ?? [];
  assert.ok(cancelFrames.some((frame) => frame.t === "execCancel"));
  const quarantineDeadline = Date.now() + 1_500;
  while (
    !agentsMod.agentCapacityQuarantineFor(fixture.agentId) &&
    Date.now() < quarantineDeadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(agentsMod.agentCapacityQuarantineFor(fixture.agentId));
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved, 1);

  resetHostProbeSchedulerRuntimeForTests();
  agentsMod.resetAgentRegistryRuntimeForTests();
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].active, 0);
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved, 0);

  const ordinaryProbeStarted = deferred();
  const releaseOrdinaryProbe = deferred();
  let ordinaryStarts = 0;
  const firstOrdinaryProbe = runHostProbeTask(
    "provider-cli",
    async () => {
      ordinaryStarts += 1;
      ordinaryProbeStarted.resolve();
      await releaseOrdinaryProbe.promise;
      return "ordinary-1";
    },
    { timeoutMs: 2_000 },
  );
  await waitForPrompt(ordinaryProbeStarted.promise, "first ordinary probe start");
  const secondOrdinaryProbe = runHostProbeTask(
    "provider-cli",
    () => {
      ordinaryStarts += 1;
      return "ordinary-2";
    },
    { timeoutMs: 2_000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ordinaryStarts, 1, "only one free slot remains beside the persisted reservation");
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].active, 1);
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved, 1);
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].queued, 1);
  releaseOrdinaryProbe.resolve();
  assert.deepEqual(
    await Promise.all([firstOrdinaryProbe, secondOrdinaryProbe]),
    ["ordinary-1", "ordinary-2"],
  );
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].active, 0);
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved, 1);

  assert.equal(
    agentsMod.pollAgentFrames(fixture.token, "restart-instance-a"),
    null,
    "persisted retired instance remains rejected after restart",
  );
  assert.equal(
    hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved,
    1,
    "reserved capacity is reconstructed before a new Agent instance is accepted",
  );
  assert.deepEqual(
    agentsMod.agentCapacityQuarantineFor(fixture.agentId)?.handles,
    ["unknown"],
    "an unknown process handle remains quarantined after restart",
  );
  const fresh = agentsMod.pollAgentFrames(
    fixture.token,
    "restart-instance-b",
  )!.session;
  agentsMod.handleAgentFrame(fresh, {
    t: "hello",
    instanceId: "restart-instance-b",
    hosts: [{ alias: "fixture", label: "Fixture", state: "online", platform: "posix" }],
  });
  assert.equal(agentsMod.agentSessionFor(userId, fixture.hostId), fresh);
  assert.ok(agentsMod.agentCapacityQuarantineFor(fixture.agentId));
  await assert.rejects(
    agentExec(fresh, fixture.hostId, "echo blocked", "", 1_000),
    (error: Error & { code?: string }) =>
      error.code === "agent_capacity_quarantined",
  );

  agentsMod.recoverAgentCapacity(fixture.agentId, {
    actor: "operator:restart-test",
    reason: "verified process tree absent after restart",
    evidence: "operator checked retained handle and host process table",
  });
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved, 0);

  resetHostProbeSchedulerRuntimeForTests();
  agentsMod.resetAgentRegistryRuntimeForTests();
  assert.equal(agentsMod.agentCapacityQuarantineFor(fixture.agentId), null);
  assert.equal(
    hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved,
    0,
    "recovered holds are not reconstructed after the next restart",
  );
  assert.equal(agentsMod.pollAgentFrames(fixture.token, "restart-instance-a"), null);
  const persistedAudit = agentsMod.listAgentCapacityRecoveryAudit(fixture.agentId);
  assert.equal(persistedAudit.at(-1)?.actor, "operator:restart-test");
  assert.match(persistedAudit.at(-1)?.evidence ?? "", /process table/);
  agentsMod.clearAgentQuarantineForTests(fixture.agentId);
});

test("#443 the durable capacity fence is committed before scheduler memory and survives that crash boundary", async () => {
  const userId = "issue443-atomic-fence";
  const fixture = registerAgentFixture(userId, "atomic-fence-instance");
  const controller = new AbortController();
  const exec = runWithHostProbeLane("provider-cli", () =>
    agentExec(
      fixture.session,
      fixture.hostId,
      "sleep 10",
      "",
      10_000,
      controller.signal,
      45,
    ),
  );
  const execRejection = assert.rejects(
    exec,
    (error: Error & { capacityHoldId?: string }) =>
      typeof error.capacityHoldId === "string",
  );
  let execFrame: Record<string, unknown> | undefined;
  const deadline = Date.now() + 1_000;
  while (!execFrame && Date.now() < deadline) {
    const frames =
      agentsMod.pollAgentFrames(fixture.token, "atomic-fence-instance")?.frames ?? [];
    execFrame = frames.find((frame) => frame.t === "exec");
    if (!execFrame) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(execFrame);
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 80));
  await execRejection;
  assert.equal(
    hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved,
    0,
    "the direct crash-boundary call intentionally bypasses in-memory scheduler conversion",
  );
  const persisted = dbMod.db
    .prepare(
      `SELECT lane, reserved FROM agent_capacity_holds
       WHERE agent_id = ? AND reserved = 1`,
    )
    .all(fixture.agentId) as Array<{ lane: string; reserved: number }>;
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]?.lane, "provider-cli");
  assert.equal(persisted[0]?.reserved, 1);

  resetHostProbeSchedulerRuntimeForTests();
  agentsMod.resetAgentRegistryRuntimeForTests();
  const release = deferred();
  const probe = runHostProbeTask(
    "provider-cli",
    async () => {
      await release.promise;
      return "hydrated-probe";
    },
    { timeoutMs: 1_000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].active, 1);
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved, 1);
  release.resolve();
  assert.equal(await probe, "hydrated-probe");
  agentsMod.recoverAgentCapacity(fixture.agentId, {
    actor: "operator:atomic-fence",
    reason: "verified process tree termination",
    evidence: "operator checked the persisted handle",
  });
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved, 0);
  agentsMod.clearAgentQuarantineForTests(fixture.agentId);
});

test("#443 ownership, quarantine, hold and lane capture roll back as one SQLite transaction", () => {
  const userId = "issue443-atomic-transaction";
  const fixture = registerAgentFixture(userId, "atomic-transaction-instance");
  agentsMod.quarantineAgentSession(fixture.session, "atomic transaction test", 7771, true);
  const holdId = agentsMod.registerAgentCapacityHold(
    fixture.agentId,
    "atomic-transaction-request",
    "atomic transaction test",
    7771,
    true,
  );
  dbMod.db.exec(
    `CREATE TRIGGER force_agent_capacity_fence_failure
     BEFORE INSERT ON agent_capacity_holds
     WHEN NEW.agent_id = '${fixture.agentId}'
     BEGIN SELECT RAISE(ABORT, 'forced fence failure'); END;`,
  );
  try {
    assert.throws(
      () => agentsMod.persistAgentCapacityFence(fixture.agentId, holdId, "provider-cli"),
      /forced fence failure/,
    );
  } finally {
    dbMod.db.exec("DROP TRIGGER IF EXISTS force_agent_capacity_fence_failure");
  }
  const rolledBackOwnership = dbMod.db
    .prepare(
      "SELECT current_instance_id, retired_instance_ids_json FROM agent_ownership_state WHERE agent_id = ?",
    )
    .get(fixture.agentId) as {
    current_instance_id: string | null;
    retired_instance_ids_json: string;
  };
  assert.equal(rolledBackOwnership.current_instance_id, "atomic-transaction-instance");
  assert.equal(rolledBackOwnership.retired_instance_ids_json, "[]");
  assert.equal(
    (
      dbMod.db
        .prepare("SELECT COUNT(*) AS count FROM agent_capacity_quarantine WHERE agent_id = ?")
        .get(fixture.agentId) as { count: number }
    ).count,
    0,
  );
  assert.equal(
    (
      dbMod.db
        .prepare("SELECT COUNT(*) AS count FROM agent_capacity_holds WHERE agent_id = ?")
        .get(fixture.agentId) as { count: number }
    ).count,
    0,
  );

  agentsMod.persistAgentCapacityFence(fixture.agentId, holdId, "provider-cli");
  const committed = dbMod.db
    .prepare(
      `SELECT o.current_instance_id, o.retired_instance_ids_json,
              q.quarantine_id, h.lane, h.reserved
       FROM agent_ownership_state o
       JOIN agent_capacity_quarantine q ON q.agent_id = o.agent_id
       JOIN agent_capacity_holds h ON h.agent_id = o.agent_id
       WHERE o.agent_id = ? AND h.hold_id = ?`,
    )
    .get(fixture.agentId, holdId) as {
    current_instance_id: string | null;
    retired_instance_ids_json: string;
    quarantine_id: string;
    lane: string;
    reserved: number;
  };
  assert.equal(committed.current_instance_id, null);
  assert.deepEqual(JSON.parse(committed.retired_instance_ids_json), [
    "atomic-transaction-instance",
  ]);
  assert.ok(committed.quarantine_id);
  assert.equal(committed.lane, "provider-cli");
  assert.equal(committed.reserved, 1);
  agentsMod.clearAgentQuarantineForTests(fixture.agentId);
});

test("#443 real agentExec fence-write failure blocks every lane across retries and restart until durable", async () => {
  const userId = "issue443-fence-journal";
  const instanceId = "fence-journal-instance";
  const fixture = registerAgentFixture(userId, instanceId);
  const controller = new AbortController();
  const laneTask = runHostProbeTask(
    "provider-cli",
    () =>
      agentExec(
        fixture.session,
        fixture.hostId,
        "sleep 10",
        "",
        10_000,
        controller.signal,
        45,
      ),
    { timeoutMs: 10_000 },
  );
  let fenceFailure: (Error & {
    code?: string;
    capacityHoldId?: string;
    capacityFencePersisted?: boolean;
  }) | undefined;
  const laneRejection = assert.rejects(laneTask, (error: Error) => {
    fenceFailure = error as Error & {
      code?: string;
      capacityHoldId?: string;
      capacityFencePersisted?: boolean;
    };
    return (
      fenceFailure.code === "agent_exec_termination_unconfirmed" &&
      fenceFailure.capacityFencePersisted === false &&
      typeof fenceFailure.capacityHoldId === "string"
    );
  });
  let execFrame: Record<string, unknown> | undefined;
  const deadline = Date.now() + 1_000;
  while (!execFrame && Date.now() < deadline) {
    const frames =
      agentsMod.pollAgentFrames(fixture.token, instanceId)?.frames ?? [];
    execFrame = frames.find((frame) => frame.t === "exec");
    if (!execFrame) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(execFrame);

  dbMod.db.exec(
    `CREATE TRIGGER force_live_capacity_fence_failure
     BEFORE INSERT ON agent_capacity_holds
     WHEN NEW.agent_id = '${fixture.agentId}'
     BEGIN SELECT RAISE(ABORT, 'forced live fence failure'); END;`,
  );
  try {
    controller.abort();
    await laneRejection;
    const holdId = fenceFailure?.capacityHoldId;
    assert.ok(holdId);
    assert.match(fenceFailure?.message ?? "", /durable capacity fence write failed/);
    const pending = dbMod.db
      .prepare(
        `SELECT hold_id FROM agent_capacity_fence_pending
         WHERE agent_id = ?`,
      )
      .all(fixture.agentId) as Array<{ hold_id: string }>;
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.hold_id, holdId);
    assert.equal(
      (
        dbMod.db
          .prepare("SELECT COUNT(*) AS count FROM agent_capacity_quarantine WHERE agent_id = ?")
          .get(fixture.agentId) as { count: number }
      ).count,
      0,
      "the atomic fence rows roll back when the hold insert fails",
    );
    assert.equal(
      (
        dbMod.db
          .prepare("SELECT COUNT(*) AS count FROM agent_capacity_holds WHERE agent_id = ?")
          .get(fixture.agentId) as { count: number }
      ).count,
      0,
    );
    assert.equal(
      hostProbeSchedulerSnapshotForTests()["provider-cli"].active,
      0,
    );
    assert.equal(
      hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved,
      0,
      "a failed durable fence must never degrade to a memory-only reservation",
    );

    let crossLaneRan = false;
    await assert.rejects(
      runHostProbeTask(
        "usage-quota",
        () => {
          crossLaneRan = true;
          return "unsafe";
        },
        { timeoutMs: 100 },
      ),
      (error: Error & { capacityFencePersisted?: boolean }) =>
        error.capacityFencePersisted === false,
    );
    assert.equal(crossLaneRan, false, "one failed fence blocks every probe lane");

    const fresh = agentsMod.pollAgentFrames(
      fixture.token,
      "fresh-owner-during-fence",
    )!.session;
    agentsMod.handleAgentFrame(fresh, {
      t: "hello",
      instanceId: "fresh-owner-during-fence",
      hosts: [{ alias: "fixture", label: "Fixture", state: "online", platform: "posix" }],
    });
    assert.equal(agentsMod.agentSessionFor(userId, fixture.hostId), fresh);

    resetHostProbeSchedulerRuntimeForTests();
    agentsMod.resetAgentRegistryRuntimeForTests();
    let restartRan = false;
    await assert.rejects(
      runHostProbeTask(
        "telemetry",
        () => {
          restartRan = true;
          return "unsafe";
        },
        { timeoutMs: 100 },
      ),
      (error: Error & { capacityHoldId?: string }) =>
        error.capacityHoldId === holdId &&
        /pending durable capacity fence commit failed/.test(error.message),
    );
    assert.equal(restartRan, false, "restart hydration must remain blocked by pending fence");
    assert.equal(
      (
        dbMod.db
          .prepare(
            "SELECT COUNT(*) AS count FROM agent_capacity_fence_pending WHERE agent_id = ?",
          )
          .get(fixture.agentId) as { count: number }
      ).count,
      1,
    );

    dbMod.db.exec("DROP TRIGGER IF EXISTS force_live_capacity_fence_failure");
    assert.equal(
      await runHostProbeTask("provider-cli", () => "fence-committed", {
        timeoutMs: 1_000,
      }),
      "fence-committed",
    );
    const committed = dbMod.db
      .prepare(
        `SELECT o.current_instance_id, o.retired_instance_ids_json,
                q.quarantine_id, h.lane, h.reserved
         FROM agent_ownership_state o
         JOIN agent_capacity_quarantine q ON q.agent_id = o.agent_id
         JOIN agent_capacity_holds h ON h.agent_id = o.agent_id
         WHERE o.agent_id = ? AND h.hold_id = ?`,
      )
      .get(fixture.agentId, holdId) as {
      current_instance_id: string | null;
      retired_instance_ids_json: string;
      quarantine_id: string;
      lane: string;
      reserved: number;
    };
    assert.equal(
      committed.current_instance_id,
      "fresh-owner-during-fence",
      "pending fence replay preserves ownership accepted after the failed write",
    );
    assert.deepEqual(JSON.parse(committed.retired_instance_ids_json), [instanceId]);
    assert.ok(committed.quarantine_id);
    assert.equal(committed.lane, "provider-cli");
    assert.equal(committed.reserved, 1);
    assert.equal(
      (
        dbMod.db
          .prepare(
            "SELECT COUNT(*) AS count FROM agent_capacity_fence_pending WHERE agent_id = ?",
          )
          .get(fixture.agentId) as { count: number }
      ).count,
      0,
    );
    assert.equal(
      hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved,
      1,
    );

    agentsMod.recoverAgentCapacity(fixture.agentId, {
      actor: "operator:fence-journal",
      reason: "verified process tree termination",
      evidence: "test confirmed the pending fence is durable",
    });
    assert.equal(
      hostProbeSchedulerSnapshotForTests()["provider-cli"].reserved,
      0,
    );
  } finally {
    dbMod.db.exec("DROP TRIGGER IF EXISTS force_live_capacity_fence_failure");
    resetHostProbeSchedulerRuntimeForTests();
    agentsMod.resetAgentRegistryRuntimeForTests();
    agentsMod.clearAgentQuarantineForTests(fixture.agentId);
  }
});

test("#443 malformed persisted security JSON fails closed and never forgets retired ownership", async () => {
  const userId = "issue443-malformed-state";
  const fixture = registerAgentFixture(userId, "malformed-retired-instance");
  dbMod.db
    .prepare(
      "UPDATE agent_ownership_state SET retired_instance_ids_json = ? WHERE agent_id = ?",
    )
    .run("{not-json", fixture.agentId);
  resetHostProbeSchedulerRuntimeForTests();
  agentsMod.resetAgentRegistryRuntimeForTests();
  let taskRan = false;
  await assert.rejects(
    runHostProbeTask(
      "provider-cli",
      () => {
        taskRan = true;
        return "unsafe";
      },
      { timeoutMs: 100 },
    ),
    /malformed persisted Agent security state/,
  );
  assert.equal(taskRan, false, "no lane work may start on unreadable security state");
  assert.throws(
    () => agentsMod.pollAgentFrames(fixture.token, "malformed-fresh-instance"),
    /malformed persisted Agent security state/,
  );

  dbMod.db
    .prepare(
      "UPDATE agent_ownership_state SET retired_instance_ids_json = ? WHERE agent_id = ?",
    )
    .run(JSON.stringify(["malformed-retired-instance"]), fixture.agentId);
  await assert.rejects(
    runHostProbeTask("provider-cli", () => "still-fenced", { timeoutMs: 100 }),
    /malformed persisted Agent security state/,
    "a hydrated corruption error remains sticky until the runtime is rebuilt",
  );

  resetHostProbeSchedulerRuntimeForTests();
  agentsMod.resetAgentRegistryRuntimeForTests();
  assert.equal(
    await runHostProbeTask("provider-cli", () => "recovered", { timeoutMs: 100 }),
    "recovered",
  );
  assert.equal(
    agentsMod.pollAgentFrames(fixture.token, "malformed-retired-instance"),
    null,
    "retired ownership remains enforced after repair and restart",
  );
  agentsMod.clearAgentQuarantineForTests(fixture.agentId);
});

test("#443 malformed quarantine JSON, hold invariants and audit JSON fail closed", async () => {
  const userId = "issue443-malformed-capacity";
  const fixture = registerAgentFixture(userId, "malformed-capacity-instance");
  agentsMod.quarantineAgentSession(fixture.session, "malformed capacity test", 9191);
  const holdId = agentsMod.registerAgentCapacityHold(
    fixture.agentId,
    "malformed-capacity-request",
    "malformed capacity test",
    9191,
  );
  dbMod.db
    .prepare("UPDATE agent_capacity_quarantine SET handles_json = ? WHERE agent_id = ?")
    .run("{not-json", fixture.agentId);
  resetHostProbeSchedulerRuntimeForTests();
  agentsMod.resetAgentRegistryRuntimeForTests();
  await assert.rejects(
    runHostProbeTask("provider-cli", () => "unsafe", { timeoutMs: 100 }),
    /malformed persisted Agent security state: handles_json/,
  );
  assert.throws(
    () => agentsMod.pollAgentFrames(fixture.token, "malformed-capacity-instance"),
    /malformed persisted Agent security state: handles_json/,
  );

  dbMod.db
    .prepare("UPDATE agent_capacity_quarantine SET handles_json = ? WHERE agent_id = ?")
    .run(JSON.stringify(["9191"]), fixture.agentId);
  dbMod.db
    .prepare("UPDATE agent_capacity_holds SET reserved = 2 WHERE hold_id = ?")
    .run(holdId);
  resetHostProbeSchedulerRuntimeForTests();
  agentsMod.resetAgentRegistryRuntimeForTests();
  await assert.rejects(
    runHostProbeTask("provider-cli", () => "unsafe", { timeoutMs: 100 }),
    /malformed persisted Agent capacity reservation flag/,
  );
  assert.throws(
    () => agentsMod.pollAgentFrames(fixture.token, "malformed-capacity-instance"),
    /malformed persisted Agent capacity reservation flag/,
  );

  dbMod.db
    .prepare("UPDATE agent_capacity_holds SET reserved = 0 WHERE hold_id = ?")
    .run(holdId);
  resetHostProbeSchedulerRuntimeForTests();
  agentsMod.resetAgentRegistryRuntimeForTests();
  agentsMod.recoverAgentCapacity(fixture.agentId, {
    actor: "operator:malformed-capacity",
    reason: "repaired test fixture",
    evidence: "test verified repaired row",
  });
  dbMod.db
    .prepare(
      "UPDATE agent_capacity_recovery_audit SET handles_json = ? WHERE agent_id = ?",
    )
    .run("{not-json", fixture.agentId);
  resetHostProbeSchedulerRuntimeForTests();
  agentsMod.resetAgentRegistryRuntimeForTests();
  await assert.rejects(
    runHostProbeTask("provider-cli", () => "unsafe", { timeoutMs: 100 }),
    /malformed persisted Agent security state: audit_handles_json/,
  );
  assert.throws(
    () => agentsMod.pollAgentFrames(fixture.token, "malformed-capacity-instance"),
    /malformed persisted Agent security state: audit_handles_json/,
  );

  dbMod.db
    .prepare(
      "UPDATE agent_capacity_recovery_audit SET handles_json = ? WHERE agent_id = ?",
    )
    .run(JSON.stringify(["9191"]), fixture.agentId);
  resetHostProbeSchedulerRuntimeForTests();
  agentsMod.resetAgentRegistryRuntimeForTests();
  agentsMod.clearAgentQuarantineForTests(fixture.agentId);
});

test("#443 malformed pending fence payload fails closed before any lane work", async () => {
  const userId = "issue443-malformed-pending";
  const fixture = registerAgentFixture(userId, "malformed-pending-instance");
  dbMod.db
    .prepare(
      `INSERT INTO agent_capacity_fence_pending(agent_id, hold_id, payload_json, created_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(fixture.agentId, "malformed-hold", "{not-json", Date.now());
  resetHostProbeSchedulerRuntimeForTests();
  agentsMod.resetAgentRegistryRuntimeForTests();
  let ran = false;
  await assert.rejects(
    runHostProbeTask(
      "provider-cli",
      () => {
        ran = true;
        return "unsafe";
      },
      { timeoutMs: 100 },
    ),
    /pending_fence_payload_json/,
  );
  assert.equal(ran, false);
  assert.throws(
    () => agentsMod.pollAgentFrames(fixture.token, "malformed-pending-instance"),
    /pending_fence_payload_json/,
  );
  dbMod.db
    .prepare("DELETE FROM agent_capacity_fence_pending WHERE agent_id = ?")
    .run(fixture.agentId);
  resetHostProbeSchedulerRuntimeForTests();
  agentsMod.resetAgentRegistryRuntimeForTests();
  agentsMod.clearAgentQuarantineForTests(fixture.agentId);
});

test("#443 taskkill has a bounded timeout instead of hanging cancellation forever", async () => {
  let killed = false;
  const fakeSpawn = () => ({
    once: () => undefined,
    kill: () => {
      killed = true;
    },
  });
  const started = performance.now();
  const result = await runTaskkillTree(424242, 40, fakeSpawn);
  assert.deepEqual(result, { ok: false, timedOut: true });
  assert.ok(performance.now() - started < 500);
  assert.equal(killed, true);
});

test("#443 failed Windows taskkill is rejected instead of being reported as termination", async () => {
  if (process.platform !== "win32") return;
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    await assert.rejects(
      terminateChildTree(child, {
        taskkillImpl: async () => ({
          ok: false,
          timedOut: false,
          reason: "forced taskkill failure",
        }),
      }),
      /forced taskkill failure/,
    );
  } finally {
    if (child.pid) await runTaskkillTree(child.pid, 5_000);
    await Promise.race([
      closed,
      new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
    ]);
  }
});

test("#443 an actual HTTP provider-probe disconnect reaches the runner", async () => {
  const user = dbMod.createUser({
    id: "issue-443-http-user",
    username: "issue443http",
    passwordHash: "unused-test-hash",
    role: "member",
  });
  const host = dbMod.insertHost(user.id, "issue-443-http-host", {
    name: "HTTP probe host",
    kind: "local",
    enabled: true,
  });
  const started = deferred();
  const aborted = deferred();
  const trace: AbortSignal[] = [];
  const app = express();
  app.get("/probe", async (_req, res) => {
    const signal = responseAbortSignal(res);
    try {
      await probeProvider(user.id, host, "codex", {
        force: true,
        signal,
        overallTimeoutMs: 10_000,
        runner: (_config, _command, _timeoutMs, runnerSignal) =>
          new Promise((resolve) => {
            trace.push(runnerSignal!);
            started.resolve();
            const tenSeconds = setTimeout(
              () =>
                resolve({
                  ok: false,
                  stdout: "",
                  stderr: "unexpected completion",
                  code: null,
                  timedOut: true,
                }),
              10_000,
            );
            runnerSignal?.addEventListener(
              "abort",
              () => {
                clearTimeout(tenSeconds);
                aborted.resolve();
                resolve({
                  ok: false,
                  stdout: "",
                  stderr: "cancelled",
                  code: null,
                  timedOut: true,
                });
              },
              { once: true },
            );
          }),
      });
      if (!res.destroyed) res.json({ ok: true });
    } catch {
      if (!res.destroyed) res.status(502).end();
    }
  });
  const { server, base } = await listen(app);
  try {
    const req = http.get(`${base}/probe`);
    req.on("error", () => undefined);
    await waitForPrompt(started.promise, "provider runner start");
    const disconnectedAt = performance.now();
    req.destroy();
    await waitForPrompt(aborted.promise, "provider runner abort");
    assert.ok(performance.now() - disconnectedAt < 500);
    assert.equal(trace[0]?.aborted, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].active, 0);
  } finally {
    await closeServer(server);
  }
});

test("#443 shared Provider probes survive one observer disconnect and cancel on the last", async () => {
  const host = makeHost("shared-provider-probe", "local");
  const user = "issue-443-shared-probe";
  clearProviderProbes(user, host.id);
  const started = deferred();
  const release = deferred();
  const aborted = deferred();
  let runnerSignal: AbortSignal | undefined;
  let starts = 0;
  const runner = (
    _config: HostConfig,
    _command: string[],
    _timeoutMs: number,
    signal?: AbortSignal,
  ) =>
    new Promise<{
      ok: boolean;
      stdout: string;
      stderr: string;
      code: number | null;
      timedOut: boolean;
    }>((resolve) => {
      starts += 1;
      runnerSignal = signal;
      started.resolve();
      let finished = false;
      const finish = (result: {
        ok: boolean;
        stdout: string;
        stderr: string;
        code: number | null;
        timedOut: boolean;
      }) => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => {
        aborted.resolve();
        finish({
          ok: false,
          stdout: "",
          stderr: "cancelled",
          code: null,
          timedOut: true,
        });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      void release.promise.then(() =>
        finish({ ok: true, stdout: "codex-cli 1.0", stderr: "", code: 0, timedOut: false }),
      );
    });

  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = probeProvider(user, host, "codex", {
    force: true,
    signal: firstController.signal,
    runner,
    overallTimeoutMs: 10_000,
  });
  const second = probeProvider(user, host, "codex", {
    force: true,
    signal: secondController.signal,
    runner,
    overallTimeoutMs: 10_000,
  });
  await waitForPrompt(started.promise, "shared provider runner start");
  assert.equal(starts, 1);

  firstController.abort();
  await assert.rejects(first, (error: Error) => error.name === "AbortError");
  assert.equal(runnerSignal?.aborted, false, "a live observer keeps the shared probe running");
  release.resolve();
  const secondResult = await second;
  assert.equal(secondResult.availability, "available");
  assert.equal(starts, 2, "the single shared task continued to its login-status command");

  const lastHost = makeHost("last-provider-probe", "local");
  clearProviderProbes(user, lastHost.id);
  const lastStarted = deferred();
  const lastAborted = deferred();
  let lastSignal: AbortSignal | undefined;
  const lastController = new AbortController();
  const last = probeProvider(user, lastHost, "codex", {
    force: true,
    signal: lastController.signal,
    overallTimeoutMs: 10_000,
    runner: (_config, _command, _timeoutMs, signal) => {
      lastSignal = signal;
      lastStarted.resolve();
      return new Promise((resolve) => {
        signal?.addEventListener(
          "abort",
          () => {
            lastAborted.resolve();
            resolve({
              ok: false,
              stdout: "",
              stderr: "cancelled",
              code: null,
              timedOut: true,
            });
          },
          { once: true },
        );
      });
    },
  });
  await waitForPrompt(lastStarted.promise, "last provider runner start");
  lastController.abort();
  await assert.rejects(last, (error: Error) => error.name === "AbortError");
  await waitForPrompt(lastAborted.promise, "last provider runner abort");
  assert.equal(lastSignal?.aborted, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(hostProbeSchedulerSnapshotForTests()["provider-cli"].active, 0);
});

test("#443 remote usage subprocess cancellation kills the child and returns promptly", async () => {
  const controller = new AbortController();
  const pending = runRemoteInputAsync(
    { id: "local-child", name: "local child", kind: "local", enabled: true } as HostConfig,
    [process.execPath, "-e", "setInterval(() => {}, 1000)"],
    "",
    10_000,
    controller.signal,
  );
  setTimeout(() => controller.abort(), 40);
  const started = performance.now();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.ok(performance.now() - started < 1_000);
});

test("#443 the real local sync main path yields while scanning a large temporary rollout tree", async () => {
  const user = dbMod.createUser({
    id: "issue-443-sync-user",
    username: "issue443sync",
    passwordHash: "unused-test-hash",
    role: "member",
  });
  const codexHome = path.join(tempRoot, "large-codex");
  const sessionsDir = path.join(codexHome, "sessions", "2026", "12", "21");
  fs.mkdirSync(sessionsDir, { recursive: true });
  for (let index = 0; index < 600; index += 1) {
    const suffix = `${index.toString(16).padStart(8, "0")}-1111-7111-8111-111111111111`;
    fs.writeFileSync(
      path.join(sessionsDir, `rollout-2026-12-21-${suffix}.jsonl`),
      "",
    );
  }
  const emptyHome = path.join(tempRoot, "empty-provider-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  const host = dbMod.insertHost(user.id, "issue-443-sync-local", {
    name: "Local heartbeat host",
    kind: "local",
    enabled: true,
    codexHome,
    claudeHome: emptyHome,
    agyHome: emptyHome,
  });

  let heartbeats = 0;
  const timer = setInterval(() => {
    heartbeats += 1;
  }, 2);
  try {
    const result = await syncUsageForUser(
      user.id,
      { hostIds: [host.id], force: true },
      {
        now: () => Date.UTC(2026, 11, 21, 8),
        listAcpSessions: () => [],
        probeAgyQuota: async () => [],
      },
    );
    assert.equal(result.syncedHosts, 1);
    assert.ok(heartbeats > 0, "the Gateway event loop must tick during the local scan");
  } finally {
    clearInterval(timer);
  }
});

test("#443 shared usage sync preserves a live peer when one caller disconnects and cancels on the last", async () => {
  const user = dbMod.createUser({
    id: "issue-443-shared-user",
    username: "issue443shared",
    passwordHash: "unused-test-hash",
    role: "member",
  });
  const home = path.join(tempRoot, "shared-sync-home");
  fs.mkdirSync(home, { recursive: true });
  const host = dbMod.insertHost(user.id, "issue-443-shared-local", {
    name: "Shared sync host",
    kind: "local",
    enabled: true,
    codexHome: home,
    claudeHome: home,
    agyHome: home,
  });

  let calls = 0;
  let firstSignal: AbortSignal | undefined;
  const firstProbeStarted = deferred();
  let releaseFirst!: () => void;
  const firstProbe = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const deps = {
    now: () => Date.UTC(2026, 11, 21, 9),
    listAcpSessions: () => [],
    probeAgyQuota: async (_host: HostRow, _now: number, signal?: AbortSignal) => {
      calls += 1;
      firstSignal = signal;
      firstProbeStarted.resolve();
      await firstProbe;
      return [];
    },
  };
  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = syncUsageForUser(
    user.id,
    { hostIds: [host.id], force: true, signal: firstController.signal },
    deps,
  );
  const second = syncUsageForUser(
    user.id,
    { hostIds: [host.id], signal: secondController.signal },
    deps,
  );
  await waitForPrompt(firstProbeStarted.promise, "shared usage probe start", 20_000);
  assert.equal(calls, 1, "concurrent HTTP callers must share one sync");

  firstController.abort();
  await assert.rejects(first, (error: Error) => error.name === "AbortError");
  assert.equal(firstSignal?.aborted, false, "one disconnected caller cannot cancel its live peer");
  releaseFirst();
  await second;
  assert.equal(calls, 1);

  const lastController = new AbortController();
  let lastSignal: AbortSignal | undefined;
  const lastProbeStarted = deferred();
  const lastAborted = deferred();
  const last = syncUsageForUser(
    user.id,
    { hostIds: [host.id], force: true, signal: lastController.signal },
    {
      ...deps,
      probeAgyQuota: (_host: HostRow, _now: number, signal?: AbortSignal) => {
        lastSignal = signal;
        lastProbeStarted.resolve();
        return new Promise((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              lastAborted.resolve();
              resolve([]);
            },
            { once: true },
          );
        });
      },
    },
  );
  await waitForPrompt(lastProbeStarted.promise, "last usage probe start", 20_000);
  lastController.abort();
  await assert.rejects(last, (error: Error) => error.name === "AbortError");
  await waitForPrompt(lastAborted.promise, "last usage consumer abort");
  assert.equal(lastSignal?.aborted, true);
});

test("#443 worker collector cleanup does not leave the main thread blocked", async () => {
  const home = path.join(tempRoot, "worker-heartbeat");
  fs.mkdirSync(path.join(home, "sessions"), { recursive: true });
  const host = makeHost("worker-heartbeat-host", "local", {
    codexHome: home,
    claudeHome: home,
    agyHome: home,
  });
  let heartbeats = 0;
  const timer = setInterval(() => {
    heartbeats += 1;
  }, 2);
  try {
    const result = await collectLocalUsageInWorker("codex", host, {}, { timeoutMs: 5_000 });
    assert.equal(result.sessions.length, 0);
    assert.ok(heartbeats > 0);
  } finally {
    clearInterval(timer);
  }
});

test("#443 workers that exit cleanly without a result reject and cannot wedge both usage lanes", async () => {
  const workerFile = path.join(tempRoot, "clean-exit-worker.mjs");
  fs.writeFileSync(workerFile, "process.exit(0);\n");
  const host = makeHost("clean-exit-host", "local");
  const workerUrl = pathToFileURL(workerFile);
  const [first, second] = await Promise.allSettled([
    collectLocalUsageInWorker("codex", host, {}, { timeoutMs: 2_000, workerUrl }),
    collectLocalUsageInWorker("codex", host, {}, { timeoutMs: 2_000, workerUrl }),
  ]);
  assert.equal(first.status, "rejected");
  assert.equal(second.status, "rejected");
  assert.match(String(first.status === "rejected" ? first.reason : ""), /exited before result/);
  assert.match(String(second.status === "rejected" ? second.reason : ""), /exited before result/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(hostProbeSchedulerSnapshotForTests()["usage-quota"].active, 0);
  const live = await collectLocalUsageInWorker(
    "codex",
    makeHost("after-clean-exit", "local", {
      codexHome: path.join(tempRoot, "after-clean-exit"),
    }),
    {},
    { timeoutMs: 5_000 },
  );
  assert.equal(live.sessions.length, 0);
});

test("#443 Provider-account mutation snapshots use the yielding rollout path without blocking", async () => {
  const user = dbMod.createUser({
    id: "issue-443-account-user",
    username: "issue443accounts",
    passwordHash: "unused-test-hash",
    role: "admin",
  });
  const dir = path.join(tempRoot, "provider-account-responsiveness");
  const codexHome = path.join(dir, ".codex");
  const vaultDir = path.join(dir, "codex-vault");
  const agyAuthDir = path.join(dir, ".gemini", "antigravity-cli", "auth");
  const agyAccountsDir = path.join(dir, ".antigravity_tools", "accounts");
  const googleAccountsPath = path.join(dir, ".gemini", "google_accounts.json");
  const configPath = path.join(dir, "auto-switch.json");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(agyAccountsDir, { recursive: true });
  fs.mkdirSync(agyAuthDir, { recursive: true });
  fs.mkdirSync(path.dirname(googleAccountsPath), { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "sk-issue443-primary-1234" }),
  );
  fs.writeFileSync(
    path.join(agyAuthDir, "antigravity-oauth-token"),
    JSON.stringify({ email: "issue443-agy@example.com", access_token: "fixture-token" }),
  );
  fs.writeFileSync(
    googleAccountsPath,
    JSON.stringify({ active: "issue443-agy@example.com", old: [] }),
  );
  snapshotCurrentCodexAccount("Primary", { codexHome, vaultDir, now: 1_000 });

  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "21");
  fs.mkdirSync(rolloutDir, { recursive: true });
  const emptyRolloutMtime = new Date(Date.now() - 60_000);
  for (let index = 0; index < 600; index += 1) {
    const suffix = `${index.toString(16).padStart(8, "0")}-2222-7222-8222-222222222222`;
    const rolloutPath = path.join(rolloutDir, `rollout-2026-12-21-${suffix}.jsonl`);
    fs.writeFileSync(rolloutPath, "");
    fs.utimesSync(rolloutPath, emptyRolloutMtime, emptyRolloutMtime);
  }
  const newest = path.join(rolloutDir, "rollout-2026-12-21-newest.jsonl");
  fs.writeFileSync(
    newest,
    JSON.stringify({
      timestamp: "2026-12-21T08:00:00.000Z",
      payload: {
        rate_limits: {
          limit_id: "codex",
          primary: {
            used_percent: 25,
            window_minutes: 300,
            resets_at: Math.floor(Date.UTC(2026, 11, 21, 12) / 1000),
          },
        },
      },
    }),
  );
  const newestMtime = new Date();
  fs.utimesSync(newest, newestMtime, newestMtime);

  const restartStarted = deferred();
  const restartAborted = deferred();
  const refreshStarted = deferred();
  const refreshAborted = deferred();
  let restartSignal: AbortSignal | undefined;
  let refreshSignal: AbortSignal | undefined;
  const app = express();
  const sessionToken = authMod.createSessionToken(user.id);
  app.use((req, _res, next) => {
    (req as express.Request & { cookies: Record<string, string> }).cookies = {
      ch_session: sessionToken,
    };
    next();
  });
  app.use(express.json());
  app.use(
    "/api/provider-accounts",
    createProviderAccountsRouter({
      codexOptions: { codexHome, vaultDir, now: Date.UTC(2026, 11, 21, 8) },
      agyOptions: {
        toolsDir: path.join(dir, ".antigravity_tools"),
        authDir: agyAuthDir,
        googleAccountsPath,
        now: Date.UTC(2026, 11, 21, 8),
        restartRunningClient: async (signal) => {
          restartSignal = signal;
          restartStarted.resolve();
          if (!signal) throw new Error("AGY switch hook missing abort signal");
          await new Promise<void>((_resolve, reject) => {
            const onAbort = () => {
              restartAborted.resolve();
              reject(signal.reason ?? new Error("AGY switch disconnected"));
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          });
          return { restarted: false, resumedCount: 0 };
        },
        probeQuota: async (options) => {
          refreshSignal = options.signal;
          refreshStarted.resolve();
          if (!options.signal) throw new Error("AGY refresh probe missing abort signal");
          await new Promise<void>((_resolve, reject) => {
            const onAbort = () => {
              refreshAborted.resolve();
              reject(options.signal?.reason ?? new Error("AGY refresh disconnected"));
            };
            if (options.signal?.aborted) onAbort();
            else options.signal?.addEventListener("abort", onAbort, { once: true });
          });
          return [];
        },
      },
      autoSwitchOptions: { configPath },
    }),
  );
  const { server, base } = await listen(app);
  let ticks = 0;
  const heartbeat = setInterval(() => {
    ticks += 1;
  }, 2);
  const call = async (
    route: string,
    method: string,
    body?: Record<string, unknown>,
  ): Promise<{
    snapshot?: { codex?: { accounts?: Array<{ id: string; isActive: boolean; rateLimits?: { primaryRemainingPercent: number | null } | null }> } };
    agy?: { accounts?: Array<{ id: string }> };
  }> => {
    const before = ticks;
    const response = await fetch(`${base}/api/provider-accounts${route}`, {
      method,
      headers: { Cookie: `ch_session=${sessionToken}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(response.status, 200, `${method} ${route}`);
    const parsed = (await response.json()) as {
      snapshot?: { codex?: { accounts?: Array<{ id: string; isActive: boolean; rateLimits?: { primaryRemainingPercent: number | null } | null }> } };
      agy?: { accounts?: Array<{ id: string }> };
    };
    assert.ok(ticks > before, `${method} ${route} must yield while refreshing account quotas`);
    const codex = parsed.snapshot?.codex;
    if (codex) {
      const active = codex.accounts?.find((account) => account.isActive);
      assert.equal(active?.rateLimits?.primaryRemainingPercent, 75);
    }
    return parsed;
  };
  const abortMutation = async (
    route: string,
    method: string,
    body: Record<string, unknown> | undefined,
    started: { promise: Promise<void> },
    aborted: { promise: Promise<void> },
    signal: () => AbortSignal | undefined,
    label: string,
  ): Promise<void> => {
    const request = http.request(
      `${base}/api/provider-accounts${route}`,
      {
        method,
        headers: {
          Cookie: `ch_session=${sessionToken}`,
          "Content-Type": "application/json",
        },
      },
      (response) => response.resume(),
    );
    request.on("error", () => undefined);
    request.end(body ? JSON.stringify(body) : undefined);
    await waitForPrompt(started.promise, `${label} start`);
    request.destroy();
    await waitForPrompt(aborted.promise, `${label} abort`);
    assert.equal(signal()?.aborted, true);
  };

  try {
    const added = await call("/codex/api-key", "POST", {
      label: "Rotated",
      apiKey: "sk-issue443-secondary-5678",
    });
    const accounts = added.snapshot!.codex!.accounts!;
    const secondary = accounts.find((account) => !account.isActive)!;
    const primary = accounts.find((account) => account.isActive)!;
    await call("/codex/api-key", "POST", {
      label: "Rotated Again",
      apiKey: "sk-issue443-secondary-5678",
    });
    await call("/codex/switch", "POST", { accountId: secondary.id });
    await call(`/codex/${secondary.id}`, "PATCH", { label: "Renamed" });
    await call("/auto-switch", "PUT", { enabled: false });
    const agySnapshot = (await call("/agy/snapshot-current", "POST", {
      label: "AGY Primary",
    })) as { snapshot?: { agy?: { accounts?: Array<{ id: string }> } } };
    const agyAccountId = agySnapshot.snapshot?.agy?.accounts?.[0]?.id;
    assert.ok(agyAccountId);
    await abortMutation(
      "/agy/switch",
      "POST",
      { accountId: agyAccountId, restartRunning: true },
      restartStarted,
      restartAborted,
      () => restartSignal,
      "AGY switch",
    );
    await abortMutation(
      "/agy/refresh",
      "POST",
      undefined,
      refreshStarted,
      refreshAborted,
      () => refreshSignal,
      "AGY refresh",
    );
    await call(`/codex/${primary.id}?force=1`, "DELETE");
  } finally {
    clearInterval(heartbeat);
    await closeServer(server);
  }
});
