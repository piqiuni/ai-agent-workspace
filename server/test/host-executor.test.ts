import assert from "node:assert/strict";
import test from "node:test";

import {
  cancelHostExecutorExecution,
  executeHostExecutorRequest,
  HostExecutorRequestError,
  pollHostExecutorEvents,
  type HostExecutorResolution,
} from "../src/hostExecutor.js";
import type {
  DelegationRuntimeRun,
  DelegationRuntimeStore,
  HostExecutorRequestV1,
} from "../src/delegationRuntime.js";

const request: HostExecutorRequestV1 = {
  version: "host-executor-v1",
  executionId: "exec-1",
  delegationId: "del-1",
  hostId: "host-1",
  providerId: "codex",
  workspace: { id: "workspace-1", rootDigest: "a".repeat(64) },
  worktree: { branch: "main", directoryId: "wt-1" },
  policy: {
    permission: "workspace",
    taskPrompt: "run fixture",
    acceptanceProfileIds: [],
    deadline: 2_000_000_000_000,
    cancelEpoch: 3,
  },
};

class Store implements DelegationRuntimeStore {
  run: DelegationRuntimeRun | null = null;
  insert(input: Parameters<DelegationRuntimeStore["insert"]>[0]) {
    this.run = {
      executionId: input.executionId, userId: input.userId, delegationId: input.delegationId,
      providerId: input.providerId, hostId: input.hostId, workspaceId: input.workspaceId,
      state: "queued", revision: 0, cancelEpoch: input.cancelEpoch ?? 0, nativeRunId: null,
      adapterVersion: input.adapterVersion,
      capabilityEvidence: input.capabilityEvidence ?? null,
      result: null, errorCode: null, error: null,
      startedAt: null, endedAt: null, createdAt: input.now ?? 1, updatedAt: input.now ?? 1,
    };
    return this.run;
  }
  get() { return this.run; }
  transition(input: Parameters<DelegationRuntimeStore["transition"]>[0]) {
    if (!this.run || this.run.revision !== input.expectedRevision) return null;
    this.run = { ...this.run, state: input.nextState, revision: this.run.revision + 1, updatedAt: input.now ?? 1,
      ...(input.patch ?? {}) };
    return this.run;
  }
}

const resolution: HostExecutorResolution = {
  userId: "user-1", hostId: "host-1", workspaceId: "workspace-1",
  workspaceRootDigest: "a".repeat(64), worktreeBranch: "main", worktreeDirectoryId: "wt-1",
};

function fixtureRuntimeCapabilities(hostId: string, observedAt = Date.now()) {
  return {
    revision: "provider-runtime-capabilities-v1" as const,
    providerId: "codex" as const,
    hostId,
    hostUpdatedAt: 1,
    adapterId: "codex-native-structured",
    adapterVersion: "1",
    capabilities: {
      start: "supported" as const,
      events: "supported" as const,
      cancel: "supported" as const,
      collect: "supported" as const,
    },
    source: "test-fixture" as const,
    observedAt,
  };
}

function deps(connection: { calls: unknown[]; request: (method: string, params: unknown) => Promise<unknown> }) {
  return {
    authenticatedUserId: "user-1",
    resolver: { resolve: async () => resolution },
    runtimeStore: new Store(),
    connection,
    runtimeCapabilities: fixtureRuntimeCapabilities("host-1", 10),
    allowTestFixtureCapabilities: true,
    now: 10,
  };
}

test("re-resolves ownership and starts through structured adapter", async () => {
  const connection = { calls: [] as unknown[], async request(method: string, params: unknown) {
    this.calls.push([method, params]);
    return method.endsWith("/start") ? { accepted: true, nativeRunId: "native-1" } : {};
  }};
  const run = await executeHostExecutorRequest(request, deps(connection));
  assert.equal(run.state, "running");
  assert.equal(run.cancelEpoch, 3);
  assert.equal(connection.calls.length, 1);
  assert.deepEqual(connection.calls[0], [
    "codex/native/start",
    {
      executionId: "exec-1",
      delegationId: "del-1",
      providerId: "codex",
      permission: "workspace",
      taskPrompt: "run fixture",
    },
  ]);
});

test("missing capability evidence fails closed before resolution, row creation or Provider RPC", async () => {
  const store = new Store();
  let resolved = false;
  const connection = { calls: [] as unknown[], async request() {
    connection.calls.push("request");
    return { accepted: true, nativeRunId: "must-not-start" };
  }};
  await assert.rejects(
    executeHostExecutorRequest(request, {
      authenticatedUserId: "user-1",
      resolver: { resolve: async () => { resolved = true; return resolution; } },
      runtimeStore: store,
      connection,
    }),
    (cause: unknown) =>
      cause instanceof HostExecutorRequestError
      && cause.status === 409
      && cause.code === "provider_adapter_unverified",
  );
  assert.equal(resolved, false);
  assert.equal(store.run, null);
  assert.equal(connection.calls.length, 0);
});

for (const field of ["command", "cwd", "env", "shell"]) {
  test(`rejects forged ${field} field`, async () => {
    const forged = { ...request, [field]: "rm -rf /" };
    await assert.rejects(
      executeHostExecutorRequest(forged, deps({ calls: [], async request() { return {}; } })),
      (error: unknown) => error instanceof HostExecutorRequestError && error.status === 400,
    );
  });
}

test("rejects changed workspace digest after resolution", async () => {
  const altered = { ...resolution, workspaceRootDigest: "b".repeat(64) };
  await assert.rejects(
    executeHostExecutorRequest(request, { ...deps({ calls: [], async request() { return {}; } }), resolver: { resolve: async () => altered } }),
    (error: unknown) => error instanceof HostExecutorRequestError && error.code === "host_executor_identity_changed",
  );
});

test("fails closed for agy before resolving ownership or inserting runtime", async () => {
  const store = new Store();
  let resolved = false;
  const connection = { calls: [] as unknown[], async request() {
    connection.calls.push(true);
    return { accepted: true, nativeRunId: "native-should-not-exist" };
  }};
  const agyRequest = { ...request, providerId: "agy" as const };
  await assert.rejects(
    executeHostExecutorRequest(agyRequest, {
      resolver: { resolve: async () => { resolved = true; return resolution; } },
      runtimeStore: store,
      connection,
    }),
    (error: unknown) =>
      error instanceof HostExecutorRequestError
      && error.status === 409
      && error.code === "provider_adapter_unsupported",
  );
  assert.equal(resolved, false);
  assert.equal(store.run, null);
  assert.equal(connection.calls.length, 0);
});

test("rejects a resolver result from a different authenticated user", async () => {
  await assert.rejects(
    executeHostExecutorRequest(request, {
      ...deps({ calls: [], async request() { return { accepted: true, nativeRunId: "unused" }; } }),
      resolver: { resolve: async () => ({ ...resolution, userId: "user-2" }) },
    }),
    (error: unknown) =>
      error instanceof HostExecutorRequestError
      && error.status === 403
      && error.code === "host_executor_user_mismatch",
  );
});

test("polls structured events and collects a bounded terminal result", async () => {
  const calls: unknown[] = [];
  const connection = {
    calls,
    async request(method: string, params: unknown) {
      calls.push([method, params]);
      if (method.endsWith("/start")) return { accepted: true, nativeRunId: "native-2" };
      if (method.endsWith("/events")) {
        return { cursor: "cursor-2", events: [{ kind: "terminal", nativeRunId: "native-2", status: "succeeded" }] };
      }
      if (method.endsWith("/collect")) return { summary: "completed", changedFiles: ["src/a.ts"] };
      return {};
    },
  };
  const dependencies = deps(connection);
  await executeHostExecutorRequest(request, dependencies);
  const result = await pollHostExecutorEvents("exec-1", undefined, dependencies);
  assert.equal(result.cursor, "cursor-2");
  assert.equal(result.run.state, "succeeded");
  assert.deepEqual(result.run.result?.changedFiles, ["src/a.ts"]);
  assert.deepEqual(calls.map((entry) => (entry as [string])[0]), [
    "codex/native/start",
    "codex/native/events",
    "codex/native/collect",
  ]);
});

test("cancels through the structured adapter and settles the provider cancel event", async () => {
  const connection = {
    calls: [] as unknown[],
    async request(method: string) {
      this.calls.push(method);
      if (method.endsWith("/start")) return { accepted: true, nativeRunId: "native-3" };
      if (method.endsWith("/cancel")) return { outcome: "acknowledged" };
      if (method.endsWith("/events")) {
        return { cursor: null, events: [{ kind: "terminal", nativeRunId: "native-3", status: "canceled" }] };
      }
      return {};
    },
  };
  const dependencies = deps(connection);
  await executeHostExecutorRequest(request, dependencies);
  const pending = await cancelHostExecutorExecution("exec-1", dependencies);
  assert.equal(pending.state, "cancel_requested");
  const settled = await pollHostExecutorEvents("exec-1", undefined, dependencies);
  assert.equal(settled.run.state, "canceled");
  assert.deepEqual(connection.calls, [
    "codex/native/start",
    "codex/native/cancel",
    "codex/native/events",
  ]);
});

test("turns an events transport failure into outcome_unknown", async () => {
  const connection = {
    calls: [] as unknown[],
    async request(method: string) {
      this.calls.push(method);
      if (method.endsWith("/start")) return { accepted: true, nativeRunId: "native-4" };
      throw new Error("fixture disconnected");
    },
  };
  const dependencies = deps(connection);
  await executeHostExecutorRequest(request, dependencies);
  const result = await pollHostExecutorEvents("exec-1", undefined, dependencies);
  assert.equal(result.run.state, "outcome_unknown");
  assert.equal(result.run.errorCode, "adapter_disconnected");
});
