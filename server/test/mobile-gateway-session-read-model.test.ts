import assert from "node:assert/strict";
import test from "node:test";
import {
  validateResponse,
  validateStreamEvent,
  type ProtocolMessage,
  type Response,
  type StreamEvent,
  type SuccessResponse,
} from "@sovrel/mobile-contracts";

import { MobileProtocolRegistry } from "../src/mobile/protocol/capabilities.js";
import { createMobileProtocolConnection } from "../src/mobile/protocol/connection.js";
import { MobileProtocolError } from "../src/mobile/protocol/errors.js";
import { GatewayMobileSessionReadModel } from "../src/mobile/protocol/gatewaySessionReadModel.js";
import type { GatewayMobileSessionSource } from "../src/mobile/protocol/gatewaySessionSource.js";
import { LocalGatewaySessionFixture } from "../src/mobile/protocol/fixtures/localGatewaySessionSource.js";
import { InMemoryOperationLedger } from "../src/mobile/protocol/operationLedger.js";
import {
  registerMobileSessionReadModel,
  type MobileSessionTranscriptItem,
} from "../src/mobile/protocol/sessionAdapter.js";
import {
  createGatewayMobileSessionSource,
  GatewaySessionSourceError,
} from "../src/mobile/protocol/gatewaySessionSource.js";
import { discoverIndexedSessions } from "../src/sessionIndex.js";
import {
  gatewaySessionId,
  MOBILE_WORK_MAX_ATTENTION,
  MOBILE_WORK_MAX_HOSTS,
  MOBILE_WORK_MAX_SESSIONS,
  MOBILE_WORK_MAX_WORKSPACES,
  MOBILE_WORK_SNAPSHOT_MAX_BYTES,
  projectGatewayWorkSnapshot,
  type GatewayWorkSourceData,
} from "../src/mobile/protocol/sessionProjection.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";
import type { TranscriptTurn } from "../src/sessions/types.js";

const NOW = 1_800_000_000_000;
const AUTH: MobileAuthContext = {
  userId: "user-local-fixture",
  deviceId: "dev:v1:local-fixture",
  grantRevision: "1",
  grants: ["sessions.read", "transcripts.read"],
};

function textTurn(index: number, text: string): TranscriptTurn {
  return {
    id: `turn-${index}`,
    status: "completed",
    startedAt: NOW - (300 - index) * 1_000,
    completedAt: NOW - (300 - index) * 1_000 + 500,
    durationMs: 500,
    items: [{
      id: `item-${index}`,
      type: index % 2 === 0 ? "userMessage" : "agentMessage",
      text,
      media: [],
      raw: null,
    }],
    error: null,
  };
}

function fixtureData(): GatewayWorkSourceData {
  return {
    hosts: [{
      id: "host-local",
      name: "Studio PC",
      status: "online",
    }],
    workspaces: [
      {
        id: "workspace-main",
        hostId: "host-local",
        name: "sovrel",
        kind: "checkout",
        branch: "main",
      },
      {
        id: "workspace-tree",
        hostId: "host-local",
        name: "tree-448",
        kind: "worktree",
        branch: "feat/issue-448",
      },
    ],
    sessions: [
      {
        hostId: "host-local",
        workspaceId: "workspace-main",
        provider: "codex",
        nativeId: "native-codex-1",
        title: "Fix C:\\Users\\alice\\repo token=secret-token",
        model: "gpt-test",
        status: "running",
        updatedAt: NOW - 30_000,
        unread: true,
      },
      {
        hostId: "host-local",
        workspaceId: "workspace-main",
        provider: "claude-code",
        nativeId: "native-claude-1",
        title: "Review /home/alice/private/plan.md Bearer raw-bearer",
        model: "claude-test",
        status: "waiting",
        updatedAt: NOW - 60_000,
      },
      {
        hostId: "host-local",
        workspaceId: "workspace-tree",
        provider: "agy",
        nativeId: "native-agy-1",
        title: "Worktree task",
        model: "agy-test",
        status: "idle",
        updatedAt: NOW - 120_000,
      },
    ],
    attention: [{
      id: "attn-local-1",
      hostId: "host-local",
      workspaceId: "workspace-main",
      sessionId: gatewaySessionId("host-local", "claude-code", "native-claude-1"),
      kind: "approval",
      createdAt: NOW - 10_000,
    }],
  };
}

function fixtureTranscript(): TranscriptTurn[] {
  return Array.from({ length: 240 }, (_, index) =>
    textTurn(
      index + 1,
      index === 239
        ? "Read /Users/alice/private/notes.txt with Bearer raw-bearer and sk-abcdef123456"
        : `Message ${index + 1}`,
    ),
  );
}

function transcriptText(item: MobileSessionTranscriptItem): string {
  return item.kind === "message" &&
    item.blocks[0]?.kind === "text"
    ? item.blocks[0].text
    : "";
}

function fixture(options: { readonly maxReplayEvents?: number } = {}) {
  const data = fixtureData();
  const codexId = gatewaySessionId("host-local", "codex", "native-codex-1");
  const source = new LocalGatewaySessionFixture({
    work: data,
    transcripts: { [codexId]: fixtureTranscript() },
  });
  const model = new GatewayMobileSessionReadModel({
    source,
    now: () => NOW,
    workRefreshMs: 0,
    transcriptRefreshMs: 0,
    streamLimits: {
      ...(options.maxReplayEvents ? { maxReplayEvents: options.maxReplayEvents } : {}),
    },
  });
  return { data, codexId, source, model };
}

test("real Gateway projection returns authoritative redacted hosts, workspaces, sessions and attention", async () => {
  const { model, codexId } = fixture();
  const snapshot = await model.readWorkSnapshot(AUTH, new AbortController().signal);
  assert.equal(snapshot.streamId, "work.overview");
  assert.equal(snapshot.seq, 1);
  assert.equal(snapshot.hosts.length, 1);
  assert.equal(snapshot.hosts[0]?.name, "Studio PC");
  assert.deepEqual(
    snapshot.hosts[0]?.workspaces.map((workspace) => [workspace.name, workspace.kind]),
    [
      ["sovrel", "workspace"],
      ["tree-448", "worktree"],
    ],
  );
  const codex = snapshot.hosts[0]?.workspaces[0]?.sessions.find((session) => session.id === codexId);
  assert.equal(codex?.provider, "codex");
  assert.equal(codex?.status, "running");
  assert.equal(codex?.unread, true);
  assert.match(codex?.title ?? "", /\[redacted-path\]/);
  assert.doesNotMatch(JSON.stringify(snapshot), /Users\\alice|home\/alice|secret-token|raw-bearer/);
  assert.equal(snapshot.attention[0]?.kind, "approval");
  assert.deepEqual(snapshot.attention[0]?.allowedActions, []);
  assert.match(snapshot.attention[0]?.workspaceLabel ?? "", /Studio PC · sovrel/);
});

test("projection caps hosts, workspaces, sessions, attention and response bytes", () => {
  const hosts = Array.from({ length: MOBILE_WORK_MAX_HOSTS + 25 }, (_, index) => ({
    id: `host-${index}`,
    name: `Host ${index} ${"x".repeat(200)}`,
    status: "online",
  }));
  const workspaces = Array.from({ length: MOBILE_WORK_MAX_WORKSPACES + 25 }, (_, index) => ({
    id: `workspace-${index}`,
    hostId: hosts[index % hosts.length]!.id,
    name: `Workspace ${index} ${"y".repeat(200)}`,
    kind: "checkout" as const,
  }));
  const sessions = Array.from({ length: MOBILE_WORK_MAX_SESSIONS + 50 }, (_, index) => ({
    hostId: hosts[index % hosts.length]!.id,
    workspaceId: workspaces[index % workspaces.length]!.id,
    provider: "codex" as const,
    nativeId: `native-${index}`,
    title: `Session ${index} ${"z".repeat(2_000)}`,
    model: `model-${index}`,
    status: "running",
    updatedAt: NOW - index,
  }));
  const attention = Array.from({ length: MOBILE_WORK_MAX_ATTENTION + 20 }, (_, index) => ({
    id: `attention-${index}`,
    hostId: hosts[0]!.id,
    kind: "unknown" as const,
    createdAt: NOW,
  }));
  const projected = projectGatewayWorkSnapshot(
    { hosts, workspaces, sessions, attention },
    NOW,
  );
  assert.ok(projected.hosts.length > 0);
  assert.ok(projected.hosts.length <= MOBILE_WORK_MAX_HOSTS);
  assert.ok(projected.hosts.reduce((total, host) => total + host.workspaces.length, 0) <= MOBILE_WORK_MAX_WORKSPACES);
  const projectedSessions = projected.hosts.reduce(
    (total, host) => total + host.workspaces.reduce(
      (hostTotal, workspace) => hostTotal + workspace.sessions.length,
      0,
    ),
    0,
  );
  assert.ok(projectedSessions <= MOBILE_WORK_MAX_SESSIONS);
  assert.ok(projected.attention.length <= MOBILE_WORK_MAX_ATTENTION);
  assert.ok(Buffer.byteLength(JSON.stringify(projected), "utf8") <= MOBILE_WORK_SNAPSHOT_MAX_BYTES);
});

test("work and transcript cursors replay deltas, reject gaps and resync on epoch or buffer loss", async () => {
  const { model, data, source, codexId } = fixture({ maxReplayEvents: 1 });
  const signal = new AbortController().signal;
  const first = await model.readWorkSnapshot(AUTH, signal);
  const initialCursor = { streamId: first.streamId, epoch: first.epoch, seq: first.seq };

  const changed = structuredClone(data);
  changed.sessions[0] = { ...changed.sessions[0]!, title: "Updated local title" };
  source.replaceWork(changed);
  const second = await model.readWorkSnapshot(AUTH, signal);
  assert.equal(second.seq, 2);
  const workStream = await model.openWorkStream(
    { topic: "work.overview", fromCursor: initialCursor },
    AUTH,
    signal,
  );
  const replay = workStream.resolveResume(initialCursor);
  assert.equal(replay.kind, "replay_then_live");
  if (replay.kind === "replay_then_live") {
    assert.equal(replay.events.length, 1);
    assert.equal((replay.events[0]?.delta as { type?: string }).type, "session.upsert");
  }
  assert.deepEqual(
    workStream.resolveResume({ ...initialCursor, seq: 99 }),
    { kind: "resync", reason: "cursor_ahead", nextCursor: workStream.currentCursor() },
  );
  assert.equal(
    workStream.resolveResume({ ...initialCursor, epoch: "old-epoch" }).kind,
    "resync",
  );

  const changedAgain = structuredClone(changed);
  changedAgain.sessions[0] = { ...changedAgain.sessions[0]!, title: "Updated again" };
  source.replaceWork(changedAgain);
  await model.readWorkSnapshot(AUTH, signal);
  const overflow = workStream.resolveResume(initialCursor);
  assert.equal(overflow.kind, "resync");
  if (overflow.kind === "resync") assert.equal(overflow.reason, "buffer_overrun");

  const transcript = await model.readTranscriptSnapshot({ sessionId: codexId }, AUTH, signal);
  assert.equal(transcript.items.length, 80);
  assert.ok(transcript.olderPageToken);
  assert.doesNotMatch(JSON.stringify(transcript), /Users\/alice|raw-bearer|sk-abcdef/);
  const transcriptStream = await model.openTranscriptStream(
    {
      topic: "session.transcript",
      target: { kind: "session", id: codexId },
      fromCursor: transcript.cursor,
    },
    AUTH,
    signal,
  );
  const original = fixtureTranscript();
  original.push(textTurn(241, "Fresh live item"));
  source.replaceTranscript(codexId, original);
  const next = await model.readTranscriptSnapshot({ sessionId: codexId }, AUTH, signal);
  assert.equal(next.cursor.seq, transcript.cursor.seq + 1);
  const delta = transcriptStream.resolveResume(transcript.cursor);
  assert.equal(delta.kind, "replay_then_live");
  if (delta.kind === "replay_then_live") {
    assert.equal(delta.events.length, 1);
    assert.deepEqual((delta.events[0]?.delta as { kind?: string }).kind, "item.upsert");
    assert.equal(
      (delta.events[0]?.delta as { beforeItemId?: unknown }).beforeItemId,
      null,
    );
  }
});

test("transcript stream diffs only the subscribed window and carries insertion ordering", async () => {
  const { model, source, codexId } = fixture();
  const signal = new AbortController().signal;
  const first = await model.readTranscriptSnapshot({ sessionId: codexId }, AUTH, signal);
  const original = fixtureTranscript();
  const appended = [...original, textTurn(241, "Fresh tail")];
  source.replaceTranscript(codexId, appended);
  const second = await model.readTranscriptSnapshot({ sessionId: codexId }, AUTH, signal);
  const stream = await model.openTranscriptStream(
    {
      topic: "session.transcript",
      target: { kind: "session", id: codexId },
      fromCursor: first.cursor,
    },
    AUTH,
    signal,
  );
  const appendReplay = stream.resolveResume(first.cursor);
  assert.equal(appendReplay.kind, "replay_then_live");
  if (appendReplay.kind !== "replay_then_live") return;
  assert.equal(appendReplay.events.length, 1);
  assert.equal(
    (appendReplay.events[0]?.delta as { beforeItemId?: unknown }).beforeItemId,
    null,
  );

  const inserted = [...appended];
  inserted.splice(inserted.length - 1, 0, textTurn(242, "Inserted before tail"));
  source.replaceTranscript(codexId, inserted);
  const third = await model.readTranscriptSnapshot({ sessionId: codexId }, AUTH, signal);
  const insertReplay = stream.resolveResume(second.cursor);
  assert.equal(insertReplay.kind, "replay_then_live");
  if (insertReplay.kind !== "replay_then_live") return;
  assert.equal(insertReplay.events.length, 1);
  assert.equal(
    insertReplay.events.some((entry) => (entry.delta as { kind?: string }).kind === "item.remove"),
    false,
  );
  const insertedDelta = insertReplay.events[0]?.delta as {
    kind: string;
    item: MobileSessionTranscriptItem;
    beforeItemId: string | null;
  };
  assert.equal(insertedDelta.beforeItemId, third.items.at(-1)?.id);
});

test("501-turn history tokens survive append without skips or duplicates and expire on missing anchors", async () => {
  const data = fixtureData();
  const codexId = gatewaySessionId("host-local", "codex", "native-codex-1");
  const turns = Array.from({ length: 501 }, (_, index) =>
    textTurn(index + 1, `Message ${index + 1}`),
  );
  const source = new LocalGatewaySessionFixture({
    work: data,
    transcripts: { [codexId]: turns },
  });
  const model = new GatewayMobileSessionReadModel({
    source,
    now: () => NOW,
    transcriptRefreshMs: 0,
  });
  const signal = new AbortController().signal;
  const initial = await model.readTranscriptSnapshot({ sessionId: codexId }, AUTH, signal);
  assert.equal(transcriptText(initial.items[0]!), "Message 422");
  assert.equal(transcriptText(initial.items.at(-1)!), "Message 501");
  assert.ok(initial.olderPageToken);

  const appended = [...turns, textTurn(502, "Message 502")];
  source.replaceTranscript(codexId, appended);
  await model.readTranscriptSnapshot({ sessionId: codexId }, AUTH, signal);

  const page = await model.readTranscriptHistory(
    { sessionId: codexId, pageToken: initial.olderPageToken! },
    AUTH,
    signal,
  );
  assert.equal(transcriptText(page.items[0]!), "Message 342");
  assert.equal(transcriptText(page.items.at(-1)!), "Message 421");
  const initialIds = new Set(initial.items.map((item) => item.id));
  assert.equal(page.items.some((item) => initialIds.has(item.id)), false);
  const repeated = await model.readTranscriptHistory(
    { sessionId: codexId, pageToken: initial.olderPageToken! },
    AUTH,
    signal,
  );
  assert.deepEqual(
    repeated.items.map((item) => item.id),
    page.items.map((item) => item.id),
  );
  assert.ok(page.olderPageToken);
  const nextPage = await model.readTranscriptHistory(
    { sessionId: codexId, pageToken: page.olderPageToken! },
    AUTH,
    signal,
  );
  assert.equal(transcriptText(nextPage.items[0]!), "Message 262");
  assert.equal(transcriptText(nextPage.items.at(-1)!), "Message 341");
  assert.equal(
    nextPage.items.some((item) => page.items.some((prior) => prior.id === item.id)),
    false,
  );

  source.replaceTranscript(
    codexId,
    appended.filter((_turn, index) => index + 1 !== 422),
  );
  await model.readTranscriptSnapshot({ sessionId: codexId }, AUTH, signal);
  await assert.rejects(
    model.readTranscriptHistory(
      { sessionId: codexId, pageToken: initial.olderPageToken! },
      AUTH,
      signal,
    ),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "page_token_expired",
  );

  source.replaceTranscript(
    codexId,
    Array.from({ length: 500 }, (_, index) =>
      textTurn(1_000 + index, `Reset A ${index}`),
    ),
  );
  const reset = await model.readTranscriptSnapshot({ sessionId: codexId }, AUTH, signal);
  assert.ok(reset.olderPageToken);
  source.replaceTranscript(
    codexId,
    Array.from({ length: 500 }, (_, index) =>
      textTurn(2_000 + index, `Reset B ${index}`),
    ),
  );
  await model.readTranscriptSnapshot({ sessionId: codexId }, AUTH, signal);
  await assert.rejects(
    model.readTranscriptHistory(
      { sessionId: codexId, pageToken: reset.olderPageToken! },
      AUTH,
      signal,
    ),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "page_token_expired",
  );
});

test("non-authoritative discovery warnings surface as unavailable instead of empty work", async () => {
  const host = {
    id: "host-1",
    userId: AUTH.userId,
    config: { name: "Local", kind: "local" as const },
    createdAt: NOW,
    updatedAt: NOW,
  };
  const workspace = {
    id: "workspace-1",
    userId: AUTH.userId,
    projectId: null,
    hostId: host.id,
    cwd: "/Users/example/repo",
    branch: "main",
    kind: "checkout" as const,
    parentWorkspaceId: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const warningsSource = createGatewayMobileSessionSource({
    listHosts: () => [host],
    listWorkspaces: () => [workspace],
    listProjects: () => [],
    discoverIndexedSessions: async () => ({
      sessions: [],
      warnings: [{
        hostId: host.id,
        provider: "codex",
        message: "Host is disconnected",
      }],
    }),
  });
  await assert.rejects(
    warningsSource.listWork(AUTH.userId, new AbortController().signal),
    (error: unknown) =>
      error instanceof GatewaySessionSourceError && error.code === "unavailable",
  );

  const emptySource = createGatewayMobileSessionSource({
    listHosts: () => [host],
    listWorkspaces: () => [workspace],
    listProjects: () => [],
    discoverIndexedSessions: async () => ({ sessions: [], warnings: [] }),
  });
  const empty = await emptySource.listWork(AUTH.userId, new AbortController().signal);
  assert.equal(empty.hosts.length, 1);
  assert.equal(empty.workspaces.length, 1);
  assert.equal(empty.sessions.length, 0);
});

test("session source forwards authoritative fresh discovery for action checks", async () => {
  const host = {
    id: "host-fresh",
    userId: AUTH.userId,
    config: { name: "Local", kind: "local" as const },
    createdAt: NOW,
    updatedAt: NOW,
  };
  const workspace = {
    id: "workspace-fresh",
    userId: AUTH.userId,
    projectId: null,
    hostId: host.id,
    cwd: "/data/fresh/repo",
    branch: "main",
    kind: "checkout" as const,
    parentWorkspaceId: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const freshFlags: Array<boolean | undefined> = [];
  const source = createGatewayMobileSessionSource({
    listHosts: () => [host],
    listWorkspaces: () => [workspace],
    listProjects: () => [],
    discoverIndexedSessions: async (_userId, filters) => {
      freshFlags.push(filters.fresh);
      return { sessions: [], warnings: [] };
    },
  });
  await source.listWork(AUTH.userId, new AbortController().signal, { fresh: true });
  await source.listWork(AUTH.userId, new AbortController().signal);
  assert.deepEqual(freshFlags, [true, false]);
});

test("non-cooperative discovery is bounded by the request AbortSignal", async () => {
  const host = {
    id: "host-1",
    userId: AUTH.userId,
    config: { name: "Local", kind: "local" as const },
    createdAt: NOW,
    updatedAt: NOW,
  };
  const workspace = {
    id: "workspace-1",
    userId: AUTH.userId,
    projectId: null,
    hostId: host.id,
    cwd: "/data/example/repo",
    branch: "main",
    kind: "checkout" as const,
    parentWorkspaceId: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  let started = false;
  const source = createGatewayMobileSessionSource({
    listHosts: () => [host],
    listWorkspaces: () => [workspace],
    listProjects: () => [],
    discoverIndexedSessions: (() => {
      started = true;
      return new Promise(() => undefined);
    }) as never,
  });
  const abort = new AbortController();
  const pending = source.listWork(AUTH.userId, abort.signal);
  for (let index = 0; index < 100 && !started; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(started, true);
  abort.abort(new Error("discovery cancelled"));
  await assert.rejects(pending, /discovery cancelled|abort/);

  const preAborted = new AbortController();
  preAborted.abort(new Error("filters cancelled"));
  await assert.rejects(
    discoverIndexedSessions(AUTH.userId, {
      providers: ["codex"],
      hosts: [],
      workspaces: [],
      query: "",
      archiveFilter: "0",
      statusFilter: "",
      projectFilter: "",
      limit: 10,
      signal: preAborted.signal,
    }),
    /filters cancelled|abort/,
  );
});

test("transcript history pages are bounded, opaque and expire safely", async () => {
  const { model, codexId } = fixture();
  const signal = new AbortController().signal;
  const snapshot = await model.readTranscriptSnapshot({ sessionId: codexId }, AUTH, signal);
  assert.equal(snapshot.items.length, 80);
  assert.ok(snapshot.olderPageToken);
  const page1 = await model.readTranscriptHistory(
    { sessionId: codexId, pageToken: snapshot.olderPageToken! },
    AUTH,
    signal,
  );
  assert.equal(page1.items.length, 80);
  assert.ok(page1.olderPageToken);
  const page2 = await model.readTranscriptHistory(
    { sessionId: codexId, pageToken: page1.olderPageToken! },
    AUTH,
    signal,
  );
  assert.equal(page2.items.length, 80);
  assert.equal(page2.olderPageToken, null);
  await assert.rejects(
    model.readTranscriptHistory({ sessionId: codexId, pageToken: "not-a-token" }, AUTH, signal),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "page_token_expired",
  );
  await assert.rejects(
    model.readTranscriptSnapshot({ sessionId: "sess:v1:missing" }, AUTH, signal),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "not_found",
  );
});

test("session list pagination and query use the same authoritative projection", async () => {
  const { model, codexId } = fixture();
  const signal = new AbortController().signal;
  const page1 = await model.listSessions({ limit: 2 }, AUTH, signal);
  assert.equal(page1.sessions.length, 2);
  assert.ok(page1.nextPageToken);
  const page2 = await model.listSessions(
    { limit: 2, cursor: page1.nextPageToken },
    AUTH,
    signal,
  );
  assert.equal(page2.sessions.length, 1);
  assert.equal(page2.nextPageToken, undefined);
  const filtered = await model.listSessions({ limit: 10, query: "worktree" }, AUTH, signal);
  assert.equal(filtered.sessions.length, 1);
  assert.equal(filtered.sessions[0]?.provider, "agy");
  assert.equal(page1.sessions[0]?.id, codexId);
});

test("protocol registration advertises work and transcript methods only with their grants", () => {
  const { model } = fixture();
  const registry = new MobileProtocolRegistry();
  registerMobileSessionReadModel(registry, model);
  const full = registry.resolve(AUTH);
  assert.deepEqual(
    full.capabilities
      .find((capability) => capability.id === "core.sessions")
      ?.methods.map((method) => `${method.name}:${method.safety}`),
    [
      "sessions.follow:stream",
      "sessions.history:read",
      "sessions.list:read",
      "sessions.snapshot:read",
      "sessions.work.follow:stream",
      "sessions.work.snapshot:read",
    ],
  );
  const sessionsOnly = registry.resolve({ ...AUTH, grants: ["sessions.read"] });
  assert.deepEqual(
    sessionsOnly.capabilities
      .find((capability) => capability.id === "core.sessions")
      ?.methods.map((method) => method.name),
    ["sessions.list", "sessions.work.follow", "sessions.work.snapshot"],
  );
});

test("source failures are redacted and fail closed without leaking upstream text", async () => {
  const source: GatewayMobileSessionSource = {
    async listWork() {
      throw new Error("open C:\\Users\\alice\\secret token=raw-token failed");
    },
    async readTranscript() {
      throw new Error("open /home/alice/secret failed");
    },
  };
  const model = new GatewayMobileSessionReadModel({ source, now: () => NOW });
  await assert.rejects(
    model.readWorkSnapshot(AUTH, new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof MobileProtocolError);
      assert.equal(error.code, "upstream_failed");
      assert.equal(error.detail, undefined);
      assert.doesNotMatch(error.message, /alice|secret|token/i);
      return true;
    },
  );
});

test("registered handlers serve work snapshot and follow over a protocol connection", async () => {
  const { model, codexId } = fixture();
  const registry = new MobileProtocolRegistry();
  registerMobileSessionReadModel(registry, model);
  const messages: ProtocolMessage[] = [];
  let uuid = 0;
  const nextUuid = (): string => {
    uuid += 1;
    return `00000000-0000-4000-8000-${uuid.toString(16).padStart(12, "0")}`;
  };
  const connection = createMobileProtocolConnection({
    enabled: true,
    send: (message) => {
      messages.push(message);
    },
    auth: AUTH,
    gatewayVersion: "0.1.73-test",
    registry,
    operationLedger: new InMemoryOperationLedger({ now: () => NOW }),
    now: () => NOW,
    randomUUID: nextUuid,
  });
  await connection.receive({
    v: 1,
    type: "hello",
    clientRequestId: nextUuid(),
    protocolVersions: [1],
    client: { platform: "ios", appVersion: "1.0.0" },
  });
  const request = async (method: string, params: Record<string, unknown>) => {
    const requestId = nextUuid();
    await connection.receive({
      v: 1,
      type: "request",
      requestId,
      method,
      params,
    });
    const response = [...messages].reverse().find(
      (message): message is Response =>
        message.type === "response" && message.replyTo === requestId,
    );
    assert.ok(response, `missing response for ${method}`);
    assert.equal(validateResponse(response).ok, true);
    assert.equal(response.ok, true);
    return (response as SuccessResponse).result as Record<string, unknown>;
  };

  const snapshot = await request("sessions.work.snapshot", {});
  assert.deepEqual(
    Object.keys(snapshot).sort(),
    ["attention", "epoch", "hosts", "seq", "streamId"],
  );
  const subscribeResult = await request("sessions.work.follow", {
    topic: "work.overview",
    fromCursor: {
      streamId: snapshot.streamId,
      epoch: snapshot.epoch,
      seq: snapshot.seq,
    },
  });
  assert.equal(subscribeResult.mode, "replay_then_live");
  await connection.flush();
  const transcript = await request("sessions.snapshot", { sessionId: codexId });
  assert.deepEqual(
    Object.keys(transcript).sort(),
    ["cursor", "items", "olderPageToken", "sessionId"],
  );
  assert.equal((transcript.items as unknown[]).length, 80);
  await connection.close("test_complete");

  const stream = messages.find(
    (message): message is StreamEvent =>
      message.type === "stream" && message.subscriptionId === subscribeResult.subscriptionId,
  );
  assert.ok(stream);
  assert.equal(validateStreamEvent(stream).ok, true);
});
