import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-delegation-runtime-"));
process.env.CODEX_HUB_DATA = temp;

const {
  createUser,
  db,
  getDelegationRuntimeRun,
  insertAgent,
  insertDelegation,
  insertDelegationRuntimeRun,
  insertHost,
  insertWorkspace,
  listDelegationRuntimeRuns,
  recoverAbandonedDelegationRuntimeRuns,
  transitionDelegationRuntimeRun,
} = await import("../src/db.js");
const {
  applyRuntimeEvent,
  assertUsableProviderAdapter,
  boundRuntimeResult,
  canTransitionRuntime,
  DelegationRuntimeError,
  requestRuntimeCancellation,
  RUNTIME_RESULT_SERIALIZED_LIMIT,
  startRuntimeExecution,
  validateHostExecutorRequest,
} = await import("../src/delegationRuntime.js");

import type { DelegationRuntimeRun, DelegationRuntimeStore } from "../src/delegationRuntime.js";

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-delegation-runtime-/);
  await rm(target, { recursive: true, force: true });
});

/**
 * In-memory CAS store with the same contract as the SQLite store. It enforces
 * the transition table in addition to revision equality, so tests catch a
 * controller that tries an invalid state jump.
 */
class MemoryRuntimeStore implements DelegationRuntimeStore {
  private readonly rows = new Map<string, DelegationRuntimeRun>();

  insert(input: Parameters<DelegationRuntimeStore["insert"]>[0]): DelegationRuntimeRun | null {
    if (this.rows.has(input.executionId)) return null;
    if ([...this.rows.values()].some((row) => row.delegationId === input.delegationId)) {
      return null;
    }
    const now = input.now ?? Date.now();
    const row: DelegationRuntimeRun = {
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
      result: null,
      errorCode: null,
      error: null,
      startedAt: null,
      endedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(row.executionId, row);
    return { ...row };
  }

  get(userId: string, executionId: string): DelegationRuntimeRun | null {
    const row = this.rows.get(executionId);
    return row && row.userId === userId ? { ...row } : null;
  }

  transition(input: Parameters<DelegationRuntimeStore["transition"]>[0]): DelegationRuntimeRun | null {
    const row = this.rows.get(input.executionId);
    if (!row || row.userId !== input.userId) return null;
    if (row.revision !== input.expectedRevision) return null;
    if (!input.expectedStates.includes(row.state)) return null;
    if (!canTransitionRuntime(row.state, input.nextState)) return null;
    const patch = input.patch ?? {};
    const next: DelegationRuntimeRun = {
      ...row,
      state: input.nextState,
      revision: row.revision + 1,
      updatedAt: input.now ?? Date.now(),
    };
    if ("nativeRunId" in patch) next.nativeRunId = patch.nativeRunId ?? null;
    if ("adapterVersion" in patch) next.adapterVersion = patch.adapterVersion ?? null;
    if ("result" in patch) next.result = patch.result ?? null;
    if ("errorCode" in patch) next.errorCode = patch.errorCode ?? null;
    if ("error" in patch) next.error = patch.error ?? null;
    if ("cancelEpoch" in patch) next.cancelEpoch = patch.cancelEpoch ?? 0;
    if ("startedAt" in patch) next.startedAt = patch.startedAt ?? null;
    if ("endedAt" in patch) next.endedAt = patch.endedAt ?? null;
    this.rows.set(next.executionId, next);
    return { ...next };
  }
}

interface FakeAdapterOptions {
  mode?: "native-structured" | "acp" | "pty-opaque";
  startCapability?: "supported" | "unsupported" | "unknown";
  collectCapability?: "supported" | "unsupported" | "unknown";
  start?: () => Promise<{ accepted: true; nativeRunId: string } | {
    accepted: false;
    code: string;
    message: string;
  }>;
  cancel?: () => Promise<"acknowledged" | "unsupported" | "unknown">;
  collect?: () => Promise<{
    summary?: string | null;
    changedFiles?: string[];
    artifactRefs?: string[];
    errorCode?: string | null;
    error?: string | null;
  }>;
}

function fakeAdapter(options: FakeAdapterOptions = {}) {
  const counters = { start: 0, cancel: 0, collect: 0 };
  let nativeRunId = "native-run-1";
  const adapter = {
    descriptor: {
      providerId: "codex" as const,
      adapterId: "fake-structured",
      version: "0.0.1",
      mode: options.mode ?? "native-structured",
      capabilities: {
        start: options.startCapability ?? "supported",
        events: "supported",
        cancel: "supported",
        collect: options.collectCapability ?? "supported",
      },
      evidence: "deterministic test adapter",
      observedAt: 1,
    },
    async start() {
      counters.start += 1;
      if (options.start) return options.start();
      return { accepted: true, nativeRunId };
    },
    async events() {
      return { cursor: "cursor-1", events: [] };
    },
    async cancel() {
      counters.cancel += 1;
      return options.cancel ? options.cancel() : "acknowledged";
    },
    async collect() {
      counters.collect += 1;
      return options.collect ? options.collect() : { summary: "fixture result" };
    },
  };
  return { adapter, counters, setNativeRunId(next: string) {
    nativeRunId = next;
  } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function runtimeInput(executionId: string) {
  return {
    userId: "runtime-user",
    executionId,
    delegationId: "runtime-delegation",
    providerId: "codex" as const,
    hostId: "runtime-host",
    workspaceId: "runtime-workspace",
    permission: "workspace" as const,
    taskPrompt: "run fixture",
    cancelEpoch: 0,
  };
}

test("runtime transitions are explicit and terminal states are immutable", () => {
  assert.equal(canTransitionRuntime("queued", "dispatching"), true);
  assert.equal(canTransitionRuntime("dispatching", "running"), true);
  assert.equal(canTransitionRuntime("running", "cancel_requested"), true);
  assert.equal(canTransitionRuntime("cancel_requested", "canceled"), true);
  assert.equal(canTransitionRuntime("cancel_requested", "succeeded"), false);
  assert.equal(canTransitionRuntime("succeeded", "running"), false);
  assert.equal(canTransitionRuntime("outcome_unknown", "running"), false);
});

test("accepted run reaches a bounded succeeded result", async () => {
  const store = new MemoryRuntimeStore();
  const fake = fakeAdapter({
    collect: async () => ({
      summary: `done at ${path.join(temp, "secret")}`,
      changedFiles: ["src/a.ts", 42 as unknown as string, "../../escape.ts", "C:\\secret.txt"],
      artifactRefs: ["artifact-1", "bad ref with spaces"],
      errorCode: "none",
    }),
  });

  const running = await startRuntimeExecution(store, fake.adapter, runtimeInput("exec-1"), 100);
  assert.equal(running.state, "running");
  assert.equal(running.nativeRunId, "native-run-1");

  const succeeded = await applyRuntimeEvent(
    store,
    fake.adapter,
    "runtime-user",
    "exec-1",
    { kind: "terminal", nativeRunId: "native-run-1", status: "succeeded" },
    200,
  );
  assert.equal(succeeded.state, "succeeded");
  assert.equal(succeeded.result?.summary?.includes("<path>"), true);
  assert.deepEqual(succeeded.result?.changedFiles, ["src/a.ts"]);
  assert.deepEqual(succeeded.result?.artifactRefs, ["artifact-1"]);
  assert.equal(fake.counters.collect, 1);
});

test("accepted but disconnected becomes unknown and is not replayed", async () => {
  const store = new MemoryRuntimeStore();
  const fake = fakeAdapter();
  await startRuntimeExecution(store, fake.adapter, runtimeInput("exec-2"), 100);

  const unknown = await applyRuntimeEvent(
    store,
    fake.adapter,
    "runtime-user",
    "exec-2",
    { kind: "disconnected", nativeRunId: "native-run-1" },
    200,
  );
  assert.equal(unknown.state, "outcome_unknown");
  assert.equal(unknown.errorCode, "adapter_disconnected");
  assert.equal(unknown.endedAt, 200);

  await assert.rejects(
    startRuntimeExecution(store, fake.adapter, runtimeInput("exec-2b"), 300),
    (cause: unknown) =>
      cause instanceof DelegationRuntimeError && cause.code === "runtime_execution_exists",
  );
  assert.equal(fake.counters.start, 1);
});

test("cancel requested before dispatch settles canceled without starting", async () => {
  const store = new MemoryRuntimeStore();
  const fake = fakeAdapter();
  const created = store.insert({
    executionId: "exec-3",
    userId: "runtime-user",
    delegationId: "runtime-delegation",
    providerId: "codex",
    hostId: "runtime-host",
    workspaceId: "runtime-workspace",
    adapterVersion: "0.0.1",
  });
  assert.ok(created);

  const canceled = await requestRuntimeCancellation(store, fake.adapter, "runtime-user", "exec-3", 50);
  assert.equal(canceled.state, "canceled");
  assert.equal(canceled.cancelEpoch, 1);
  assert.equal(fake.counters.start, 0);
  assert.equal(fake.counters.cancel, 0);
});

test("cancel during adapter start waits for the run ID then attempts provider cancellation", async () => {
  const store = new MemoryRuntimeStore();
  const start = deferred<{ accepted: true; nativeRunId: string } | {
    accepted: false;
    code: string;
    message: string;
  }>();
  const fake = fakeAdapter({ start: () => start.promise });
  const starting = startRuntimeExecution(store, fake.adapter, runtimeInput("exec-start-cancel"), 100);

  const requested = await requestRuntimeCancellation(
    store,
    fake.adapter,
    "runtime-user",
    "exec-start-cancel",
    200,
  );
  assert.equal(requested.state, "cancel_requested");
  assert.equal(fake.counters.cancel, 0);

  start.resolve({ accepted: true, nativeRunId: "native-run-start-cancel" });
  const pending = await starting;
  assert.equal(pending.state, "cancel_requested");
  assert.equal(pending.nativeRunId, "native-run-start-cancel");
  assert.equal(fake.counters.cancel, 1);

  const canceled = await applyRuntimeEvent(
    store,
    fake.adapter,
    "runtime-user",
    "exec-start-cancel",
    { kind: "terminal", nativeRunId: "native-run-start-cancel", status: "canceled" },
    300,
  );
  assert.equal(canceled.state, "canceled");
});

test("cancel/completion race becomes unknown and collection is never attempted", async () => {
  const store = new MemoryRuntimeStore();
  const fake = fakeAdapter();
  await startRuntimeExecution(store, fake.adapter, runtimeInput("exec-4"), 100);

  const requested = await requestRuntimeCancellation(
    store,
    fake.adapter,
    "runtime-user",
    "exec-4",
    200,
  );
  assert.equal(requested.state, "cancel_requested");
  assert.equal(requested.cancelEpoch, 1);

  const unknown = await applyRuntimeEvent(
    store,
    fake.adapter,
    "runtime-user",
    "exec-4",
    { kind: "terminal", nativeRunId: "native-run-1", status: "succeeded" },
    300,
  );
  assert.equal(unknown.state, "outcome_unknown");
  assert.equal(unknown.errorCode, "cancel_race");
  assert.equal(fake.counters.collect, 0);
});

test("cancel during result collection settles unknown instead of leaving cancel_requested", async () => {
  const store = new MemoryRuntimeStore();
  const collection = deferred<{ summary?: string }>();
  const fake = fakeAdapter({ collect: () => collection.promise });
  await startRuntimeExecution(store, fake.adapter, runtimeInput("exec-collect-cancel"), 100);

  const completing = applyRuntimeEvent(
    store,
    fake.adapter,
    "runtime-user",
    "exec-collect-cancel",
    { kind: "terminal", nativeRunId: "native-run-1", status: "succeeded" },
    200,
  );
  const requested = await requestRuntimeCancellation(
    store,
    fake.adapter,
    "runtime-user",
    "exec-collect-cancel",
    300,
  );
  assert.equal(requested.state, "cancel_requested");

  collection.resolve({ summary: "late collection" });
  const unknown = await completing;
  assert.equal(unknown.state, "outcome_unknown");
  assert.equal(unknown.errorCode, "cancel_race");
  assert.equal(store.get("runtime-user", "exec-collect-cancel")?.state, "outcome_unknown");
});

test("terminal cancellation received while adapter.cancel is pending is returned as terminal", async () => {
  const store = new MemoryRuntimeStore();
  const cancellation = deferred<"acknowledged" | "unsupported" | "unknown">();
  const fake = fakeAdapter({ cancel: () => cancellation.promise });
  await startRuntimeExecution(store, fake.adapter, runtimeInput("exec-cancel-event-race"), 100);

  const requesting = requestRuntimeCancellation(
    store,
    fake.adapter,
    "runtime-user",
    "exec-cancel-event-race",
    200,
  );
  const canceled = await applyRuntimeEvent(
    store,
    fake.adapter,
    "runtime-user",
    "exec-cancel-event-race",
    { kind: "terminal", nativeRunId: "native-run-1", status: "canceled" },
    300,
  );
  assert.equal(canceled.state, "canceled");

  cancellation.resolve("unknown");
  assert.equal((await requesting).state, "canceled");
});

test("acknowledged cancel followed by an explicit provider cancel settles canceled", async () => {
  const store = new MemoryRuntimeStore();
  const fake = fakeAdapter();
  await startRuntimeExecution(store, fake.adapter, runtimeInput("exec-5"), 100);
  await requestRuntimeCancellation(store, fake.adapter, "runtime-user", "exec-5", 200);

  const canceled = await applyRuntimeEvent(
    store,
    fake.adapter,
    "runtime-user",
    "exec-5",
    { kind: "terminal", nativeRunId: "native-run-1", status: "canceled" },
    300,
  );
  assert.equal(canceled.state, "canceled");
  assert.equal(fake.counters.cancel, 1);
});

test("unconfirmed cancellation becomes unknown instead of claiming canceled", async () => {
  const store = new MemoryRuntimeStore();
  const fake = fakeAdapter({ cancel: async () => "unknown" });
  await startRuntimeExecution(store, fake.adapter, runtimeInput("exec-6"), 100);

  const unknown = await requestRuntimeCancellation(
    store,
    fake.adapter,
    "runtime-user",
    "exec-6",
    200,
  );
  assert.equal(unknown.state, "outcome_unknown");
  assert.equal(unknown.errorCode, "cancel_outcome_unknown");
});

test("adapter start rejection is a failed terminal state, not an unknown", async () => {
  const store = new MemoryRuntimeStore();
  const fake = fakeAdapter({
    start: async () => ({ accepted: false, code: "provider_rejected", message: "not today" }),
  });
  const failed = await startRuntimeExecution(store, fake.adapter, runtimeInput("exec-7"), 100);
  assert.equal(failed.state, "failed");
  assert.equal(failed.errorCode, "provider_rejected");
  assert.equal(failed.error, "not today");
});

test("unsupported or opaque adapters fail closed before a row is created", async () => {
  const store = new MemoryRuntimeStore();
  const pty = fakeAdapter({ mode: "pty-opaque" });
  await assert.rejects(
    startRuntimeExecution(store, pty.adapter, runtimeInput("exec-8"), 100),
    (cause: unknown) =>
      cause instanceof DelegationRuntimeError && cause.code === "provider_adapter_pty_opaque",
  );
  assert.equal(store.get("runtime-user", "exec-8"), null);

  const unknown = fakeAdapter({ startCapability: "unknown" });
  await assert.rejects(
    startRuntimeExecution(store, unknown.adapter, runtimeInput("exec-9"), 100),
    (cause: unknown) =>
      cause instanceof DelegationRuntimeError && cause.code === "provider_adapter_unsupported",
  );
  assert.equal(store.get("runtime-user", "exec-9"), null);

  const noCollect = fakeAdapter({ collectCapability: "unknown" });
  await assert.rejects(
    startRuntimeExecution(store, noCollect.adapter, runtimeInput("exec-10"), 100),
    (cause: unknown) =>
      cause instanceof DelegationRuntimeError && cause.code === "provider_adapter_unsupported",
  );
  assert.equal(store.get("runtime-user", "exec-10"), null);
});

test("bounded result drops absolute paths, traversal and oversized collections", () => {
  const result = boundRuntimeResult({
    summary: `Bearer very-secret-token api_key="hidden-value" ?token=hidden-query-token ${"y".repeat(20_000)}`,
    changedFiles: [
      "/etc/passwd",
      "..\\escape.ts",
      "D:\\workspace\\file.ts",
      "src/ok.ts",
    ],
    artifactRefs: Array.from({ length: 40 }, (_, index) => `artifact-${index}`),
    error: "failed at C:\\Users\\admin\\secret.txt?token=hidden-query-token",
  }, 7);
  assert.equal(result.summary?.length, 16_000);
  assert.equal(result.summary?.includes("very-secret-token"), false);
  assert.equal(result.summary?.includes("hidden-value"), false);
  assert.deepEqual(result.changedFiles, ["src/ok.ts"]);
  assert.equal(result.artifactRefs.length, 32);
  assert.equal(result.error?.includes("<path>"), true);
  assert.equal(result.error?.includes("hidden-query-token"), false);
  assert.equal(result.collectedAt, 7);
  assert.equal(
    Buffer.byteLength(JSON.stringify(result), "utf8") <= RUNTIME_RESULT_SERIALIZED_LIMIT,
    true,
  );
});

test("bounded result truncation preserves UTF-16 pairs and serialized byte bounds", () => {
  const result = boundRuntimeResult({
    summary: `${"a".repeat(15_999)}🙂${"\u0000".repeat(20_000)}`,
    error: "\u0000".repeat(2_100),
    changedFiles: Array.from({ length: 512 }, (_, index) => `${"x".repeat(500)}-${index}`),
  });
  assert.equal(result.summary?.length, 15_999);
  const last = result.summary?.charCodeAt((result.summary?.length ?? 1) - 1) ?? 0;
  assert.equal(last >= 0xd800 && last <= 0xdbff, false);
  assert.equal(
    Buffer.byteLength(JSON.stringify(result), "utf8") <= RUNTIME_RESULT_SERIALIZED_LIMIT,
    true,
  );
});

test("host executor contract rejects caller process authority", () => {
  const digest = "a".repeat(64);
  const valid = {
    version: "host-executor-v1",
    executionId: "exec-1",
    delegationId: "delegation-1",
    hostId: "host-1",
    providerId: "codex",
    workspace: { id: "workspace-1", rootDigest: digest },
    worktree: { branch: "aiaw/delegation-abcd", directoryId: "delegation-abcd" },
    policy: {
      permission: "workspace",
      taskPrompt: "Implement the fixture",
      acceptanceProfileIds: ["lint"],
      deadline: 1_900_000_000_000,
      cancelEpoch: 0,
    },
  };
  assert.equal(validateHostExecutorRequest(valid).ok, true);

  const withCommand = { ...valid, command: "rm -rf /" };
  assert.equal(validateHostExecutorRequest(withCommand).ok, false);

  const withEnv = {
    ...valid,
    policy: { ...valid.policy, env: { TOKEN: "secret" } },
  };
  assert.equal(validateHostExecutorRequest(withEnv).ok, false);

  const withCwd = {
    ...valid,
    workspace: { ...valid.workspace, cwd: "C:\\source" },
  };
  assert.equal(validateHostExecutorRequest(withCwd).ok, false);

  const badProfile = {
    ...valid,
    policy: { ...valid.policy, acceptanceProfileIds: ["arbitrary-script"] },
  };
  assert.equal(validateHostExecutorRequest(badProfile).ok, false);

  const badDigest = {
    ...valid,
    workspace: { ...valid.workspace, rootDigest: "/home/user/repo" },
  };
  assert.equal(validateHostExecutorRequest(badDigest).ok, false);

  assert.throws(
    () => assertUsableProviderAdapter(fakeAdapter({ mode: "pty-opaque" }).adapter.descriptor, "codex"),
    (cause: unknown) =>
      cause instanceof DelegationRuntimeError && cause.code === "provider_adapter_pty_opaque",
  );
});

test("SQLite runtime CAS rejects stale revisions and terminal transitions", () => {
  createUser({
    id: "runtime-user",
    username: "runtime-owner",
    passwordHash: "fixture",
    role: "member",
  });
  insertAgent("runtime-user", "runtime-agent", "runtime source", "token-hash");
  insertHost("runtime-user", "runtime-host", { name: "runtime local", kind: "local" });
  insertWorkspace({
    id: "runtime-workspace",
    userId: "runtime-user",
    projectId: null,
    hostId: "runtime-host",
    cwd: temp,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  insertDelegation({
    id: "runtime-delegation",
    userId: "runtime-user",
    sourceAgentId: "runtime-agent",
    sourceAgentName: "runtime source",
    targetProviderId: "codex",
    targetHostId: "runtime-host",
    targetWorkspaceId: "runtime-workspace",
    targetWorkspaceRoot: temp,
    permission: "workspace",
    acceptanceCommands: [],
    acceptanceProfileIds: ["lint"],
    status: "planned",
    timeoutSeconds: 600,
    expiresAt: Date.now() + 600_000,
    canceledAt: null,
    executionMode: "preview_only",
    worktreeCreation: false,
  });
  insertDelegation({
    id: "runtime-delegation-2",
    userId: "runtime-user",
    sourceAgentId: "runtime-agent",
    sourceAgentName: "runtime source",
    targetProviderId: "codex",
    targetHostId: "runtime-host",
    targetWorkspaceId: "runtime-workspace",
    targetWorkspaceRoot: temp,
    permission: "workspace",
    acceptanceCommands: [],
    acceptanceProfileIds: [],
    status: "planned",
    timeoutSeconds: 600,
    expiresAt: Date.now() + 600_000,
    canceledAt: null,
    executionMode: "preview_only",
    worktreeCreation: false,
  });

  createUser({
    id: "runtime-other-user",
    username: "runtime-other-owner",
    passwordHash: "fixture",
    role: "member",
  });
  insertHost("runtime-other-user", "runtime-other-host", {
    name: "other local",
    kind: "local",
  });
  insertWorkspace({
    id: "runtime-other-workspace",
    userId: "runtime-other-user",
    projectId: null,
    hostId: "runtime-other-host",
    cwd: temp,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const crossUser = insertDelegationRuntimeRun({
    executionId: "cross-user-exec",
    userId: "runtime-other-user",
    delegationId: "runtime-delegation",
    providerId: "codex",
    hostId: "runtime-other-host",
    workspaceId: "runtime-other-workspace",
    adapterVersion: "0.0.1",
  });
  assert.equal(crossUser, null);

  const created = insertDelegationRuntimeRun({
    executionId: "db-exec-1",
    userId: "runtime-user",
    delegationId: "runtime-delegation",
    providerId: "codex",
    hostId: "runtime-host",
    workspaceId: "runtime-workspace",
    adapterVersion: "0.0.1",
  });
  assert.ok(created);
  assert.equal(created.state, "queued");
  assert.equal(created.revision, 0);

  const displaced = transitionDelegationRuntimeRun({
    userId: "runtime-user",
    executionId: "db-exec-1",
    expectedRevision: 0,
    expectedStates: ["queued"],
    nextState: "dispatching",
    now: 10,
  });
  assert.equal(displaced?.state, "dispatching");
  assert.equal(displaced?.revision, 1);

  const stale = transitionDelegationRuntimeRun({
    userId: "runtime-user",
    executionId: "db-exec-1",
    expectedRevision: 0,
    expectedStates: ["queued"],
    nextState: "dispatching",
    now: 20,
  });
  assert.equal(stale, null);

  const unknown = transitionDelegationRuntimeRun({
    userId: "runtime-user",
    executionId: "db-exec-1",
    expectedRevision: 1,
    expectedStates: ["dispatching"],
    nextState: "outcome_unknown",
    patch: { errorCode: "transport_lost", endedAt: 30 },
    now: 30,
  });
  assert.equal(unknown?.state, "outcome_unknown");
  assert.equal(unknown?.errorCode, "transport_lost");

  assert.throws(
    () => transitionDelegationRuntimeRun({
      userId: "runtime-user",
      executionId: "db-exec-1",
      expectedRevision: unknown?.revision ?? 2,
      expectedStates: ["outcome_unknown"],
      nextState: "running",
      now: 40,
    }),
    /invalid runtime transition: outcome_unknown -> running/,
  );

  const second = insertDelegationRuntimeRun({
    executionId: "db-exec-2",
    userId: "runtime-user",
    delegationId: "runtime-delegation",
    providerId: "codex",
    hostId: "runtime-host",
    workspaceId: "runtime-workspace",
    adapterVersion: "0.0.1",
  });
  assert.equal(second, null);

  const queued = insertDelegationRuntimeRun({
    executionId: "db-exec-3",
    userId: "runtime-user",
    delegationId: "runtime-delegation-2",
    providerId: "codex",
    hostId: "runtime-host",
    workspaceId: "runtime-workspace",
    adapterVersion: "0.0.1",
  });
  assert.equal(queued?.state, "queued");

  const recovered = recoverAbandonedDelegationRuntimeRuns(50);
  assert.equal(recovered, 1);
  assert.equal(getDelegationRuntimeRun("runtime-user", "db-exec-1")?.state, "outcome_unknown");
  assert.equal(getDelegationRuntimeRun("runtime-user", "db-exec-3")?.state, "outcome_unknown");
  assert.equal(getDelegationRuntimeRun("runtime-user", "db-exec-3")?.errorCode, "operation_outcome_unknown");
  assert.equal(listDelegationRuntimeRuns("runtime-user").length, 2);
});
