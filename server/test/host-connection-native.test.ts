import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { HostConnection } from "../src/rpc/host-connection.js";
import {
  cancelHostExecutorExecution,
  executeHostExecutorRequest,
  pollHostExecutorEvents,
  type HostExecutorResolution,
} from "../src/hostExecutor.js";
import type {
  DelegationRuntimeRun,
  DelegationRuntimeStore,
  HostExecutorRequestV1,
} from "../src/delegationRuntime.js";
import type { HostRow } from "../src/db.js";
import { ephemeralPort } from "./ephemeral-port.js";
import { fixtureRuntimeCapabilityEvidence } from "./provider-runtime-capability-fixture.js";
import { createCodexNativeStructuredAdapter } from "../src/codexNativeAdapter.js";

const fixturePath = fileURLToPath(
  new URL("../../scripts/fixtures/ssh-service/fake_codex_app_server.py", import.meta.url),
);
const python = process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3");

class MemoryRuntimeStore implements DelegationRuntimeStore {
  private readonly runs = new Map<string, DelegationRuntimeRun>();

  insert(input: Parameters<DelegationRuntimeStore["insert"]>[0]): DelegationRuntimeRun | null {
    if (this.runs.has(input.executionId)) return null;
    const now = input.now ?? Date.now();
    const run: DelegationRuntimeRun = {
      executionId: input.executionId,
      userId: input.userId,
      delegationId: input.delegationId,
      providerId: input.providerId,
      hostId: input.hostId,
      workspaceId: input.workspaceId,
      state: "queued",
      revision: 0,
      cancelEpoch: input.cancelEpoch ?? 0,
      nativeRunId: null,
      adapterVersion: input.adapterVersion,
      capabilityEvidence: input.capabilityEvidence ?? null,
      result: null,
      errorCode: null,
      error: null,
      startedAt: null,
      endedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.runs.set(input.executionId, run);
    return run;
  }

  get(userId: string, executionId: string): DelegationRuntimeRun | null {
    const run = this.runs.get(executionId);
    return run?.userId === userId ? run : null;
  }

  transition(
    input: Parameters<DelegationRuntimeStore["transition"]>[0],
  ): DelegationRuntimeRun | null {
    const run = this.get(input.userId, input.executionId);
    if (!run || run.revision !== input.expectedRevision || !input.expectedStates.includes(run.state)) {
      return null;
    }
    const next: DelegationRuntimeRun = {
      ...run,
      state: input.nextState,
      revision: run.revision + 1,
      updatedAt: input.now ?? Date.now(),
      ...(input.patch ?? {}),
    };
    this.runs.set(input.executionId, next);
    return next;
  }
}

async function startFixture(
  scenario: "succeed" | "cancel" | "method-missing",
): Promise<{
  child: ChildProcessWithoutNullStreams;
  wsUrl: string;
  runRoot: string;
  stop: () => Promise<void>;
}> {
  const port = await ephemeralPort();
  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), "aiaw-native-ws-"));
  const child = spawn(
    python,
    [
      fixturePath,
      "app-server",
      "--listen",
      `ws://127.0.0.1:${port}`,
      "--ws-auth",
      "capability-token",
      "--ws-token-sha256",
      "0".repeat(64),
      "--run-root",
      runRoot,
      "--allow-anonymous",
      "--native-scenario",
      scenario,
      "--shutdown-on-stdin",
    ],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  const done = new Promise<void>((resolve) => child.once("close", () => resolve()));

  let output = "";
  const ready = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`native fixture did not become ready: ${output}`));
    }, 10_000);
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      for (const line of output.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const frame = JSON.parse(line) as { status?: string };
          if (frame.status === "ready") {
            clearTimeout(timeout);
            resolve();
            return;
          }
        } catch {
          // Wait for a complete JSON line.
        }
      }
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      if (code !== 0) {
        clearTimeout(timeout);
        reject(new Error(`native fixture exited before ready: ${code}; ${output}`));
      }
    });
  });
  await ready;

  return {
    child,
    wsUrl: `ws://127.0.0.1:${port}`,
    runRoot,
    async stop() {
      if (child.exitCode === null) {
        child.stdin.end("shutdown\n");
        await Promise.race([
          done,
          new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
        ]);
      }
      if (child.exitCode === null) child.kill();
      await Promise.race([
        done,
        new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
      ]);
      await fs.rm(runRoot, { recursive: true, force: true });
    },
  };
}

function requestFor(executionId: string, hostId: string): HostExecutorRequestV1 {
  return {
    version: "host-executor-v1",
    executionId,
    delegationId: `delegation-${executionId}`,
    hostId,
    providerId: "codex",
    workspace: { id: `workspace-${executionId}`, rootDigest: "a".repeat(64) },
    worktree: { branch: "main", directoryId: `worktree-${executionId}` },
    policy: {
      permission: "workspace",
      taskPrompt: "native websocket fixture task",
      acceptanceProfileIds: [],
      deadline: Date.now() + 60_000,
      cancelEpoch: 0,
    },
  };
}

async function withRuntimeFixture<T>(
  scenario: "succeed" | "cancel" | "method-missing",
  callback: (
    connection: HostConnection,
    store: MemoryRuntimeStore,
    host: HostRow,
    fixture: Awaited<ReturnType<typeof startFixture>>,
  ) => Promise<T>,
): Promise<T> {
  const fixture = await startFixture(scenario);
  const host: HostRow = {
    id: `fixture-host-${scenario}`,
    userId: "user-1",
    config: { name: `native-${scenario}`, kind: "ws", wsUrl: fixture.wsUrl },
    createdAt: 1,
    updatedAt: 1,
  };
  const connection = new HostConnection(host);
  const store = new MemoryRuntimeStore();
  try {
    await connection.ensureConnected();
    return await callback(connection, store, host, fixture);
  } finally {
    connection.close();
    await fixture.stop();
  }
}

const resolution = (request: HostExecutorRequestV1): HostExecutorResolution => ({
  userId: "user-1",
  hostId: request.hostId,
  workspaceId: request.workspace.id,
  workspaceRootDigest: request.workspace.rootDigest,
  worktreeBranch: request.worktree.branch,
  worktreeDirectoryId: request.worktree.directoryId,
});

const runtimeCapabilities = (hostId: string) => fixtureRuntimeCapabilityEvidence({
  hostId,
  hostUpdatedAt: 1,
  adapterVersion: "1",
  observedAt: Date.now(),
  source: "test-fixture",
});

test("HostConnection carries native lifecycle over a real WebSocket", async () => {
  await withRuntimeFixture("succeed", async (connection, store, host) => {
    const request = requestFor("exec-ws-success", host.id);
    const dependencies = {
      authenticatedUserId: "user-1",
      resolver: { resolve: async () => resolution(request) },
      runtimeStore: store,
      connection,
      runtimeCapabilities: runtimeCapabilities(host.id),
      allowTestFixtureCapabilities: true,
    };

    const running = await executeHostExecutorRequest(request, dependencies);
    assert.equal(running.state, "running");
    const settled = await pollHostExecutorEvents(request.executionId, undefined, dependencies);
    assert.equal(settled.run.state, "succeeded");
    assert.equal(settled.run.result?.summary, request.policy.taskPrompt);
  });
});

test("adapter capability evidence names only methods validated by fixture responses", async () => {
  await withRuntimeFixture("succeed", async (connection) => {
    const adapter = createCodexNativeStructuredAdapter({
      request: (method, params) => connection.request(method, params),
    });
    const before = adapter.capabilityObservation();
    assert.deepEqual(
      Object.values(before.methods).map((method) => method.presence),
      ["unknown", "unknown", "unknown", "unknown"],
    );

    const started = await adapter.start({
      executionId: "evidence-start",
      delegationId: "evidence-delegation",
      providerId: "codex",
      permission: "workspace",
      taskPrompt: "observe native methods",
    });
    assert.equal(started.accepted, true);
    assert.equal(adapter.capabilityObservation().methods.start.presence, "present");
    assert.equal(adapter.capabilityObservation().methods.start.schema, "v1");

    const batch = await adapter.events(started.nativeRunId);
    assert.ok(batch.events.length > 0);
    await adapter.collect(started.nativeRunId);
    const observed = adapter.capabilityObservation();
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(observed.methods).map(([name, method]) => [name, method.outcome]),
      ),
      { start: "supported", events: "supported", cancel: "unknown", collect: "supported" },
    );
  });
});

test("HostConnection observes a deterministic event stream from the fixture", async () => {
  await withRuntimeFixture("succeed", async (connection) => {
    const observed: Array<{ method: string; turnId: string; itemId: string | null; error: string | null }> = [];
    const raw: unknown[] = [];
    const unsubscribeObserved = connection.subscribeObserved((event) => {
      observed.push({
        method: event.method,
        turnId: event.turnId,
        itemId: event.itemId,
        error: event.error,
      });
    });
    const unsubscribeRaw = connection.subscribe((event) => raw.push(event));
    try {
      const result = await connection.request<{ emitted: number }>("codex/test/emit-event-stream", {
        threadId: "event-thread",
        turnId: "event-turn",
        itemId: "event-item",
      });
      assert.equal(result.emitted, 4);
      assert.deepEqual(observed.map((event) => event.method), [
        "turn/started",
        "item/started",
        "item/completed",
        "turn/completed",
      ]);
      assert.equal(observed.at(-1)?.error, "failed at <path>");
      assert.equal(observed.at(1)?.itemId, "event-item");
      assert.ok(raw.some((event) => typeof event === "object" && event !== null
        && "method" in event && event.method === "item/completed"));
      assert.equal(JSON.stringify(raw).includes("secret.txt"), true);
      assert.equal(JSON.stringify(observed).includes("secret.txt"), false);
    } finally {
      unsubscribeObserved();
      unsubscribeRaw();
    }
  });
});

test("HostConnection carries native cancellation over a real WebSocket", async () => {
  await withRuntimeFixture("cancel", async (connection, store, host) => {
    const request = requestFor("exec-ws-cancel", host.id);
    const dependencies = {
      authenticatedUserId: "user-1",
      resolver: { resolve: async () => resolution(request) },
      runtimeStore: store,
      connection,
      runtimeCapabilities: runtimeCapabilities(host.id),
      allowTestFixtureCapabilities: true,
    };

    const running = await executeHostExecutorRequest(request, dependencies);
    assert.equal(running.state, "running");
    const cancel = await cancelHostExecutorExecution(request.executionId, dependencies);
    assert.equal(cancel.state, "cancel_requested");
    const settled = await pollHostExecutorEvents(request.executionId, undefined, dependencies);
    assert.equal(settled.run.state, "canceled");
  });
});

test("native method absence settles the runtime as outcome_unknown", async () => {
  await withRuntimeFixture("method-missing", async (connection, store, host) => {
    const request = requestFor("exec-ws-unknown", host.id);
    const dependencies = {
      authenticatedUserId: "user-1",
      resolver: { resolve: async () => resolution(request) },
      runtimeStore: store,
      connection,
      runtimeCapabilities: runtimeCapabilities(host.id),
      allowTestFixtureCapabilities: true,
    };

    const result = await executeHostExecutorRequest(request, dependencies);
    assert.equal(result.state, "outcome_unknown");
    assert.equal(result.errorCode, "adapter_start_outcome_unknown");
  });
});

test("transport disconnect settles an accepted native run as outcome_unknown", async () => {
  await withRuntimeFixture("cancel", async (connection, store, host, fixture) => {
    const request = requestFor("exec-ws-disconnect", host.id);
    const dependencies = {
      authenticatedUserId: "user-1",
      resolver: { resolve: async () => resolution(request) },
      runtimeStore: store,
      connection,
      runtimeCapabilities: runtimeCapabilities(host.id),
      allowTestFixtureCapabilities: true,
    };

    const running = await executeHostExecutorRequest(request, dependencies);
    assert.equal(running.state, "running");
    fixture.child.kill();
    connection.close();
    const result = await pollHostExecutorEvents(request.executionId, undefined, dependencies);
    assert.equal(result.run.state, "outcome_unknown");
    assert.equal(result.run.errorCode, "adapter_disconnected");
  });
});

test("HostConnection bound to CodexNativeStructuredAdapter observes method-missing as unsupported", async () => {
  await withRuntimeFixture("method-missing", async (connection) => {
    const adapter = createCodexNativeStructuredAdapter(connection);
    assert.ok(connection.connectionEpoch);
    await assert.rejects(
      adapter.start({
        executionId: "native-missing-start",
        delegationId: "native-missing-delegation",
        providerId: "codex",
        permission: "workspace",
        taskPrompt: "observe missing method",
      }),
      /not found|unknown method|-32601/i,
    );
    const observed = adapter.capabilityObservation();
    assert.equal(observed.methods.start.presence, "missing");
    assert.equal(observed.methods.start.outcome, "unsupported");
    assert.equal(observed.methods.events.outcome, "unknown");
    assert.equal(observed.methods.cancel.outcome, "unknown");
    assert.equal(observed.methods.collect.outcome, "unknown");
  });
});


