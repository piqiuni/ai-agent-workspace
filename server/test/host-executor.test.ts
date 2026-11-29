import assert from "node:assert/strict";
import test from "node:test";

import {
  executeHostExecutorRequest,
  HostExecutorRequestError,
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
      adapterVersion: input.adapterVersion, result: null, errorCode: null, error: null,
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

function deps(connection: { calls: unknown[]; request: (method: string, params: unknown) => Promise<unknown> }) {
  return {
    authenticatedUserId: "user-1",
    resolver: { resolve: async () => resolution },
    runtimeStore: new Store(),
    connection,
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
