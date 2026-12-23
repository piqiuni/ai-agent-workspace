import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  conversationIdentityKey,
  type ConversationId,
} from "../src/contracts.js";
import { MobileProtocolRegistry } from "../src/mobile/protocol/capabilities.js";
import { MobileProtocolError } from "../src/mobile/protocol/errors.js";
import { gatewaySessionId } from "../src/mobile/protocol/sessionProjection.js";
import { registerMobileRunsReadModel } from "../src/mobile/runs/adapter.js";
import {
  GatewayMobileRunsReadModel,
  MOBILE_RUNS_OVERVIEW_TOPIC,
  MOBILE_RUNS_STREAM_ID,
} from "../src/mobile/runs/readModel.js";
import type {
  MobileRunsSource,
  MobileRunsSourceArtifacts,
  MobileRunsSourceData,
} from "../src/mobile/runs/types.js";
import { taskIdFor, type TaskItem } from "../src/taskProjection.js";
import type { GatewayNoiseEngine, GatewayNoiseHandshake } from "../src/mobile/gateway/noiseTransport.js";
import { createProductionMobileGatewayRuntime } from "../src/mobile/gateway/startup.js";

const NOW = 1_798_120_000_000;
const USER_ID = "runs-route-user";
const AUTH = Object.freeze({
  userId: USER_ID,
  deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
  grantRevision: "1",
  grants: Object.freeze(["tasks.read", "transcripts.read"]),
});
const SESSION_ID = gatewaySessionId("host-1", "codex", "thread-1");

const unusedNoiseEngine: GatewayNoiseEngine = {
  async startResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("not_used_in_runs_startup_test");
  },
};

function conversationKey(): ConversationId {
  return conversationIdentityKey({
    providerId: "codex",
    hostId: "host-1",
    nativeId: "thread-1",
  });
}

function task(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: taskIdFor("turn", ["host-1", "thread-1", "turn-1"]),
    kind: "turn",
    state: "running",
    availability: "reachable",
    provider: "codex",
    hostId: "host-1",
    hostName: "Studio PC",
    conversationId: conversationKey(),
    nativeId: "turn-1",
    updatedAt: NOW,
    source: "turn_activity",
    sourceFreshness: "live",
    title: "Fix /home/alice/private with sk-proj-1234567890",
    allowedActions: [{
      id: "cancel_delegation_runtime",
      method: "POST",
      path: "/api/delegations/x/runtime/y/cancel",
    }],
    ...overrides,
  };
}

function runsData(overrides: Partial<MobileRunsSourceData> = {}): MobileRunsSourceData {
  return {
    tasks: [task()],
    delegations: [{
      id: "delegation-1",
      title: "api_key=supersecret",
      sourceAgentName: "Lead",
      targetProvider: "codex",
      targetHostId: "host-1",
      targetHostName: "Studio PC",
      targetWorkspaceLabel: "sovrel",
      permission: "workspace",
      planState: "planned",
      queueState: "active",
      executionState: "running",
      executionId: "execution-1",
      round: null,
      summaryStatus: "not_generated",
      summaryText: null,
      changedFileCount: 2,
      testCount: 1,
      blockedByDependencies: 0,
      updatedAt: NOW - 1_000,
    }],
    swarms: [{
      conversationId: gatewaySessionId("host-1", "agy", "swarm-1"),
      sessionStatus: "running",
      title: "Swarm",
      hostName: "Studio PC",
      workspaceLabel: "sovrel",
      activeCount: 1,
      waitingCount: 1,
      stoppedCount: 0,
      killedCount: 0,
      totalMembers: 2,
      boardHeadSeq: 4,
      planDone: 1,
      planTotal: 2,
      updatedAt: NOW - 2_000,
      members: [{
        name: "worker",
        role: "worker",
        model: "model",
        state: "working",
        workspaceMode: "branch",
      }],
    }],
    ...overrides,
  };
}

function artifactsData(): MobileRunsSourceArtifacts {
  const largePatch = `+${"x".repeat(100_000)}`;
  return {
    revision: 9,
    workspaceLabel: "/home/alice/sovrel",
    changes: [
      {
        id: "outside",
        path: "/home/alice/private/secret.ts",
        status: "modified",
        additions: 2,
        deletions: 0,
        binary: false,
        truncated: false,
        patch: "+sk-proj-1234567890",
      },
      {
        id: "dotenv",
        path: "../../.env",
        status: "modified",
        additions: 1,
        deletions: 0,
        binary: false,
        truncated: false,
        patch: "+TOKEN=supersecret",
      },
      {
        id: "large",
        path: "src/large.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        binary: false,
        truncated: false,
        patch: largePatch,
      },
      {
        id: "binary",
        path: "assets/logo.png",
        status: "added",
        additions: 0,
        deletions: 0,
        binary: true,
        truncated: false,
        patch: null,
      },
    ],
    artifacts: [
      {
        id: "image",
        kind: "image",
        title: "preview.png",
        mimeType: "image/png",
        byteLength: 50_000_000,
        resource: "artifact:v1:SecureToken123456",
        state: "ready",
        width: 100,
        height: 80,
      },
      {
        id: "expired",
        kind: "image",
        title: "expired.png",
        state: "expired",
      },
      {
        id: "out-of-scope",
        kind: "document",
        title: "secret.txt",
        mimeType: "text/plain",
        byteLength: 10,
        resource: "file:///C:/Users/alice/secret.txt",
        state: "ready",
      },
      {
        id: "denied",
        kind: "video",
        title: "private.mp4",
        state: "permission-denied",
      },
      {
        id: "large-document",
        kind: "document",
        title: "notes.txt",
        mimeType: "text/plain",
        byteLength: 40_000,
        resource: "artifact:v1:LargeDocument12345",
        state: "ready",
        text: "n".repeat(40_000),
      },
    ],
    services: [
      {
        id: "service-123456",
        label: "Vite preview",
        hostLabel: "Studio PC",
        resource: "service:v1:ServiceToken12345",
        state: "confirmation-required",
        modes: ["host-browser"],
        embedSecurity: "unavailable",
        originLabel: "secret.internal.invalid",
      },
    ],
  };
}

function fakeSource(initial = runsData()): {
  readonly source: MobileRunsSource;
  setRuns(value: MobileRunsSourceData): void;
  setArtifacts(value: MobileRunsSourceArtifacts): void;
  failWith(error: Error): void;
} {
  let runs = initial;
  let artifacts = artifactsData();
  let failure: Error | null = null;
  return {
    source: {
      async readRuns(_userId, _grants, signal) {
        signal.throwIfAborted();
        if (failure) throw failure;
        return runs;
      },
      async readArtifacts(_userId, _input, _grants, signal) {
        signal.throwIfAborted();
        if (failure) throw failure;
        return artifacts;
      },
    },
    setRuns(value) {
      runs = value;
    },
    setArtifacts(value) {
      artifacts = value;
    },
    failWith(error) {
      failure = error;
    },
  };
}

test("runs snapshot projects Task Center semantics, redaction and fail-closed actions", async () => {
  const fake = fakeSource();
  const model = new GatewayMobileRunsReadModel({
    source: fake.source,
    now: () => NOW,
    refreshMs: 0,
  });
  const snapshot = await model.readRunsSnapshot(AUTH, new AbortController().signal);
  assert.equal(snapshot.sequence, 1);
  assert.equal(snapshot.capturedAt, NOW);
  assert.equal(snapshot.capabilities.tasks, "supported");
  assert.equal(snapshot.capabilities.delegations, "supported");
  assert.equal(snapshot.capabilities.swarms, "supported");
  assert.equal(snapshot.capabilities.cancelDelegation, "unsupported");
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(snapshot.tasks[0]?.conversationId, SESSION_ID);
  assert.deepEqual(snapshot.tasks[0]?.allowedActions, []);
  assert.equal(JSON.stringify(snapshot).includes("/home/alice"), false);
  assert.equal(JSON.stringify(snapshot).includes("sk-proj-"), false);
  assert.equal(JSON.stringify(snapshot).includes("supersecret"), false);
  assert.equal(snapshot.delegations[0]?.allowedActions.length, 0);
  assert.equal(snapshot.swarms[0]?.members.length, 1);
});

test("artifact snapshot redacts paths/secrets, bounds large patches and keeps explicit failure states", async () => {
  const fake = fakeSource();
  const model = new GatewayMobileRunsReadModel({
    source: fake.source,
    now: () => NOW,
  });
  const snapshot = await model.readRunArtifacts(
    { taskId: task().id, sessionId: SESSION_ID },
    AUTH,
    new AbortController().signal,
  );
  assert.equal(snapshot.sessionId, SESSION_ID);
  assert.equal(snapshot.workspaceLabel, "[redacted-path]");
  assert.equal(snapshot.changes[0]?.path, "[redacted path]");
  assert.equal(snapshot.changes[0]?.patch, null);
  assert.ok((snapshot.changes[0]?.additions ?? 0) >= 1);
  assert.equal(snapshot.changes[1]?.path, "[redacted path]");
  assert.equal(snapshot.changes[2]?.truncated, true);
  assert.ok(Buffer.byteLength(snapshot.changes[2]?.patch ?? "", "utf8") <= 32 * 1024);
  assert.equal(snapshot.changes[3]?.binary, true);
  assert.equal(snapshot.changes[3]?.patch, null);
  const image = snapshot.artifacts.find((entry) => entry.id === "image");
  assert.equal(image?.state, "ready");
  assert.equal(snapshot.artifacts.find((entry) => entry.id === "expired")?.state, "expired");
  const outside = snapshot.artifacts.find((entry) => entry.id === "out-of-scope");
  assert.equal(outside?.state, "permission-denied");
  assert.equal("resource" in (outside ?? {}), false);
  assert.equal(snapshot.artifacts.find((entry) => entry.id === "denied")?.state, "permission-denied");
  const largeDocument = snapshot.artifacts.find(
    (entry) => entry.id === "large-document",
  );
  if (largeDocument?.state === "ready") {
    assert.equal(largeDocument.textTruncated, true);
    assert.ok(Buffer.byteLength(largeDocument.text ?? "", "utf8") <= 32 * 1024);
  } else {
    assert.fail("large document should remain a ready truncated artifact");
  }
  assert.equal(snapshot.services[0]?.originLabel, undefined);
  assert.equal(snapshot.services[0]?.resource, "service:v1:ServiceToken12345");
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes("/home/alice"), false);
  assert.equal(serialized.includes("sk-proj-"), false);
  assert.equal(serialized.includes("TOKEN=supersecret"), false);
  assert.equal(serialized.includes("file:///"), false);
  assert.equal(serialized.includes("secret.internal.invalid"), false);
  assert.ok(Buffer.byteLength(serialized, "utf8") <= 48 * 1024);
});

test("runs stream replays ordered upserts and resets on removals", async () => {
  const fake = fakeSource();
  let uuid = 0;
  const model = new GatewayMobileRunsReadModel({
    source: fake.source,
    now: () => NOW,
    refreshMs: 0,
    randomUUID: () => {
      uuid += 1;
      return `00000000-0000-4000-8000-${String(uuid).padStart(12, "0")}`;
    },
  });
  const first = await model.readRunsSnapshot(AUTH, new AbortController().signal);
  fake.setRuns(runsData({
    tasks: [
      task({ title: "Updated title", updatedAt: NOW + 1_000 }),
      task({
        id: taskIdFor("turn", ["host-1", "thread-1", "turn-2"]),
        nativeId: "turn-2",
        title: "Second",
        updatedAt: NOW + 2_000,
      }),
    ],
  }));
  const second = await model.readRunsSnapshot(AUTH, new AbortController().signal);
  assert.equal(second.sequence, 3);
  assert.equal(second.epoch, first.epoch);
  const stream = await model.openRunsStream(
    { topic: MOBILE_RUNS_OVERVIEW_TOPIC, pageLimit: 50 },
    AUTH,
    new AbortController().signal,
  );
  const resumed = stream.resolveResume({
    streamId: MOBILE_RUNS_STREAM_ID,
    epoch: first.epoch,
    seq: 1,
  });
  assert.equal(resumed.kind, "replay_then_live");
  if (resumed.kind === "replay_then_live") {
    assert.equal(resumed.events.length, 2);
    assert.equal(
      (resumed.events[0]?.delta as { type?: string }).type,
      "runs.task.upsert",
    );
    assert.equal(resumed.events[1]?.cursor.seq, 3);
  }

  fake.setRuns(runsData({ tasks: [], delegations: [], swarms: [] }));
  const removed = await model.readRunsSnapshot(AUTH, new AbortController().signal);
  assert.notEqual(removed.epoch, first.epoch);
  assert.equal(removed.sequence, 1);
  assert.equal(removed.tasks.length, 0);
});

test("runs model fails closed on invalid auth, aborts and source errors", async () => {
  const fake = fakeSource();
  const model = new GatewayMobileRunsReadModel({ source: fake.source });
  await assert.rejects(
    model.readRunsSnapshot({ ...AUTH, userId: "" }, new AbortController().signal),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "unauthenticated",
  );
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    model.readRunsSnapshot(AUTH, aborted.signal),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "deadline_exceeded",
  );
  await assert.rejects(
    model.readRunArtifacts(
      { taskId: task().id, sessionId: SESSION_ID },
      { ...AUTH, grants: ["tasks.read"] },
      new AbortController().signal,
    ),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "forbidden",
  );
  fake.failWith(new Error("database unavailable"));
  await assert.rejects(
    model.readRunsSnapshot(AUTH, new AbortController().signal),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "upstream_failed",
  );
});

test("core.runs registration advertises only task-authorized read methods and production supplies a real model", async () => {
  const model = new GatewayMobileRunsReadModel({ source: fakeSource().source });
  const registry = new MobileProtocolRegistry();
  registerMobileRunsReadModel(registry, model);
  const allowed = registry.resolve(AUTH);
  const runs = allowed.capabilities.find((capability) => capability.id === "core.runs");
  assert.equal(runs?.support, "supported");
  assert.deepEqual(
    runs?.methods.map((method) => [method.name, method.safety]),
    [
      ["runs.artifacts", "read"],
      ["runs.follow", "stream"],
      ["runs.snapshot", "read"],
    ],
  );
  const denied = registry.resolve({ ...AUTH, grants: ["sessions.read"] });
  assert.equal(denied.methods.has("runs.snapshot"), false);
  const taskOnly = registry.resolve({ ...AUTH, grants: ["tasks.read"] });
  assert.equal(taskOnly.methods.has("runs.snapshot"), true);
  assert.equal(taskOnly.methods.has("runs.artifacts"), false);
  const artifactsMethod = allowed.methods.get("runs.artifacts");
  assert.equal(artifactsMethod?.registration.safety, "read");
  const artifactsResult = await (
    artifactsMethod!.registration.handler as (
      params: Record<string, unknown>,
      context: {
        auth: typeof AUTH;
        requestId: string;
        method: string;
        signal: AbortSignal;
        now: number;
      },
    ) => Promise<unknown>
  )(
    { taskId: task().id, sessionId: SESSION_ID },
    {
      auth: AUTH,
      requestId: "11111111-1111-4111-8111-111111111111",
      method: "runs.artifacts",
      signal: new AbortController().signal,
      now: NOW,
    },
  );
  assert.equal((artifactsResult as { sessionId?: string }).sessionId, SESSION_ID);

  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: Buffer.alloc(32, 0x43),
    gatewayVersion: "0.1.73-test",
    enabled: false,
    noiseEngine: unusedNoiseEngine,
  });
  try {
    const resolved = runtime.registry.resolve(AUTH);
    const capability = resolved.capabilities.find((entry) => entry.id === "core.runs");
    assert.deepEqual(
      capability?.methods.map((method) => method.name),
      ["runs.artifacts", "runs.follow", "runs.snapshot"],
    );
  } finally {
    await runtime.close();
    database.close();
  }
});
