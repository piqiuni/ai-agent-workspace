import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import express from "express";
import type { HostConfig, HostRow } from "../src/db.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue-443-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-443-test-secret";

const dbMod = await import("../src/db.js");
const { responseAbortSignal } = await import("../src/httpAbort.js");
const {
  HOST_PROBE_LIMITS,
  hostProbeSchedulerSnapshotForTests,
  resetHostProbeSchedulerPeaksForTests,
  runHostProbeTask,
} = await import("../src/hostProbeScheduler.js");
const { clearHostTelemetry, sampleHostTelemetry } = await import("../src/telemetry.js");
const { probeProvider } = await import("../src/provider-probe.js");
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
  await waitForPrompt(firstProbeStarted.promise, "shared usage probe start", 5_000);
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
  await waitForPrompt(lastProbeStarted.promise, "last usage probe start", 5_000);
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
