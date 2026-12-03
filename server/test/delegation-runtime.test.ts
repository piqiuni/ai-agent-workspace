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
  getHostRuntimeCapabilityEvidence,
  insertAgent,
  insertDelegation,
  insertDelegationDispatchIntent,
  insertHost,
  insertWorkspace,
  listDelegationRuntimeRuns,
  confirmDelegationDispatchIntent,
  cancelDelegation,
  recoverAbandonedDelegationRuntimeRuns,
  reserveDelegationRuntimeRun,
  revokeHostRuntimeCapabilityEvidence,
  saveHostRuntimeCapabilityEvidence,
  transitionDelegationRuntimeRun,
  updateHost,
} = await import("../src/db.js");
const {
  applyRuntimeEvent,
  assertUsableProviderAdapter,
  assertUsableProviderRuntimeCapabilities,
  boundRuntimeResult,
  canTransitionRuntime,
  DelegationRuntimeError,
  requestRuntimeCancellation,
  RUNTIME_RESULT_SERIALIZED_LIMIT,
  startRuntimeExecution,
  validateHostExecutorRequest,
} = await import("../src/delegationRuntime.js");
const { DelegationAdmissionError } = await import("../src/delegationAdmission.js");
const {
  publishCodexRuntimeCapabilityEvidence,
} = await import("../src/providerRuntimeCapabilityEvidence.js");
import {
  fixtureCapabilityMethods,
  fixtureRuntimeCapabilityEvidence,
} from "./provider-runtime-capability-fixture.js";

import type { DelegationRuntimeRun, DelegationRuntimeStore } from "../src/delegationRuntime.js";
import { seedRuntimeDbFixture } from "./runtime-db-fixture.js";

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-delegation-runtime-/);
  await rm(target, { recursive: true, force: true });
});

test("internal capability publisher binds observed methods to the persisted Host version", async () => {
  const userId = "publisher-user";
  createUser({ id: userId, username: userId, passwordHash: "fixture", role: "member" });
  const host = insertHost(userId, "publisher-host", { name: "publisher fixture", kind: "local" });
  const now = Date.now();
  const observation = {
    revision: "provider-runtime-observation-v1",
    protocolVersion: "codex-app-server.v2",
    adapterId: "codex-native-structured",
    adapterVersion: "fixture-v1",
    inventoryRevision: "codex-native-structured.v1",
    methods: fixtureCapabilityMethods({
      events: { presence: "missing", schema: "unknown", outcome: "unsupported" },
    }),
    observedAt: now,
  };
  const published = await publishCodexRuntimeCapabilityEvidence(userId, host, {
    ...observation,
  }, { now });
  assert.deepEqual(published.capabilities, {
    start: "supported", events: "unsupported", cancel: "supported", collect: "supported",
  });
  assert.deepEqual(getHostRuntimeCapabilityEvidence(userId, host.id, "codex"), published);
  assert.equal(getHostRuntimeCapabilityEvidence("other-user", host.id, "codex"), null);
  assert.throws(
    () => assertUsableProviderRuntimeCapabilities(
      published,
      { providerId: "codex", hostId: host.id, now },
    ),
    (error: unknown) =>
      error instanceof DelegationRuntimeError && error.code === "provider_adapter_unsupported",
  );
  updateHost(userId, host.id, { ...host.config, name: "updated fixture" });
  await assert.rejects(publishCodexRuntimeCapabilityEvidence(userId, host, {
    ...observation,
    observedAt: Date.now(),
  }, { now }), /outdated Host configuration/);
  assert.equal(getHostRuntimeCapabilityEvidence(userId, host.id, "codex"), null);
});

test("only complete adapter observations authorize; drift, unknown and disconnects fail closed", async () => {
  const userId = "capability-trust-user";
  createUser({ id: userId, username: userId, passwordHash: "fixture", role: "member" });
  const host = insertHost(userId, "capability-trust-host", { name: "trust host", kind: "local" });
  const now = Date.now();
  const observation = (methods = fixtureCapabilityMethods()) => ({
    revision: "provider-runtime-observation-v1",
    protocolVersion: "codex-app-server.v2",
    adapterId: "codex-native-structured",
    adapterVersion: "fixture-v1",
    inventoryRevision: "codex-native-structured.v1",
    methods,
    observedAt: now,
  });
  const reject = (evidence: unknown, code: string) =>
    assert.throws(
      () => assertUsableProviderRuntimeCapabilities(evidence, { providerId: "codex", hostId: host.id, now }),
      (error: unknown) =>
        error instanceof DelegationRuntimeError && error.code === code,
    );

  const drifted = await publishCodexRuntimeCapabilityEvidence(
    userId,
    host,
    observation(fixtureCapabilityMethods({
      events: { schema: "invalid", outcome: "unknown" },
    })),
    { now },
  );
  assert.equal(drifted.capabilities.events, "unknown");
  reject(drifted, "provider_adapter_unverified");
  reject({
    ...drifted,
    capabilities: {
      start: "supported", events: "supported", cancel: "supported", collect: "supported",
    },
  }, "provider_adapter_unverified");

  const protocolDrift = await publishCodexRuntimeCapabilityEvidence(userId, host, {
    ...observation(),
    protocolVersion: "codex-cli 0.120.0",
    observedAt: now + 1,
  }, { now: now + 1 });
  assert.equal(protocolDrift.capabilities.start, "unknown");
  reject(protocolDrift, "provider_adapter_unverified");

  const unknownTransport = await publishCodexRuntimeCapabilityEvidence(userId, {
    ...host,
    config: { ...host.config, kind: "agent" },
  }, { ...observation(), observedAt: now + 2 }, { now: now + 2 });
  assert.deepEqual(unknownTransport.capabilities, {
    start: "unknown", events: "unknown", cancel: "unknown", collect: "unknown",
  });
  reject(unknownTransport, "provider_adapter_unverified");

  const fixtureSource = fixtureRuntimeCapabilityEvidence({
    hostId: host.id,
    hostUpdatedAt: host.updatedAt,
    adapterVersion: "fixture-v1",
    observedAt: now + 3,
    source: "test-fixture",
  });
  assert.throws(
    () => saveHostRuntimeCapabilityEvidence(userId, fixtureSource, now + 3),
    /fresh host-reported runtime capability evidence is required/,
  );
  reject(fixtureSource, "provider_adapter_unverified");

  await publishCodexRuntimeCapabilityEvidence(userId, host, {
    ...observation(),
    observedAt: now + 4,
  }, { now: now + 4 });
  assert.equal(
    getHostRuntimeCapabilityEvidence(
      userId,
      host.id,
      "codex",
      now + 4 + 5 * 60_000 + 1,
    ),
    null,
  );
  assert.throws(
    () => assertUsableProviderRuntimeCapabilities(
      fixtureRuntimeCapabilityEvidence({
        hostId: host.id,
        hostUpdatedAt: host.updatedAt,
        adapterVersion: "fixture-v1",
        observedAt: now + 4,
      }),
      { providerId: "codex", hostId: host.id, now: now + 4 + 5 * 60_000 + 1 },
    ),
    (error: unknown) =>
      error instanceof DelegationRuntimeError && error.code === "provider_adapter_unverified",
  );

  revokeHostRuntimeCapabilityEvidence(userId, host.id, now + 5);
  assert.equal(getHostRuntimeCapabilityEvidence(userId, host.id, "codex", now + 5), null);
  assert.throws(
    () => saveHostRuntimeCapabilityEvidence(userId, fixtureRuntimeCapabilityEvidence({
      hostId: host.id,
      hostUpdatedAt: host.updatedAt,
      adapterVersion: "fixture-v1",
      observedAt: now + 4,
    }), now + 5),
    /predates the last Host disconnect/,
  );
});

test("runtime reservation rejects Host capability evidence invalidated after it was read", () => {
  createUser({
    id: "runtime-evidence-user",
    username: "runtime-evidence-owner",
    passwordHash: "fixture",
    role: "member",
  });
  const host = insertHost("runtime-evidence-user", "runtime-evidence-host", {
    name: "runtime evidence fixture",
    kind: "local",
  });
  const observedAt = Date.now();
  const evidence = fixtureRuntimeCapabilityEvidence({
    hostId: host.id,
    hostUpdatedAt: host.updatedAt,
    adapterVersion: "fixture-v1",
    observedAt,
  });
  saveHostRuntimeCapabilityEvidence("runtime-evidence-user", evidence, observedAt);
  assert.deepEqual(
    getHostRuntimeCapabilityEvidence("runtime-evidence-user", host.id, "codex", observedAt),
    evidence,
  );
  const newerEvidence = { ...evidence, observedAt: observedAt + 10 };
  saveHostRuntimeCapabilityEvidence("runtime-evidence-user", newerEvidence, observedAt + 10);
  assert.throws(
    () => saveHostRuntimeCapabilityEvidence(
      "runtime-evidence-user",
      { ...evidence, observedAt: observedAt + 5 },
      observedAt + 10,
    ),
    /older runtime capability evidence/,
  );
  assert.deepEqual(
    getHostRuntimeCapabilityEvidence("runtime-evidence-user", host.id, "codex", observedAt + 10),
    newerEvidence,
  );

  const updatedHost = updateHost("runtime-evidence-user", host.id, {
    ...host.config,
    name: "updated runtime evidence fixture",
  });
  assert.ok(updatedHost);
  assert.ok(updatedHost.updatedAt > host.updatedAt);
  assert.equal(getHostRuntimeCapabilityEvidence("runtime-evidence-user", host.id, "codex"), null);
  assert.throws(
    () => saveHostRuntimeCapabilityEvidence("runtime-evidence-user", evidence),
    /outdated Host configuration/,
  );
  const currentEvidence = {
    ...evidence,
    hostUpdatedAt: updatedHost.updatedAt,
    observedAt: Date.now(),
  };
  saveHostRuntimeCapabilityEvidence("runtime-evidence-user", currentEvidence);
  assert.deepEqual(
    getHostRuntimeCapabilityEvidence("runtime-evidence-user", host.id, "codex"),
    currentEvidence,
  );
  assert.throws(
    () => reserveDelegationRuntimeRun({
      executionId: "runtime-evidence-stale",
      userId: "runtime-evidence-user",
      delegationId: "missing-plan",
      providerId: "codex",
      hostId: host.id,
      workspaceId: "missing-workspace",
      adapterVersion: evidence.adapterVersion,
      capabilityEvidence: evidence,
      now: observedAt,
    }),
    (cause: unknown) =>
      cause instanceof DelegationRuntimeError
      && cause.code === "provider_adapter_unverified",
  );
  assert.deepEqual(listDelegationRuntimeRuns("runtime-evidence-user"), []);
});

test("concurrent runtime reservations enforce workspace, Host, and global limits", async () => {
  const userId = "runtime-capacity-user";
  createUser({ id: userId, username: "runtime-capacity-owner", passwordHash: "fixture", role: "member" });
  const agent = insertAgent(userId, "runtime-capacity-agent", "capacity source", "token-hash-capacity");
  const host1 = insertHost(userId, "runtime-capacity-host-1", { name: "capacity host 1", kind: "local" });
  const host2 = insertHost(userId, "runtime-capacity-host-2", { name: "capacity host 2", kind: "local" });
  const workspace = (id: string, hostId: string) => insertWorkspace({
    id,
    userId,
    projectId: null,
    hostId,
    cwd: path.join(temp, id),
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const workspaces = [
    workspace("runtime-capacity-w1a", host1.id),
    workspace("runtime-capacity-w1b", host1.id),
    workspace("runtime-capacity-w1c", host1.id),
    workspace("runtime-capacity-w2a", host2.id),
    workspace("runtime-capacity-w2b", host2.id),
    workspace("runtime-capacity-w2c", host2.id),
  ];
  const observedAt = Date.now();
  const evidenceFor = (host: ReturnType<typeof insertHost>) =>
    fixtureRuntimeCapabilityEvidence({
      hostId: host.id,
      hostUpdatedAt: host.updatedAt,
      adapterVersion: "fixture-v1",
      observedAt,
    });
  const evidence1 = evidenceFor(host1);
  const evidence2 = evidenceFor(host2);
  saveHostRuntimeCapabilityEvidence(userId, evidence1, observedAt);
  saveHostRuntimeCapabilityEvidence(userId, evidence2, observedAt);

  const addConfirmedPlan = (id: string, targetWorkspaceId: string, hostId: string) => {
    insertDelegation({
      id,
      userId,
      sourceAgentId: agent.id,
      sourceAgentName: agent.name,
      targetProviderId: "codex",
      targetHostId: hostId,
      targetWorkspaceId,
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
    insertDelegationDispatchIntent({
      delegationId: id,
      userId,
      status: "queued_for_confirmation",
      blockers: [],
    });
    assert.ok(confirmDelegationDispatchIntent(userId, id));
  };
  const planIds = [
    ["capacity-w1a-1", workspaces[0]!, host1.id],
    ["capacity-w1a-2", workspaces[0]!, host1.id],
    ["capacity-w1b", workspaces[1]!, host1.id],
    ["capacity-w1c", workspaces[2]!, host1.id],
    ["capacity-w2a", workspaces[3]!, host2.id],
    ["capacity-w2b", workspaces[4]!, host2.id],
    ["capacity-w2c", workspaces[5]!, host2.id],
  ] as const;
  for (const [id, workspaceRow, hostId] of planIds) {
    addConfirmedPlan(id, workspaceRow.id, hostId);
  }

  const attempt = (id: string, targetWorkspaceId: string, hostId: string, evidence: typeof evidence1) =>
    Promise.resolve().then(() => {
      try {
        return reserveDelegationRuntimeRun({
          executionId: `exec-${id}`,
          userId,
          delegationId: id,
          providerId: "codex",
          hostId,
          workspaceId: targetWorkspaceId,
          adapterVersion: evidence.adapterVersion,
          capabilityEvidence: evidence,
        });
      } catch (cause) {
        return cause;
      }
    });

  const sameWorkspace = await Promise.all([
    attempt("capacity-w1a-1", workspaces[0]!.id, host1.id, evidence1),
    attempt("capacity-w1a-2", workspaces[0]!.id, host1.id, evidence1),
  ]);
  assert.equal(sameWorkspace.filter((result) => result && !(result instanceof Error)).length, 1);
  assert.equal(
    sameWorkspace.find((result) => result instanceof DelegationAdmissionError)?.reason,
    "workspace_capacity",
  );

  const hostLimit = await Promise.all([
    attempt("capacity-w1b", workspaces[1]!.id, host1.id, evidence1),
    attempt("capacity-w1c", workspaces[2]!.id, host1.id, evidence1),
  ]);
  assert.equal(hostLimit.filter((result) => result && !(result instanceof Error)).length, 1);
  assert.equal(
    hostLimit.find((result) => result instanceof DelegationAdmissionError)?.reason,
    "host_capacity",
  );

  const globalLimit = await Promise.all([
    attempt("capacity-w2a", workspaces[3]!.id, host2.id, evidence2),
    attempt("capacity-w2b", workspaces[4]!.id, host2.id, evidence2),
    attempt("capacity-w2c", workspaces[5]!.id, host2.id, evidence2),
  ]);
  assert.equal(globalLimit.filter((result) => result && !(result instanceof Error)).length, 2);
  assert.equal(
    globalLimit.find((result) => result instanceof DelegationAdmissionError)?.reason,
    "global_capacity",
  );
  for (const run of listDelegationRuntimeRuns(userId)) {
    if (!["queued", "dispatching", "running", "cancel_requested"].includes(run.state)) continue;
    transitionDelegationRuntimeRun({
      userId,
      executionId: run.executionId,
      expectedRevision: run.revision,
      expectedStates: [run.state],
      nextState: "canceled",
      patch: { endedAt: Date.now() },
    });
  }
});

test("plan cancellation and runtime reservation cannot both win", async () => {
  const userId = "runtime-cancel-race-user";
  createUser({ id: userId, username: "runtime-cancel-race-owner", passwordHash: "fixture", role: "member" });
  const agent = insertAgent(userId, "runtime-cancel-race-agent", "cancel source", "token-hash-cancel");
  const host = insertHost(userId, "runtime-cancel-race-host", { name: "cancel host", kind: "local" });
  const workspace = insertWorkspace({
    id: "runtime-cancel-race-workspace",
    userId,
    projectId: null,
    hostId: host.id,
    cwd: temp,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const observedAt = Date.now();
  const evidence = fixtureRuntimeCapabilityEvidence({
    hostId: host.id,
    hostUpdatedAt: host.updatedAt,
    adapterVersion: "fixture-v1",
    observedAt,
  });
  saveHostRuntimeCapabilityEvidence(userId, evidence, observedAt);
  const delegationId = "runtime-cancel-race-plan";
  insertDelegation({
    id: delegationId,
    userId,
    sourceAgentId: agent.id,
    sourceAgentName: agent.name,
    targetProviderId: "codex",
    targetHostId: host.id,
    targetWorkspaceId: workspace.id,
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
  insertDelegationDispatchIntent({
    delegationId,
    userId,
    status: "queued_for_confirmation",
    blockers: [],
  });
  assert.ok(confirmDelegationDispatchIntent(userId, delegationId));

  const [reservation, cancellation] = await Promise.all([
    Promise.resolve().then(() => reserveDelegationRuntimeRun({
      executionId: "runtime-cancel-race-execution",
      userId,
      delegationId,
      providerId: "codex",
      hostId: host.id,
      workspaceId: workspace.id,
      adapterVersion: evidence.adapterVersion,
      capabilityEvidence: evidence,
    })),
    Promise.resolve().then(() => cancelDelegation(userId, delegationId)),
  ]);
  assert.equal(reservation !== null && cancellation !== null, false);
  if (reservation) {
    assert.equal(cancellation, null);
    transitionDelegationRuntimeRun({
      userId,
      executionId: reservation.executionId,
      expectedRevision: reservation.revision,
      expectedStates: ["queued"],
      nextState: "canceled",
      patch: { endedAt: Date.now() },
    });
  } else {
    assert.equal(cancellation?.status, "canceled");
  }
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
      capabilityEvidence: input.capabilityEvidence ?? null,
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

test("accepted start with an invalid run ID settles the latest cancel state as unknown", async () => {
  const store = new MemoryRuntimeStore();
  const start = deferred<{ accepted: true; nativeRunId: string } | {
    accepted: false;
    code: string;
    message: string;
  }>();
  const fake = fakeAdapter({ start: () => start.promise });
  const starting = startRuntimeExecution(
    store,
    fake.adapter,
    runtimeInput("exec-invalid-start-cancel"),
    100,
  );

  const requested = await requestRuntimeCancellation(
    store,
    fake.adapter,
    "runtime-user",
    "exec-invalid-start-cancel",
    200,
  );
  assert.equal(requested.state, "cancel_requested");
  start.resolve({ accepted: true, nativeRunId: "bad\u0000run-id" });

  const unknown = await starting;
  assert.equal(unknown.state, "outcome_unknown");
  assert.equal(unknown.errorCode, "adapter_start_invalid_run_id");
  assert.equal(unknown.nativeRunId, null);
  assert.equal(fake.counters.cancel, 0);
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
  insertAgent("runtime-user", "runtime-agent", "runtime source", "token-hash-cas");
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
  seedRuntimeDbFixture(db, {
    executionId: "db-exec-1",
    userId: "runtime-user",
    delegationId: "runtime-delegation",
    providerId: "codex",
    hostId: "runtime-host",
    workspaceId: "runtime-workspace",
    adapterVersion: "0.0.1",
  });
  const created = getDelegationRuntimeRun("runtime-user", "db-exec-1");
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

  seedRuntimeDbFixture(db, {
    executionId: "db-exec-2",
    userId: "runtime-user",
    delegationId: "runtime-delegation",
    providerId: "codex",
    hostId: "runtime-host",
    workspaceId: "runtime-workspace",
    adapterVersion: "0.0.1",
  });
  assert.equal(
    getDelegationRuntimeRun("runtime-user", "db-exec-2")?.state,
    "queued",
  );

  seedRuntimeDbFixture(db, {
    executionId: "db-exec-3",
    userId: "runtime-user",
    delegationId: "runtime-delegation-2",
    providerId: "codex",
    hostId: "runtime-host",
    workspaceId: "runtime-workspace",
    adapterVersion: "0.0.1",
  });
  const queued = getDelegationRuntimeRun("runtime-user", "db-exec-3");
  assert.equal(queued?.state, "queued");

  const recovered = recoverAbandonedDelegationRuntimeRuns(50);
  assert.equal(recovered, 2);
  assert.equal(getDelegationRuntimeRun("runtime-user", "db-exec-1")?.state, "outcome_unknown");
  assert.equal(getDelegationRuntimeRun("runtime-user", "db-exec-3")?.state, "outcome_unknown");
  assert.equal(getDelegationRuntimeRun("runtime-user", "db-exec-3")?.errorCode, "operation_outcome_unknown");
  assert.equal(listDelegationRuntimeRuns("runtime-user").length, 3);
});
