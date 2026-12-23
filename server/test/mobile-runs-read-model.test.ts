import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { validateResponse } from "@sovrel/mobile-contracts";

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
  gatewayId: "gw:v1:runs-test",
  grantRevision: "1",
  grants: Object.freeze(["tasks.read", "transcripts.read", "services.open"]),
  grantScopes: Object.freeze([
    Object.freeze({
      capability: "tasks.read",
      resource: Object.freeze({ kind: "gateway", id: "gw:v1:runs-test" }),
      constraints: Object.freeze({}),
    }),
    Object.freeze({
      capability: "transcripts.read",
      resource: Object.freeze({ kind: "gateway", id: "gw:v1:runs-test" }),
      constraints: Object.freeze({}),
    }),
    Object.freeze({
      capability: "services.open",
      resource: Object.freeze({ kind: "service", id: "service-123456" }),
      constraints: Object.freeze({}),
    }),
  ]),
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
  clearFailure(): void;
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
    clearFailure() {
      failure = null;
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

test("session status aliases map to non-destructive Swarm states", async () => {
  const base = runsData().swarms[0]!;
  const fake = fakeSource(runsData({
    swarms: [
      { ...base, conversationId: gatewaySessionId("host-1", "agy", "completed"), sessionStatus: "completed" },
      { ...base, conversationId: gatewaySessionId("host-1", "agy", "failed"), sessionStatus: "failed" },
      { ...base, conversationId: gatewaySessionId("host-1", "agy", "unknown"), sessionStatus: "outcome-unknown" },
    ],
  }));
  const model = new GatewayMobileRunsReadModel({ source: fake.source, now: () => NOW });
  const snapshot = await model.readRunsSnapshot(AUTH, new AbortController().signal);
  const statusByNative = new Map(
    snapshot.swarms.map((entry) => [entry.conversationId, entry.sessionStatus]),
  );
  assert.equal(statusByNative.get(gatewaySessionId("host-1", "agy", "completed")), "idle");
  assert.equal(statusByNative.get(gatewaySessionId("host-1", "agy", "failed")), "error");
  assert.equal(statusByNative.get(gatewaySessionId("host-1", "agy", "unknown")), "unknown");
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

test("grant scopes, expiry and service resource ownership fail closed", async () => {
  const fake = fakeSource();
  const model = new GatewayMobileRunsReadModel({
    source: fake.source,
    now: () => NOW,
  });
  const taskId = task().id;
  const taskScoped = {
    ...AUTH,
    grants: ["tasks.read"],
    grantScopes: [{
      capability: "tasks.read",
      resource: { kind: "task", id: taskId },
      constraints: {},
    }],
  };
  const scoped = await model.readRunsSnapshot(taskScoped, new AbortController().signal);
  assert.deepEqual(scoped.tasks.map((entry) => entry.id), [taskId]);
  assert.equal(scoped.delegations.length, 0);
  assert.equal(scoped.swarms.length, 0);
  assert.equal(scoped.capabilities.delegations, "unsupported");
  assert.equal(scoped.capabilities.swarms, "unsupported");

  const expired = {
    ...AUTH,
    grants: ["tasks.read"],
    grantScopes: [{
      capability: "tasks.read",
      resource: { kind: "gateway", id: AUTH.gatewayId },
      constraints: { expiresAt: NOW },
    }],
  };
  await assert.rejects(
    model.readRunsSnapshot(expired, new AbortController().signal),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "forbidden",
  );
  await assert.rejects(
    model.readRunsSnapshot(
      {
        ...AUTH,
        grantScopes: [{
          capability: "tasks.read",
          resource: { kind: "gateway", id: "gw:v1:other" },
          constraints: {},
        }],
      },
      new AbortController().signal,
    ),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "forbidden",
  );

  const wrongService = {
    ...AUTH,
    grantScopes: AUTH.grantScopes.map((scope) =>
      scope.capability === "services.open"
        ? {
            ...scope,
            resource: { kind: "service" as const, id: "service-other" },
          }
        : scope,
    ),
  };
  const artifacts = await model.readRunArtifacts(
    { taskId, sessionId: SESSION_ID },
    wrongService,
    new AbortController().signal,
  );
  assert.equal(artifacts.services[0]?.state, "permission-denied");
  assert.equal("resource" in (artifacts.services[0] ?? {}), false);
});

test("stream cache keys isolate device, grant revision and scope; authorization changes invalidate old streams", async () => {
  const fake = fakeSource();
  let uuid = 0;
  const model = new GatewayMobileRunsReadModel({
    source: fake.source,
    now: () => NOW,
    randomUUID: () => {
      uuid += 1;
      return `11111111-1111-4111-8111-${String(uuid).padStart(12, "0")}`;
    },
  });
  const first = await model.readRunsSnapshot(AUTH, new AbortController().signal);
  const streamA = await model.openRunsStream(
    { topic: MOBILE_RUNS_OVERVIEW_TOPIC, pageLimit: 50 },
    AUTH,
    new AbortController().signal,
  );
  const firstCursor = { ...streamA.currentCursor() };
  const firstPage = streamA.snapshotPages()[0] as { tasks?: Array<{ title?: string }> };

  fake.setRuns(runsData({ tasks: [task({ title: "Second device only" })] }));
  const secondDevice = { ...AUTH, deviceId: "dev:v1:66666666-6666-4666-8666-666666666666" };
  const second = await model.readRunsSnapshot(secondDevice, new AbortController().signal);
  assert.notEqual(second.epoch, first.epoch);
  const pageAfter = streamA.snapshotPages()[0] as { tasks?: Array<{ title?: string }> };
  assert.equal(pageAfter.tasks?.[0]?.title, firstPage.tasks?.[0]?.title);
  assert.deepEqual(streamA.currentCursor(), firstCursor);

  const changed = await model.readRunsSnapshot(
    { ...AUTH, grantRevision: "2" },
    new AbortController().signal,
  );
  assert.notEqual(changed.epoch, first.epoch);
  assert.notEqual(
    streamA.resolveResume(firstCursor).kind,
    "replay_then_live",
    "a grant revision change must resync the old stream",
  );
  await assert.rejects(
    model.readRunsSnapshot(AUTH, new AbortController().signal),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "forbidden",
  );
});

test("poll failures degrade to an epoch resync and never return the old snapshot as live", async () => {
  const fake = fakeSource();
  let uuid = 0;
  const model = new GatewayMobileRunsReadModel({
    source: fake.source,
    now: () => NOW,
    refreshMs: 5,
    randomUUID: () => {
      uuid += 1;
      return `22222222-2222-4222-8222-${String(uuid).padStart(12, "0")}`;
    },
  });
  const stream = await model.openRunsStream(
    { topic: MOBILE_RUNS_OVERVIEW_TOPIC, pageLimit: 50 },
    AUTH,
    new AbortController().signal,
  );
  const before = { ...stream.currentCursor() };
  const unsubscribe = stream.subscribe(() => undefined);
  fake.failWith(new Error("poll unavailable"));
  const deadline = Date.now() + 250;
  while (
    Date.now() < deadline &&
    stream.resolveResume(before).kind === "replay_then_live"
  ) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  unsubscribe();
  assert.notEqual(stream.resolveResume(before).kind, "replay_then_live");
  await assert.rejects(
    model.readRunsSnapshot(AUTH, new AbortController().signal),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "upstream_failed",
  );
  fake.clearFailure();
  fake.setRuns(runsData({ tasks: [task({ title: "Recovered after poll failure" })] }));
  const recovered = await model.readRunsSnapshot(AUTH, new AbortController().signal);
  assert.notEqual(recovered.epoch, before.epoch);
  assert.equal(recovered.tasks[0]?.title, "Recovered after poll failure");
});

test("48 KiB clipping and member/card limits expose explicit truncation metadata", async () => {
  const largeTasks = Array.from({ length: 500 }, (_, index) =>
    task({
      id: `task:v1:turn:${String(index).padStart(4, "0")}`,
      nativeId: `turn-${index}`,
      title: `Task ${index} ${"x".repeat(180)}`,
      updatedAt: NOW - index,
    }),
  );
  const members = Array.from({ length: 70 }, (_, index) => ({
    name: `member-${index}`,
    role: "worker" as const,
    model: "model",
    state: "working" as const,
    workspaceMode: "share" as const,
  }));
  const largeSwarm = {
    conversationId: gatewaySessionId("host-1", "agy", "swarm-many-members"),
    sessionStatus: "running",
    title: "Large swarm",
    hostName: "Studio PC",
    workspaceLabel: "sovrel",
    activeCount: 70,
    waitingCount: 0,
    stoppedCount: 0,
    killedCount: 0,
    totalMembers: 70,
    boardHeadSeq: 1,
    planDone: 0,
    planTotal: 1,
    updatedAt: NOW,
    members,
  };
  const fake = fakeSource(runsData({
    tasks: [],
    delegations: [],
    swarms: [largeSwarm],
  }));
  const model = new GatewayMobileRunsReadModel({
    source: fake.source,
    now: () => NOW,
  });
  const memberCapped = await model.readRunsSnapshot(AUTH, new AbortController().signal);
  assert.equal(memberCapped.truncated, true);
  assert.equal(memberCapped.omitted.members, 6);

  fake.setRuns(runsData({
    tasks: largeTasks,
    delegations: [],
    swarms: [largeSwarm],
  }));
  const snapshot = await model.readRunsSnapshot(AUTH, new AbortController().signal);
  assert.equal(snapshot.truncated, true);
  assert.ok(snapshot.omitted.tasks > 0);
  assert.ok(snapshot.omitted.members >= 6);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot), "utf8") <= 48 * 1024);
  const snapshotEnvelope = {
    v: 1,
    type: "response",
    replyTo: "44444444-4444-4444-8444-444444444444",
    ok: true,
    result: snapshot,
  };
  assert.equal(validateResponse(snapshotEnvelope).ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshotEnvelope), "utf8") <= 64 * 1024);

  const manyChanges = Array.from({ length: 500 }, (_, index) => ({
    id: `change-${index}`,
    path: `src/file-${index}.ts`,
    status: "modified",
    additions: 1,
    deletions: 0,
    binary: false,
    truncated: false,
    patch: `@@ -1 +1 @@\n-old-${index}\n+new-${index}`,
  }));
  const manyArtifacts = Array.from({ length: 205 }, (_, index) => ({
    id: `artifact-${index}`,
    kind: "document",
    title: `a-${index}.txt`,
    mimeType: "text/plain",
    byteLength: 10,
    resource: `artifact:v1:DocumentToken${String(index).padStart(8, "0")}`,
    state: "ready",
    text: "x",
  }));
  const manyServices = Array.from({ length: 105 }, (_, index) => ({
    id: `service-${String(index).padStart(4, "0")}`,
    label: `Service ${index}`,
    hostLabel: "Studio PC",
    resource: `service:v1:ServiceToken${String(index).padStart(8, "0")}`,
    state: "confirmation-required",
    modes: ["host-browser"],
    embedSecurity: "unavailable",
  }));
  fake.setArtifacts({
    revision: 1,
    workspaceLabel: "sovrel",
    changes: manyChanges,
    artifacts: manyArtifacts,
    services: manyServices,
  });
  const artifacts = await model.readRunArtifacts(
    { taskId: task().id, sessionId: SESSION_ID },
    AUTH,
    new AbortController().signal,
  );
  assert.equal(artifacts.truncated, true);
  assert.ok(artifacts.omitted.changes > 0);
  assert.ok(artifacts.omitted.artifacts > 0);
  assert.ok(artifacts.omitted.services > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(artifacts), "utf8") <= 48 * 1024);
});

test("sensitive file names are redacted from paths, titles and patch metadata", async () => {
  const fake = fakeSource(runsData({
    tasks: [task({
      title:
        "Rotate .env.local, SECRETS.JSON, secrets\u001b[0m.json, " +
        "PRIVATE.KEY and certs/server.pem",
    })],
  }));
  fake.setArtifacts({
    revision: 2,
    workspaceLabel: "sovrel",
    changes: [
      {
        id: "env-local",
        path: "config/.env.local",
        patch: "+OPENAI_API_KEY=not-real",
      },
      { id: "bash-history", path: ".bash_history", patch: "+history" },
      { id: "secrets-json", path: "secrets.json", patch: "+secret" },
      { id: "secrets-upper", path: "SECRETS.JSON", patch: "+UPPERCASE" },
      {
        id: "secrets-ansi",
        path: "secrets\u001b[0m.json",
        patch: "+ANSI_OBFUSCATED",
      },
      { id: "pem", path: "certs/server.pem", patch: "+certificate" },
      { id: "key", path: "private.key", patch: "+private" },
      {
        id: "normal-code",
        path: "src/load.ts",
        patch:
          '+const a = "secrets.json";\n' +
          '+const b = "SECRETS.JSON";\n' +
          '+const c = "secrets\u001b[0m.json";\n' +
          '+const d = "PRIVATE.KEY";',
      },
    ],
    artifacts: [],
    services: [],
  });
  const model = new GatewayMobileRunsReadModel({
    source: fake.source,
    now: () => NOW,
  });
  const runs = await model.readRunsSnapshot(AUTH, new AbortController().signal);
  const artifacts = await model.readRunArtifacts(
    { taskId: task().id, sessionId: SESSION_ID },
    AUTH,
    new AbortController().signal,
  );
  for (const change of artifacts.changes.slice(0, 7)) {
    assert.equal(change.path, "[redacted path]");
    assert.equal(change.patch, null);
  }
  const normal = artifacts.changes[7];
  assert.equal(normal?.path, "src/load.ts");
  assert.equal(normal?.patch?.includes("secrets.json"), false);
  assert.equal(normal?.patch?.toLowerCase().includes("secrets.json"), false);
  assert.equal(normal?.patch?.toLowerCase().includes("private.key"), false);
  assert.equal(normal?.patch?.includes("\u001b"), false);
  assert.equal(normal?.patch?.includes("[redacted path]"), true);
  const serialized = JSON.stringify({ runs, artifacts });
  for (const sensitive of [
    ".env.local",
    ".bash_history",
    "secrets.json",
    "SECRETS.JSON",
    "server.pem",
    "private.key",
    "PRIVATE.KEY",
    "\u001b",
    "\\u001b",
  ]) {
    assert.equal(serialized.includes(sensitive), false, sensitive);
  }
  assert.equal(runs.tasks[0]?.title?.includes("[redacted path]"), true);
});

test("long emoji patches and inline text satisfy the real 16 KiB JSON string contract", async () => {
  const fake = fakeSource();
  fake.setArtifacts({
    revision: 3,
    workspaceLabel: "sovrel",
    changes: [{
      id: "emoji-patch",
      path: "src/emoji.ts",
      status: "modified",
      patch: `+${"😀".repeat(20_000)}`,
    }],
    artifacts: [{
      id: "emoji-doc",
      kind: "document",
      title: "emoji.txt",
      mimeType: "text/plain",
      byteLength: 10,
      resource: "artifact:v1:EmojiArtifactToken123",
      state: "ready",
      text: "😀".repeat(20_000),
    }],
    services: [],
  });
  const model = new GatewayMobileRunsReadModel({
    source: fake.source,
    now: () => NOW,
  });
  const artifacts = await model.readRunArtifacts(
    { taskId: task().id, sessionId: SESSION_ID },
    AUTH,
    new AbortController().signal,
  );
  assert.equal(artifacts.truncated, true);
  assert.equal(artifacts.changes[0]?.truncated, true);
  assert.ok((artifacts.changes[0]?.patch?.length ?? 0) < 16 * 1024);
  const document = artifacts.artifacts[0];
  assert.equal(document?.state, "ready");
  if (document?.state === "ready" && document.kind === "document") {
    assert.equal(document.textTruncated, true);
    assert.ok((document.text?.length ?? 0) < 16 * 1024);
  }
  const envelope = {
    v: 1,
    type: "response",
    replyTo: "33333333-3333-4333-8333-333333333333",
    ok: true,
    result: artifacts,
  };
  assert.equal(validateResponse(envelope).ok, true);
  const serialized = JSON.stringify(envelope);
  assert.equal(/[\ud800-\udfff]/.test(serialized.replace(/[\ud800-\udbff][\udc00-\udfff]/g, "")), false);
  assert.ok(Buffer.byteLength(serialized, "utf8") <= 64 * 1024);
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
