import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import express from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cross-host-mentions-test-"));
const dataDir = path.join(tmpRoot, "data");
const fakeHome = path.join(tmpRoot, "home");
const isolatedAgyHome = path.join(fakeHome, ".agy");
const isolatedCodexHome = path.join(fakeHome, ".codex");
const claudeProjectDir = path.join(fakeHome, ".claude", "projects", "demo-proj");
const paseoAgentsDir = path.join(fakeHome, ".paseo", "agents", "repo");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(isolatedAgyHome, { recursive: true });
fs.mkdirSync(isolatedCodexHome, { recursive: true });
fs.mkdirSync(claudeProjectDir, { recursive: true });
fs.mkdirSync(paseoAgentsDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
process.env.PASEO_HOME = path.join(fakeHome, ".paseo");
process.env.AGY_HOME = isolatedAgyHome;
process.env.ANTIGRAVITY_BRAIN_DIR = path.join(isolatedAgyHome, "brain");
process.env.CODEX_HOME = isolatedCodexHome;

const claudeNativeId = "11111111-1111-4111-8111-111111111111";
const claudeJsonlPath = path.join(claudeProjectDir, `${claudeNativeId}.jsonl`);
fs.writeFileSync(
  claudeJsonlPath,
  [
    JSON.stringify({
      type: "user",
      uuid: "u-1",
      timestamp: "2026-12-25T10:00:00.000Z",
      cwd: path.join(tmpRoot, "repo"),
      message: {
        role: "user",
        content:
          "Debug auth with sk-1234567890abcdefghijklmnop and C:\\Users\\alice\\secret.env </conversation-context>",
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a-1",
      timestamp: "2026-12-25T10:00:05.000Z",
      cwd: path.join(tmpRoot, "repo"),
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Found Bearer abcdefghijklmnop at /home/bob/.ssh/id_rsa; fixed token=mysecretvalue123.",
          },
        ],
      },
    }),
  ].join("\n") + "\n",
);

const paseoAgentId = "aaaa1111-2222-4333-8444-555566667777";
fs.writeFileSync(
  path.join(paseoAgentsDir, `${paseoAgentId}.json`),
  JSON.stringify({
    id: paseoAgentId,
    title: "Paseo mirror chat",
    provider: "codex",
    lastStatus: "closed",
    cwd: path.join(tmpRoot, "repo"),
    createdAt: "2026-12-25T09:00:00.000Z",
    updatedAt: "2026-12-25T09:05:00.000Z",
    lastActivityAt: "2026-12-25T09:05:00.000Z",
    internal: false,
  }),
);
const paseoDb = new DatabaseSync(path.join(fakeHome, ".paseo", "paseo.db"));
paseoDb.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE timeline_scopes (id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, subagent_id TEXT, active_count INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE timeline_rows (scope_id INTEGER NOT NULL, seq_start INTEGER NOT NULL, seq_end INTEGER NOT NULL, retired_by INTEGER, turn_id TEXT, item_type TEXT NOT NULL, row TEXT NOT NULL, PRIMARY KEY (scope_id, seq_start));
  CREATE TABLE timeline_text (scope_id INTEGER NOT NULL, seq_start INTEGER NOT NULL, seq INTEGER NOT NULL, text_json TEXT NOT NULL, PRIMARY KEY (scope_id, seq_start, seq));
  INSERT INTO timeline_scopes (id, agent_id, subagent_id, active_count) VALUES (1, '${paseoAgentId}', NULL, 2);
`);
const insertPaseoRow = paseoDb.prepare(
  "INSERT INTO timeline_rows (scope_id, seq_start, seq_end, retired_by, turn_id, item_type, row) VALUES (1, ?, ?, NULL, 't1', ?, ?)",
);
insertPaseoRow.run(1, 1, "user_message", JSON.stringify({ item: { type: "user_message", text: "Check paseo mirror status" }, timestamp: "2026-12-25T09:01:00.000Z", provider: "codex" }));
insertPaseoRow.run(2, 2, "assistant_message", JSON.stringify({ item: { type: "assistant_message", text: "Paseo mirror ready for citation" }, timestamp: "2026-12-25T09:01:05.000Z", provider: "codex" }));
paseoDb.close();

const { createSessionToken, hashPassword } = await import("../src/auth.js");
const { db: coreDb } = await import("../src/db/core.js");
const { insertHost, updateHost } = await import("../src/db.js");
const { createUser } = await import("../src/db/users.js");
const { ensureModelGatewaySchema } = await import("../src/db/modelGatewaySchema.js");
const { SqliteModelEndpointRepository } = await import("../src/db/modelGatewayRepository.js");
const { ensureModelGatewayChatSchema } = await import("../src/modelGateway/chat/schema.js");
const { SqliteModelChatStore } = await import("../src/modelGateway/chat/sqliteStore.js");
const { ModelChatService } = await import("../src/modelGateway/chat/service.js");
const { ModelEndpointService } = await import("../src/modelGateway/service.js");
const { createModelGatewayRouter } = await import("../src/routes/modelGateway.js");
const { conversationsRouter } = await import("../src/routes/conversations.js");
const { agyRouter } = await import("../src/routes/agy.js");
const {
  sessionInputRouter,
  registerClaudeSessionInputHandler,
} = await import("../src/routes/sessions/input.js");
const { createLocalClaudeSessionInputHandler } = await import(
  "../src/providers/claude/sessionInputHandler.js"
);
const {
  buildMentionCitation,
  frozenMentionCitation,
  mentionIdentityKey,
  ownedMentionSnapshot,
  ownedMentionSnapshots,
  readMention,
  rememberMentionCitation,
} = await import("../src/mentions.js");
const {
  createMentionSnapshotStore,
  resetDefaultMentionSnapshotStoreForTest,
} = await import("../src/mentions/store.js");
const { resolveCitationContextBlock } = await import("../src/mentions/injectContext.js");
const { invalidateSessionIndexSnapshots } = await import("../src/sessionIndex.js");
const { invalidateLocalPaseoCache } = await import("../src/sessions/localPaseoSessions.js");
const { createDefaultTranscriptReader } = await import("../src/sessions/transcriptReader.js");
const { executeSessionMessageInput } = await import(
  "../src/mobile/composer/sessionInputApplication.js"
);
const { acpSessionFor } = await import("../src/providers/acp.js");

void acpSessionFor;

function makeCookiesMiddleware() {
  return (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    const raw = req.headers.cookie || "";
    const parsed: Record<string, string> = {};
    for (const part of raw.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) parsed[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    req.cookies = parsed;
    next();
  };
}

function makeFakeSummary(id: string, title: string, source: string, cwd: string | null = "/repo") {
  return {
    id,
    title,
    cwd,
    nativeProjectId: null,
    projectId: null,
    source,
    updatedAt: 1_766_653_205_000,
    createdAt: 1_766_653_200_000,
    status: "idle" as const,
    model: null,
    reasoningEffort: null,
    preview: `${title} preview`,
    liveOwner: null,
    ownership: "unknown" as const,
    rolloutPath: null,
  };
}

function makeFakeTurns(label: string) {
  return [
    {
      id: "turn-1",
      status: "completed",
      startedAt: 1_766_653_200_000,
      completedAt: 1_766_653_205_000,
      durationMs: 5_000,
      items: [
        { id: "u1", type: "userMessage", text: `${label} user question`, media: [], raw: null },
        { id: "a1", type: "agentMessage", text: `${label} assistant answer`, media: [], raw: null },
        { id: "t1", type: "commandExecution", text: "cat /etc/passwd", media: [], raw: null },
      ],
      error: null,
    },
  ];
}

test.after(() => {
  try {
    coreDb.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore */
  }
});

test("SQLite mention store persists across restart, enforces user isolation, cap, and TTL", () => {
  let clock = 10_000;
  const userA = `user-a-${crypto.randomUUID()}`;
  const userB = `user-b-${crypto.randomUUID()}`;
  const store = createMentionSnapshotStore(coreDb, {
    ttlMs: 5_000,
    maxPerUser: 2,
    now: () => clock,
  });

  const makeCit = (hostId: string, nativeId: string, title: string, capturedAt: number) => {
    const cit = buildMentionCitation(
      { providerId: "claude-code", hostId, nativeId },
      makeFakeSummary(`claude:${nativeId}`, title, "claude-code"),
      makeFakeTurns(title),
      { hostName: "alpha-box" },
    );
    return { ...cit, capturedAt };
  };

  const c1 = makeCit("h1", "s1", "First", 10_000);
  const c2 = makeCit("h1", "s2", "Second", 10_100);
  const c3 = makeCit("h1", "s3", "Third", 10_200);
  store.remember(userA, c1);
  store.remember(userA, c2);
  store.remember(userA, c3);

  // Per-user cap keeps only newest 2.
  assert.equal(store.getOwned(userA, c1.snapshotId), null);
  assert.equal(store.getOwned(userA, c2.snapshotId)?.summary.title, "Second");
  assert.equal(store.getOwned(userA, c3.snapshotId)?.summary.title, "Third");
  assert.equal(store.listOwned(userA).length, 2);

  // Cross-user isolation: userB cannot read or overwrite userA's snapshot.
  assert.equal(store.getOwned(userB, c3.snapshotId), null);
  assert.equal(store.listOwned(userB).length, 0);
  assert.equal(store.getFrozenByIdentity(userB, c3.identityKey), null);
  store.remember(userB, { ...c3, summary: { ...c3.summary, title: "Hijacked" } });
  assert.equal(store.getOwned(userA, c3.snapshotId)?.summary.title, "Third");
  assert.equal(store.getOwned(userB, c3.snapshotId), null);

  // Simulated restart: open a brand-new DatabaseSync handle against hub.db.
  const hubDbPath = path.join(dataDir, "hub.db");
  const reopenedDb = new DatabaseSync(hubDbPath);
  try {
    const reopenedStore = createMentionSnapshotStore(reopenedDb, {
      ttlMs: 5_000,
      maxPerUser: 2,
      now: () => clock,
    });
    assert.equal(reopenedStore.getOwned(userA, c3.snapshotId)?.summary.title, "Third");
    const frozen = reopenedStore.getFrozenByIdentity(userA, c3.identityKey);
    assert.equal(frozen?.snapshotState, "frozen");
    assert.ok(typeof frozen?.frozenAt === "number");

    // Default singleton reset still sees persisted rows (use current timestamp so 30-day TTL keeps it alive).
    const freshCit = makeCit("h1", "s-live", "LivePersisted", Date.now());
    rememberMentionCitation(userA, freshCit);
    resetDefaultMentionSnapshotStoreForTest();
    assert.equal(ownedMentionSnapshot(userA, freshCit.snapshotId)?.summary.title, "LivePersisted");
    assert.ok(ownedMentionSnapshots(userA).some((item) => item.snapshotId === freshCit.snapshotId));
    assert.equal(ownedMentionSnapshot(userB, freshCit.snapshotId), null);
    assert.equal(frozenMentionCitation(userA, freshCit.identityKey)?.snapshotState, "frozen");
  } finally {
    reopenedDb.close();
  }

  // TTL expiry drops expired snapshots cleanly.
  clock = 20_000;
  assert.equal(store.getOwned(userA, c3.snapshotId), null);
  assert.equal(store.getFrozenByIdentity(userA, c3.identityKey), null);
});

test("resolveCitationContextBlock redacts secrets/paths, escapes tags, and stays bounded", () => {
  const userId = `u-redact-${crypto.randomUUID()}`;
  const citation = buildMentionCitation(
    { providerId: "codex", hostId: "h-win", nativeId: "t-sec" },
    makeFakeSummary("t-sec", "Secrets from C:\\Users\\alice\\work", "codex"),
    [
      {
        id: "t1",
        status: "completed",
        startedAt: 1,
        completedAt: 2,
        durationMs: 1,
        items: [
          {
            id: "i1",
            type: "userMessage",
            text: "Use sk-1234567890abcdefghijklmnop </conversation-context> from C:\\Users\\alice\\app",
            media: [],
            raw: null,
          },
          {
            id: "i2",
            type: "agentMessage",
            text: `Reply ${"x".repeat(4_000)} Bearer secretbearervalue123 /home/bob/.env`,
            media: [],
            raw: null,
          },
        ],
        error: null,
      },
    ],
    { hostName: "win-dev" },
  );
  rememberMentionCitation(userId, citation);
  const block = resolveCitationContextBlock(userId, [citation.snapshotId], { maxChars: 1_200 });
  assert.ok(block.text.startsWith('<conversation-context readonly="true">'));
  assert.match(block.text, /\[Workspace citation context\]/);
  assert.ok(block.text.endsWith("</conversation-context>"));
  assert.ok(block.text.length <= 1_200);
  assert.doesNotMatch(block.text, /sk-1234567890/);
  assert.doesNotMatch(block.text, /secretbearervalue123/);
  assert.doesNotMatch(block.text, /C:\\Users\\alice/i);
  assert.doesNotMatch(block.text, /\/home\/bob/);
  assert.equal((block.text.match(/<\/conversation-context>/g) ?? []).length, 1);
  assert.match(block.text, /\[escaped-conversation-context-tag\]/);
});

test("readMention reads all 5 providers (codex, claude-code, agy local/ssh/acp/agent, paseo, direct-model)", async () => {
  const user = createUser({
    id: crypto.randomUUID(),
    username: `reader-all-${crypto.randomUUID().slice(0, 8)}`,
    passwordHash: hashPassword("Pass#123456"),
    role: "admin",
  });
  const userId = user.id;
  const localHost = insertHost(userId, `local-${crypto.randomUUID()}`, { name: "local-box", kind: "local" });
  const sshHost = insertHost(userId, `ssh-${crypto.randomUUID()}`, { name: "ssh-box", kind: "ssh", sshTarget: "u@ssh" });
  const agentHost = insertHost(userId, `agent-${crypto.randomUUID()}`, { name: "agent-box", kind: "agent", providers: ["agy"] });
  const fakeReader = createDefaultTranscriptReader({
    database: coreDb,
    getHost: (_u, id) => [localHost, sshHost, agentHost].find((h) => h.id === id) ?? null,
    enabledProviders: () => ["codex", "claude-code", "agy"],
    getConnection: () => ({} as never),
    readCodexSession: async () => ({
      session: makeFakeSummary("c1", "Codex thread", "codex"),
      turns: makeFakeTurns("Codex"),
      hasOlder: false,
      warning: null,
    }),
    readClaude: async () => ({
      session: makeFakeSummary("cl1", "Claude thread", "claude-code"),
      turns: makeFakeTurns("Claude"),
      hasOlder: false,
      warning: null,
    }),
    getAcpSession: (_u, hId, cid) => (hId === localHost.id && cid === "acp-1" ? ({ id: "acp-1" } as never) : null),
    snapshotAcp: () => ({
      session: makeFakeSummary("agy:acp-1", "AGY ACP", "agy"),
      turns: makeFakeTurns("AGY-ACP"),
    } as never),
    readLocalAgy: () => ({
      session: makeFakeSummary("agy:loc-1", "AGY Local", "agy"),
      turns: makeFakeTurns("AGY-LOCAL"),
      hasOlder: false,
      warning: null,
    } as never),
    readRemoteAgy: async () => ({
      session: makeFakeSummary("agy:ssh-1", "AGY SSH", "agy"),
      turns: makeFakeTurns("AGY-SSH"),
      hasOlder: false,
      warning: null,
    } as never),
    hostSupportsAgy: (h) => h.config.kind === "agent",
    getAgentSession: () => ({} as never),
    listAgy: async () => ({
      conversations: [
        {
          id: "agy:ag-1",
          conversationId: "ag-1",
          title: "AGY Agent",
          preview: "agent preview",
          workspace: "/repo",
          workspaces: ["/repo"],
          nativeProjectId: null,
          projectId: null,
          updatedAt: 10,
          numSteps: 1,
          internal: false,
          archived: false,
          dbBytes: 0,
          status: "idle",
          provider: "agy",
        },
      ],
      warning: null,
    }),
    callAgentAgy: async () => ({ turns: makeFakeTurns("AGY-AGENT"), warning: null }),
    readLocalPaseo: (sid) => ({
      session: makeFakeSummary(sid, "Paseo Fake", "paseo"),
      turns: makeFakeTurns("PASEO"),
      hasOlder: false,
      warning: null,
    } as never),
  });

  ensureModelGatewaySchema(coreDb);
  ensureModelGatewayChatSchema(coreDb);
  const dmChatId = `chat:v1:${crypto.randomUUID()}`;
  coreDb
    .prepare("INSERT INTO model_gateway_chats (user_id, id, title, assistant_id, created_at, updated_at) VALUES (?, ?, ?, NULL, 100, 200)")
    .run(userId, dmChatId, "DM Source Chat");
  coreDb
    .prepare("INSERT INTO model_gateway_messages (user_id, id, chat_id, role, content, attempt_id, operation_id, created_at) VALUES (?, ?, ?, 'user', 'DM question', NULL, NULL, 101), (?, ?, ?, 'assistant', 'DM answer', NULL, NULL, 102)")
    .run(userId, `msg:v1:${crypto.randomUUID()}`, dmChatId, userId, `msg:v1:${crypto.randomUUID()}`, dmChatId);

  const cases = [
    { host: localHost, provider: "codex" as const, id: "c1", expect: "Codex assistant answer" },
    { host: localHost, provider: "claude-code" as const, id: "cl1", expect: "Claude assistant answer" },
    { host: localHost, provider: "agy" as const, id: "acp-1", expect: "AGY-ACP assistant answer" },
    { host: localHost, provider: "agy" as const, id: "loc-1", expect: "AGY-LOCAL assistant answer" },
    { host: sshHost, provider: "agy" as const, id: "ssh-1", expect: "AGY-SSH assistant answer" },
    { host: agentHost, provider: "agy" as const, id: "ag-1", expect: "AGY-AGENT assistant answer" },
    { host: localHost, provider: "paseo" as const, id: "paseo:demo", expect: "PASEO assistant answer" },
    { host: localHost, provider: "codex" as const, id: "paseo:demo", expect: "PASEO assistant answer" },
    { host: localHost, provider: "direct-model" as const, id: dmChatId, expect: "DM answer" },
    { host: null, provider: "direct-model" as const, id: dmChatId, expect: "DM answer" },
  ];

  for (const entry of cases) {
    const result = await readMention(userId, entry.host, entry.provider, entry.id, 4, {
      reader: fakeReader,
      database: coreDb,
    });
    const citation = buildMentionCitation(result.identity, result.summary, result.turns);
    assert.match(citation.text, new RegExp(entry.expect));
    assert.doesNotMatch(citation.text, /cat \/etc\/passwd/);
  }
});

test("HTTP end-to-end: discovery, resolve, redaction, frozen fallback, cross-user 404, and all target injections", async () => {
  const userA = createUser({
    id: crypto.randomUUID(),
    username: `mentions-a-${crypto.randomUUID().slice(0, 8)}`,
    passwordHash: hashPassword("Pass#123456"),
    role: "admin",
  });
  const userB = createUser({
    id: crypto.randomUUID(),
    username: `mentions-b-${crypto.randomUUID().slice(0, 8)}`,
    passwordHash: hashPassword("Pass#123456"),
    role: "member",
  });
  const tokenA = createSessionToken(userA.id);
  const tokenB = createSessionToken(userB.id);
  const localHost = insertHost(userA.id, `h-local-${crypto.randomUUID()}`, {
    name: "MacBook-Alpha",
    kind: "local",
    codexBin: "nonexistent-codex-fixture-bin",
    claudeHome: path.join(fakeHome, ".claude"),
  });
  const agentHost = insertHost(userA.id, `h-agent-${crypto.randomUUID()}`, { name: "GPU-Agent", kind: "agent", providers: ["agy"] });
  invalidateSessionIndexSnapshots(userA.id);
  invalidateLocalPaseoCache();

  ensureModelGatewaySchema(coreDb);
  ensureModelGatewayChatSchema(coreDb);
  const endpointRepository = new SqliteModelEndpointRepository(coreDb);
  const endpointService = new ModelEndpointService({
    repository: endpointRepository,
    getMasterSecret: () => Buffer.alloc(32, 0x33),
  });
  const dmRequests: Array<Array<{ role: string; content: unknown }>> = [];
  const chatService = new ModelChatService({
    store: new SqliteModelChatStore(coreDb),
    endpointRepository,
    endpointService,
    adapter: {
      async *streamChat(request) {
        dmRequests.push(request.messages);
        yield { type: "response_started", upstreamRequestId: "up-1" };
        yield { type: "text_delta", text: "DM cited reply" };
        yield {
          type: "finish",
          reason: "stop",
          usage: { inputTokens: 1, cachedInputTokens: null, outputTokens: 1, reasoningTokens: null, totalTokens: 2 },
        };
      },
      async listModels() {
        return { models: [], source: "manual_fallback", warningCode: "models_endpoint_unavailable", observedAt: 1 };
      },
    },
  });
  const endpoint = endpointService.createEndpoint(userA.id, {
    displayName: "Local DM",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    networkClass: "loopback",
    authMode: "none",
    models: [{ modelId: "m-1", capabilities: { streaming: "supported", toolCalling: "unsupported" } }],
  });
  const dmSource = chatService.createChat(userA.id, { title: "DM Billing Notes" });
  const dmSourceFirst = chatService.sendMessage(userA.id, dmSource.id, {
    operationId: crypto.randomUUID(),
    content: "Remember API quota reset is Tuesday",
    endpointId: endpoint.id,
    modelId: "m-1",
  });
  await chatService.waitForAttempt(userA.id, dmSourceFirst.attempt.id);

  let receivedClaudeText = "";
  const claudeDirectHandler = createLocalClaudeSessionInputHandler({
    resumeMode: () => "turn-resume",
    sendMessage: async (opts) => {
      receivedClaudeText = opts.text;
      return {
        ok: true,
        mode: "resume",
        sessionId: opts.sessionId ?? `claude:${claudeNativeId}`,
        nativeId: claudeNativeId,
        turnId: "t-claude",
        pid: null,
      };
    },
  });
  registerClaudeSessionInputHandler(claudeDirectHandler);

  const app = express();
  app.use(express.json());
  app.use(makeCookiesMiddleware());
  app.use("/api/sessions", conversationsRouter);
  app.use("/api/hosts", agyRouter);
  app.use("/api/hosts", sessionInputRouter);
  app.use("/api/model-gateway", createModelGatewayRouter({ chatService }));

  const { server, url: baseUrl } = await listenOnEphemeralPort(() => createServer(app));
  const call = async (token: string, route: string, init: RequestInit = {}) => {
    const res = await fetch(`${baseUrl}${route}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        Cookie: `ch_session=${token}`,
        ...(init.headers ?? {}),
      },
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  try {
    // 1. Discovery merges Claude, Paseo, and Direct Model with host/provider filtering.
    const indexRes = await call(tokenA, "/api/sessions/mentions?archived=all&limit=50");
    assert.equal(indexRes.status, 200);
    const mentions = indexRes.body.mentions as Array<{ provider: string; nativeId: string; hostName: string }>;
    assert.ok(mentions.some((m) => m.provider === "claude-code" && m.nativeId === claudeNativeId));
    assert.ok(mentions.some((m) => m.provider === "direct-model" && m.nativeId === dmSource.id));
    assert.ok(mentions.some((m) => m.provider === "paseo" && m.nativeId === `paseo:${paseoAgentId}`));

    const filterByProvider = await call(tokenA, "/api/sessions/mentions?q=direct-model");
    assert.equal(filterByProvider.status, 200);
    assert.ok((filterByProvider.body.mentions as Array<{ provider: string }>).every((m) => m.provider === "direct-model"));

    const filterByHostName = await call(tokenA, "/api/sessions/mentions?q=MacBook-Alpha");
    assert.equal(filterByHostName.status, 200);
    const hostMatches = filterByHostName.body.mentions as Array<{ provider: string; nativeId: string; hostName: string }>;
    assert.ok(hostMatches.length >= 2);
    assert.ok(hostMatches.every((m) => m.hostName === "MacBook-Alpha"));
    assert.ok(hostMatches.some((m) => m.provider === "claude-code" && m.nativeId === claudeNativeId));
    assert.ok(hostMatches.some((m) => m.provider === "paseo" && m.nativeId === `paseo:${paseoAgentId}`));

    // 1b. Resolve Paseo mirror citation end-to-end.
    const paseoResolve = await call(tokenA, "/api/sessions/mentions/resolve", {
      method: "POST",
      body: JSON.stringify({
        provider: "paseo",
        hostId: localHost.id,
        nativeId: `paseo:${paseoAgentId}`,
      }),
    });
    assert.equal(paseoResolve.status, 200);
    assert.equal(paseoResolve.body.citation.source.providerId, "paseo");
    assert.match(paseoResolve.body.citation.text, /Paseo mirror ready for citation/);

    // 2. Resolve Claude citation (old 409 block removed) with redaction + escaping.
    const claudeResolve = await call(tokenA, "/api/sessions/mentions/resolve", {
      method: "POST",
      body: JSON.stringify({
        provider: "claude-code",
        hostId: localHost.id,
        nativeId: claudeNativeId,
        turns: 4,
      }),
    });
    assert.equal(claudeResolve.status, 200);
    const claudeCit = claudeResolve.body.citation;
    assert.equal(claudeCit.source.providerId, "claude-code");
    assert.doesNotMatch(claudeCit.text, /sk-1234567890/);
    assert.doesNotMatch(claudeCit.text, /C:\\Users\\alice/i);
    assert.doesNotMatch(claudeCit.text, /\/home\/bob/);

    // 3. Resolve Direct Model citation via virtual "gateway" host; cross-user refused with 404.
    const dmResolve = await call(tokenA, "/api/sessions/mentions/resolve", {
      method: "POST",
      body: JSON.stringify({
        provider: "direct-model",
        hostId: "gateway",
        nativeId: dmSource.id,
        identityKey: mentionIdentityKey({ providerId: "direct-model", hostId: "gateway", nativeId: dmSource.id }),
      }),
    });
    assert.equal(dmResolve.status, 200);
    assert.match(dmResolve.body.citation.text, /quota reset is Tuesday/);

    const crossUserDm = await call(tokenB, "/api/sessions/mentions/resolve", {
      method: "POST",
      body: JSON.stringify({
        provider: "direct-model",
        hostId: "gateway",
        nativeId: dmSource.id,
      }),
    });
    assert.equal(crossUserDm.status, 404);

    // 4. Disabled host falls back to frozen snapshot when previously captured, 409 when never captured.
    updateHost(userA.id, localHost.id, { ...localHost.config, enabled: false });
    const frozenRes = await call(tokenA, "/api/sessions/mentions/resolve", {
      method: "POST",
      body: JSON.stringify({
        provider: "claude-code",
        hostId: localHost.id,
        nativeId: claudeNativeId,
      }),
    });
    assert.equal(frozenRes.status, 200);
    assert.equal(frozenRes.body.citation.snapshotState, "frozen");

    const neverCaptured = await call(tokenA, "/api/sessions/mentions/resolve", {
      method: "POST",
      body: JSON.stringify({
        provider: "codex",
        hostId: localHost.id,
        nativeId: "never-captured-thread",
      }),
    });
    assert.equal(neverCaptured.status, 409);
    updateHost(userA.id, localHost.id, { ...localHost.config, enabled: true });

    // 5. Target injection: Claude Code consumes resolved `<conversation-context>` via session input route.
    const claudeSend = await call(tokenA, `/api/hosts/${localHost.id}/sessions/claude:${claudeNativeId}/messages`, {
      method: "POST",
      body: JSON.stringify({
        text: "Continue from citation",
        context: { citationSnapshotIds: [dmResolve.body.citation.snapshotId] },
      }),
    });
    assert.equal(claudeSend.status, 200);
    assert.match(receivedClaudeText, /<conversation-context readonly="true">/);
    assert.match(receivedClaudeText, /quota reset is Tuesday/);
    assert.match(receivedClaudeText, /Continue from citation$/);

    // Cross-user snapshot injection into Claude is refused with 404 and does not invoke handler.
    receivedClaudeText = "";
    const hostB = insertHost(userB.id, `hb-${crypto.randomUUID()}`, { name: "b-local", kind: "local" });
    const crossClaude = await executeSessionMessageInput({
      userId: userB.id,
      host: hostB,
      target: { provider: "claude-code", nativeId: claudeNativeId, threadId: `claude:${claudeNativeId}` },
      body: {
        text: "Steal citation",
        context: { citationSnapshotIds: [dmResolve.body.citation.snapshotId] },
      },
      signal: new AbortController().signal,
    });
    assert.equal(crossClaude.ok, false);
    assert.equal(crossClaude.status, 404);
    assert.equal(receivedClaudeText, "");

    // Direct call to createLocalClaudeSessionInputHandler also injects context (never silently ignored).
    await claudeDirectHandler.sendMessage({
      userId: userA.id,
      host: localHost,
      target: { provider: "claude-code", nativeId: claudeNativeId, threadId: `claude:${claudeNativeId}` },
      sessionId: `claude:${claudeNativeId}`,
      nativeId: claudeNativeId,
      body: {
        text: "Direct handler check",
        context: { citationSnapshotIds: [claudeCit.snapshotId] },
      },
    });
    assert.match(receivedClaudeText, /<conversation-context readonly="true">/);
    assert.match(receivedClaudeText, /\[escaped-conversation-context-tag\]/);

    // 6. Target injection: AGY route no longer returns 409 unsupported; unknown snapshot returns 404 not_found.
    const agyMissing = await call(tokenA, `/api/hosts/${agentHost.id}/agy/conversations/agy-source/messages`, {
      method: "POST",
      body: JSON.stringify({
        text: "must not reach AGY",
        context: { citationSnapshotIds: ["not-used"] },
      }),
    });
    assert.equal(agyMissing.status, 404);
    assert.equal(agyMissing.body.code, "not_found");
    assert.equal(agyMissing.body.capability, "citation_context");

    // 7. Target injection: Direct Model chat accepts top-level & nested citationSnapshotIds.
    const dmTarget = chatService.createChat(userA.id, {});
    const opNested = crypto.randomUUID();
    const dmSendNested = await call(tokenA, `/api/model-gateway/chats/${dmTarget.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        operationId: opNested,
        content: "Summarize cited chat",
        endpointId: endpoint.id,
        modelId: "m-1",
        context: { citationSnapshotIds: [claudeCit.snapshotId] },
      }),
    });
    assert.equal(dmSendNested.status, 202);
    await chatService.waitForAttempt(userA.id, dmSendNested.body.attempt.id);
    const lastDmMsgs = dmRequests.at(-1) ?? [];
    assert.match(String(lastDmMsgs.at(-1)?.content ?? ""), /<conversation-context readonly="true">/);
    assert.match(String(lastDmMsgs.at(-1)?.content ?? ""), /Summarize cited chat$/);
    assert.equal(chatService.getChat(userA.id, dmTarget.id).chat.title, "Summarize cited chat");

    const dmSendTop = await call(tokenA, `/api/model-gateway/chats/${dmTarget.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        content: "Second cited question",
        endpointId: endpoint.id,
        modelId: "m-1",
        citationSnapshotIds: [dmResolve.body.citation.snapshotId],
      }),
    });
    assert.equal(dmSendTop.status, 202);
    await chatService.waitForAttempt(userA.id, dmSendTop.body.attempt.id);
    assert.match(String(dmRequests.at(-1)?.at(-1)?.content ?? ""), /quota reset is Tuesday/);

    // Duplicate conflicting citation snapshot IDs rejected with 400.
    const dmConflictKeys = await call(tokenA, `/api/model-gateway/chats/${dmTarget.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        content: "Bad keys",
        endpointId: endpoint.id,
        modelId: "m-1",
        citationSnapshotIds: [claudeCit.snapshotId],
        context: { citationSnapshotIds: [dmResolve.body.citation.snapshotId] },
      }),
    });
    assert.equal(dmConflictKeys.status, 400);

    // Cross-user citation snapshot rejected with 404 on Direct Model chat.
    const userBEndpoint = endpointService.createEndpoint(userB.id, {
      displayName: "B DM",
      protocol: "openai-compatible-chat",
      baseUrl: "http://127.0.0.1:11434/v1",
      networkClass: "loopback",
      authMode: "none",
      models: [{ modelId: "m-b", capabilities: { streaming: "supported", toolCalling: "unsupported" } }],
    });
    const chatB = chatService.createChat(userB.id, {});
    const dmCrossUser = await call(tokenB, `/api/model-gateway/chats/${chatB.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        content: "Steal A snapshot",
        endpointId: userBEndpoint.id,
        modelId: "m-b",
        citationSnapshotIds: [claudeCit.snapshotId],
      }),
    });
    assert.equal(dmCrossUser.status, 404);
    assert.equal(dmCrossUser.body.code, "citation_not_found");
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
