import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-btw-603-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "data");
process.env.CODEX_HUB_SECRET = "btw-603-test-secret";

const db = await import("../src/db.js");
const { db: coreDb } = await import("../src/db/core.js");
const { ensureModelGatewaySchema } = await import("../src/db/modelGatewaySchema.js");
const { ensureModelGatewayChatSchema } = await import("../src/modelGateway/chat/schema.js");
const { SqliteModelEndpointRepository } = await import("../src/db/modelGatewayRepository.js");
const { DEFAULT_MODEL_ENDPOINT_TIMEOUTS } = await import("../src/modelGateway/types.js");
const { conversationIdentityKey } = await import("../src/contracts.js");
const {
  closeConversationSideChat,
  createConversationSideChat,
  interruptSideChat,
  sendSideChatMessage,
  subscribeSideChatStream,
} = await import("../src/conversationSideChats.js");
const { BUILTIN_SLASH_COMMANDS } = await import("../src/slashCommands.js");
const {
  backfillLegacyProvenance,
  getSessionProvenance,
  recordSovrelSessionTouch,
} = await import("../src/sessions/provenance.js");
const { collectRecapWindow } = await import("../src/recap/collector.js");
const {
  activeLocalClaudeTurns,
  closeAllLocalClaudeResumeTurns,
} = await import("../src/providers/claude/localResume.js");
const { activeContextSessionCount } = await import("../src/sideChats/contextRunner.js");

ensureModelGatewaySchema(coreDb);
ensureModelGatewayChatSchema(coreDb);

const userA = db.createUser({
  id: "btw-user-a",
  username: "btw-user-a",
  passwordHash: "hash",
  role: "member",
});
const userB = db.createUser({
  id: "btw-user-b",
  username: "btw-user-b",
  passwordHash: "hash",
  role: "member",
});

const host = db.insertHost(userA.id, "btw-codex-host", {
  name: "BTW Codex Host",
  kind: "ws",
  wsUrl: "ws://127.0.0.1:1",
  enabled: true,
});
const workspace = db.insertWorkspace({
  id: "btw-ws",
  userId: userA.id,
  projectId: null,
  hostId: host.id,
  cwd: "/workspace/btw",
  branch: null,
  kind: "checkout",
  parentWorkspaceId: null,
});
db.savePathMapping({
  userId: userA.id,
  hostId: host.id,
  workspaceId: workspace.id,
  localRoot: null,
  hostRoot: "/workspace/btw",
  state: "verified",
  platform: "posix",
  caseSensitivity: "sensitive",
  homePath: "/home/tester",
  verifiedAt: Date.now(),
  errorCode: null,
  error: null,
});

const epRepo = new SqliteModelEndpointRepository(coreDb);
const nowMs = Date.now();
epRepo.insertEndpoint(
  {
    id: "btw-ep-a",
    userId: userA.id,
    schemaVersion: "model-endpoint-v1",
    displayName: "Local Test Endpoint",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    networkClass: "loopback",
    authMode: "none",
    enabled: true,
    revision: 1,
    credentialRevision: null,
    models: [
      {
        modelId: "test-mini",
        source: "manual",
        capabilities: { streaming: "supported", toolCalling: "unsupported" },
      },
    ],
    timeouts: { ...DEFAULT_MODEL_ENDPOINT_TIMEOUTS },
    createdAt: nowMs,
    updatedAt: nowMs,
  },
  null,
);

function createFakeConnection(overrides: {
  turns?: Array<Record<string, unknown>>;
  forkId?: string;
} = {}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const listeners = new Set<(event: unknown) => void>();
  const connection = {
    connected: true,
    subscribe(listener: (event: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event: unknown) {
      for (const listener of listeners) listener(event);
    },
    async request(method: string, params: Record<string, unknown>) {
      calls.push({ method, params });
      if (method === "command/exec") {
        return { exitCode: 0, stdout: "SOVREL_COMMAND_RUNNER_OK\n", stderr: "" };
      }
      if (method === "thread/turns/list") {
        return { data: overrides.turns ?? [{ id: "t-done", status: "completed" }] };
      }
      if (method === "thread/fork") {
        return {
          thread: {
            id: overrides.forkId ?? "btw-fork-thread",
            name: "Side fork",
            cwd: "/workspace/btw",
            status: "idle",
            updatedAt: Date.now(),
          },
        };
      }
      if (method === "turn/start") {
        return { turn: { id: "btw-turn-1" } };
      }
      if (method === "turn/interrupt") return { ok: true };
      if (method === "thread/delete") return {};
      throw new Error(`unexpected RPC ${method}`);
    },
  } as unknown as ReturnType<typeof import("../src/hub.js").connectionFor> & {
    emit: (event: unknown) => void;
  };
  return { calls, connection };
}

test("slashCommands registers /btw as builtin across all providers", () => {
  for (const provider of ["codex", "claude-code", "agy"] as const) {
    const entry = BUILTIN_SLASH_COMMANDS[provider].find((cmd) => cmd.name === "btw");
    assert.ok(entry, `missing /btw for ${provider}`);
    assert.equal(entry.argumentHint, "<question>");
  }
});

test("Codex /btw dispatches thread/fork and atomic turn/start on the same connection and streams", async () => {
  const { calls, connection } = createFakeConnection({ forkId: "codex-side-1" });
  const parentId = conversationIdentityKey({
    providerId: "codex",
    hostId: host.id,
    nativeId: "codex-parent-1",
  });
  const created = await createConversationSideChat(
    userA.id,
    {
      parentConversationId: parentId,
      workspaceId: workspace.id,
      storage: "ephemeral",
      mode: "auto",
      initialMessage: "Explain this diff quickly",
    },
    { connection, now: Date.now() },
  );

  assert.equal(created.sideChat.forkKind, "native");
  assert.equal(created.sideChat.executionMode, "native");
  assert.equal(created.sideChat.permission, "readonly");
  assert.equal(calls.filter((c) => c.method === "thread/fork").length, 1);
  assert.equal(calls.filter((c) => c.method === "turn/start").length, 1);
  const startCall = calls.find((c) => c.method === "turn/start")!;
  assert.equal(startCall.params.threadId, "codex-side-1");

  const provenance = getSessionProvenance(userA.id, {
    provider: "codex",
    hostId: host.id,
    nativeId: "codex-side-1",
  });
  assert.equal(provenance?.sourceKind, "side_chat");

  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const unsub = subscribeSideChatStream(userA.id, created.sideChat.id, (event, data) => {
    events.push({ event, data: (data ?? {}) as Record<string, unknown> });
  });
  connection.emit({
    method: "item/agentMessage/delta",
    params: { threadId: "codex-side-1", delta: "It fixes " },
  });
  connection.emit({
    method: "item/agentMessage/delta",
    params: { threadId: "codex-side-1", delta: "the race." },
  });
  connection.emit({
    method: "turn/completed",
    params: { threadId: "codex-side-1", turnId: "btw-turn-1" },
  });
  unsub();

  assert.equal(events.some((e) => e.event === "meta" && e.data.executionMode === "native"), true);
  assert.equal(
    events.filter((e) => e.event === "assistant_delta").map((e) => String(e.data.delta)).join(""),
    "It fixes the race.",
  );

  await sendSideChatMessage(userA.id, created.sideChat.id, "Follow-up?", null, { connection });
  assert.equal(calls.filter((c) => c.method === "turn/start").length, 2);

  await assert.rejects(
    () => sendSideChatMessage(userB.id, created.sideChat.id, "Intrusion", null, { connection }),
    (err: unknown) => err instanceof Error && (err as { status?: number }).status === 404,
  );

  await closeConversationSideChat(userA.id, created.sideChat.id, { connection });
  assert.equal(calls.some((c) => c.method === "thread/delete" && c.params.threadId === "codex-side-1"), true);
});

test("Codex running parent with no completed turn falls back honestly to Layer 2 with redaction", async () => {
  const { connection } = createFakeConnection({
    turns: [{ id: "running-only", status: "inProgress" }],
  });
  const capturedPrompts: string[] = [];
  const parentId = conversationIdentityKey({
    providerId: "codex",
    hostId: host.id,
    nativeId: "codex-parent-running",
  });
  const fakeReader = {
    async listSessions() {
      return { sessions: [], warnings: [], truncated: false };
    },
    async readSession() {
      return {
        hostId: host.id,
        sessionId: "codex-parent-running",
        nativeId: "codex-parent-running",
        provider: "codex" as const,
        backend: "codex-rpc" as const,
        title: "Running parent",
        preview: null,
        status: "running" as const,
        cwd: "btw",
        updatedAt: Date.now(),
        createdAt: Date.now(),
        readOnly: true,
        turns: [
          {
            id: "t1",
            status: "running",
            startedAt: Date.now(),
            completedAt: null,
            durationMs: null,
            timestampApproximate: false,
            error: null,
            items: [
              {
                type: "userMessage",
                role: "user" as const,
                text: "Use secret api_key=sk-1234567890abcdefghijklmnop",
              },
            ],
          },
        ],
        warnings: [],
        truncated: false,
        hasOlder: false,
        redacted: true,
      };
    },
  };

  const created = await createConversationSideChat(
    userA.id,
    {
      parentConversationId: parentId,
      workspaceId: workspace.id,
      mode: "auto",
      storage: "ephemeral",
      initialMessage: "What is happening?",
    },
    {
      connection,
      transcriptReader: fakeReader,
      async *streamChatFn(request) {
        capturedPrompts.push(request.messages.map((m) => String(m.content)).join("\n"));
        yield { type: "text_delta", text: "Snapshot answer." };
        yield { type: "finish", finishReason: "stop" };
      },
    },
  );

  assert.equal(created.sideChat.forkKind, "context");
  assert.equal(created.sideChat.executionMode, "context_direct_model");
  assert.equal(created.sideChat.fallbackReason, "parent_busy");

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(capturedPrompts.length, 1);
  assert.doesNotMatch(capturedPrompts[0]!, /sk-1234567890/);
  assert.match(capturedPrompts[0]!, /\[REDACTED/);

  const persisted = db.getConversationSideChat(userA.id, created.sideChat.id);
  assert.equal(persisted?.forkKind, "context");
  assert.equal(persisted?.executionMode, "context_direct_model");
  assert.equal(persisted?.fallbackReason, "parent_busy");

  const interrupted = await interruptSideChat(userA.id, created.sideChat.id);
  assert.equal(typeof interrupted.ok, "boolean");

  await closeConversationSideChat(userA.id, created.sideChat.id);
  assert.equal(activeContextSessionCount(), 0);
});

test("Running local Claude parent falls back to Layer 2 without blocking parent turn", async () => {
  const claudeHome = path.join(tempRoot, "claude-home");
  const parentNative = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  fs.mkdirSync(path.join(claudeHome, "projects", "demo"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHome, "projects", "demo", `${parentNative}.jsonl`),
    JSON.stringify({
      type: "user",
      cwd: "/workspace/btw",
      message: { role: "user", content: [{ type: "text", text: "Parent running task" }] },
    }) + "\n",
  );
  const claudeHost = db.insertHost(userA.id, "btw-claude-host", {
    name: "BTW Claude Host",
    kind: "local",
    claudeHome,
    claudeBin: "claude",
    enabled: true,
  });
  const claudeWs = db.insertWorkspace({
    id: "btw-claude-ws",
    userId: userA.id,
    projectId: null,
    hostId: claudeHost.id,
    cwd: tempRoot,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  db.savePathMapping({
    userId: userA.id,
    hostId: claudeHost.id,
    workspaceId: claudeWs.id,
    localRoot: tempRoot,
    hostRoot: tempRoot,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(),
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });

  const dummyChild = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 9999,
    kill() { return true; },
  });
  activeLocalClaudeTurns.set(parentNative, {
    nativeId: parentNative,
    sessionId: `claude:${parentNative}`,
    turnId: "t-live",
    userId: userA.id,
    hostId: claudeHost.id,
    startedAt: Date.now(),
    child: dummyChild as unknown as import("node:child_process").ChildProcessWithoutNullStreams,
    interrupted: false,
    turn: { id: "t-live", status: "running", startedAt: Date.now(), completedAt: null, durationMs: null, items: [], error: null },
    model: null,
    usage: null,
    terminate() {},
    release() {},
  });

  try {
    const parentId = conversationIdentityKey({
      providerId: "claude-code",
      hostId: claudeHost.id,
      nativeId: parentNative,
    });
    const created = await createConversationSideChat(
      userA.id,
      {
        parentConversationId: parentId,
        workspaceId: claudeWs.id,
        mode: "auto",
        storage: "ephemeral",
        initialMessage: "Quick question while running",
      },
      {
        async *streamChatFn() {
          yield { type: "text_delta", text: "Answered without interrupting Claude." };
          yield { type: "finish", finishReason: "stop" };
        },
      },
    );
    assert.equal(created.sideChat.forkKind, "context");
    assert.equal(created.sideChat.executionMode, "context_direct_model");
    assert.equal(created.sideChat.fallbackReason, "parent_busy");
    assert.equal(activeLocalClaudeTurns.has(parentNative), true);
    await closeConversationSideChat(userA.id, created.sideChat.id);
  } finally {
    activeLocalClaudeTurns.delete(parentNative);
    closeAllLocalClaudeResumeTurns();
  }
});

test("provenance backfill extracts nativeId from conversation_side_chats and recap excludes direct-model side_chat", async () => {
  const childNative = "side-backfill-native-1";
  const childKey = conversationIdentityKey({
    providerId: "codex",
    hostId: host.id,
    nativeId: childNative,
  });
  db.insertConversationSideChat({
    id: "backfill-rel-1",
    userId: userA.id,
    parentConversationId: conversationIdentityKey({
      providerId: "codex",
      hostId: host.id,
      nativeId: "backfill-parent-1",
    }),
    childConversationId: childKey,
    providerId: "codex",
    hostId: host.id,
    workspaceId: workspace.id,
    forkKind: "native",
    storage: "persistent",
    requestedStorage: "ephemeral",
    storageDowngraded: true,
    boundary: { at: Date.now(), sourceTurnId: null, sourceItems: 0, digest: "d" },
    status: "ready",
    model: null,
    reasoningEffort: null,
    permission: "readonly",
    error: null,
  });
  backfillLegacyProvenance(userA.id, coreDb);
  const prov = getSessionProvenance(
    userA.id,
    { provider: "codex", hostId: host.id, nativeId: childNative },
    coreDb,
  );
  assert.equal(prov?.sourceKind, "side_chat");

  const now = Date.now();
  coreDb
    .prepare(
      `INSERT INTO model_gateway_chats (id, user_id, title, assistant_id, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?)`,
    )
    .run("dm-side-chat-1", userA.id, "Side DM", now, now);
  coreDb
    .prepare(
      `INSERT INTO model_gateway_messages (id, user_id, chat_id, role, content, attempt_id, created_at)
       VALUES (?, ?, ?, 'user', ?, NULL, ?)`,
    )
    .run("dm-msg-1", userA.id, "dm-side-chat-1", "Side question", now);
  recordSovrelSessionTouch(
    {
      userId: userA.id,
      provider: "direct-model",
      hostId: "direct-model",
      nativeId: "dm-side-chat-1",
      sourceKind: "side_chat",
      at: now,
    },
    coreDb,
  );

  const dateKey = new Date(now).toISOString().slice(0, 10);
  const preview = await collectRecapWindow(
    userA.id,
    dateKey,
    {
      mode: "all_hosts",
      includeSovrelCli: false,
      includeDirectModels: true,
      includeMeetings: false,
      excludeSideChats: true,
    },
    "UTC",
    0,
    { database: coreDb, listHosts: () => [], listWorkspaces: () => [] },
  );
  assert.equal(preview.breakdown.directModels, 0);
  assert.equal(preview.breakdown.excludedSideChats >= 1, true);
  assert.equal(preview.sessions.some((s) => s.nativeId === "dm-side-chat-1"), false);
});
