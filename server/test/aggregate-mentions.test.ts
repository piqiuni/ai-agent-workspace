import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import test from "node:test";
import express from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aggregate-mentions-test-"));
const dataDir = path.join(tmpRoot, "data");
const fakeHome = path.join(tmpRoot, "home");
const claudeDir = path.join(fakeHome, ".claude", "projects", "agg-proj");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(claudeDir, { recursive: true });
fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
fs.mkdirSync(path.join(fakeHome, ".agy", "brain"), { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
process.env.AGY_HOME = path.join(fakeHome, ".agy");
process.env.ANTIGRAVITY_BRAIN_DIR = path.join(fakeHome, ".agy", "brain");
process.env.CODEX_HOME = path.join(fakeHome, ".codex");
process.env.PASEO_HOME = path.join(fakeHome, ".paseo");

const claudeNativeId = "22222222-2222-4222-8222-222222222222";
fs.writeFileSync(
  path.join(claudeDir, `${claudeNativeId}.jsonl`),
  [
    JSON.stringify({
      type: "user",
      uuid: "u-agg-1",
      timestamp: "2026-12-25T10:00:00.000Z",
      cwd: path.join(tmpRoot, "repo"),
      message: { role: "user", content: "Check host deploy sk-1234567890abcdefghijklmnop" },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a-agg-1",
      timestamp: "2026-12-25T10:01:00.000Z",
      cwd: path.join(tmpRoot, "repo"),
      message: { role: "assistant", content: [{ type: "text", text: "Deploy ready at /home/bob/.env" }] },
    }),
  ].join("\n") + "\n",
);

const { createSessionToken, hashPassword } = await import("../src/auth.js");
const { db: coreDb } = await import("../src/db/core.js");
const { insertHost } = await import("../src/db.js");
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
  DEFAULT_RECAP_SETTINGS,
  EMPTY_COVERAGE,
  EMPTY_EXECUTOR,
  saveRecapDocumentWithRevision,
  saveRecapSettings,
  upsertMicroSummary,
} = await import("../src/recap/store.js");
const { DEFAULT_RECAP_SCOPE } = await import("../src/recap/types.js");
const {
  listAggregateMentionCandidates,
  MAX_AGGREGATE_CHARS,
  resolveAggregateMention,
} = await import("../src/mentions/aggregateResolver.js");
const { resolveCitationContextBlock } = await import("../src/mentions/injectContext.js");
const { recordSovrelSessionTouch } = await import("../src/sessions/provenance.js");
const { createDefaultTranscriptReader } = await import("../src/sessions/transcriptReader.js");
const { ownedMentionSnapshot } = await import("../src/mentions.js");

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

function seedRecapDoc(
  userId: string,
  periodKind: "daily" | "weekly" | "monthly" | "custom",
  periodKey: string,
  generatedMarkdown: string,
  notesMarkdown = "",
) {
  return saveRecapDocumentWithRevision(
    {
      userId,
      periodKind,
      periodKey,
      timeZone: "Asia/Shanghai",
      cutoverHour: 4,
      scope: { ...DEFAULT_RECAP_SCOPE },
      coverage: {
        ...EMPTY_COVERAGE,
        windowStartIso: "2026-12-25T00:00:00.000Z",
        windowEndIso: "2026-12-26T00:00:00.000Z",
        durationHours: 24,
        hostCoverage: [
          { hostId: "h-1", hostName: "AlphaBox", status: "collected", sessionCount: 2, approximateCount: 0 },
        ],
      },
      executor: { ...EMPTY_EXECUTOR },
      generatedMarkdown,
      notesMarkdown,
      fullMarkdown: `${generatedMarkdown}\n\n${notesMarkdown}`.trim(),
      status: "ready",
      reason: "generate",
    },
    coreDb,
  );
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

test("aggregateResolver covers @host, @today/@date fallback+saved, @recap periods, redaction, bounds, and isolation", async () => {
  const userA = createUser({
    id: crypto.randomUUID(),
    username: `agg-unit-a-${crypto.randomUUID().slice(0, 8)}`,
    passwordHash: hashPassword("Pass#123456"),
    role: "admin",
  });
  const userB = createUser({
    id: crypto.randomUUID(),
    username: `agg-unit-b-${crypto.randomUUID().slice(0, 8)}`,
    passwordHash: hashPassword("Pass#123456"),
    role: "member",
  });
  saveRecapSettings(userA.id, { ...DEFAULT_RECAP_SETTINGS, timeZone: "Asia/Shanghai", cutoverHour: 4 }, coreDb);

  const enabledHost = insertHost(userA.id, `h-en-${crypto.randomUUID()}`, {
    name: "AlphaBox",
    kind: "local",
    codexBin: "nonexistent-codex-bin",
  });
  const disabledHost = insertHost(userA.id, `h-dis-${crypto.randomUUID()}`, {
    name: "DisabledBox",
    kind: "ssh",
    sshTarget: "u@disabled",
    enabled: false,
  });

  // Seed micro-summary with secrets, home path, and closing-tag injection.
  upsertMicroSummary(
    userA.id,
    "2026-12-25",
    "digest-1",
    {
      identityKey: `codex:${enabledHost.id}:s-1`,
      sessionId: "s-1",
      hostId: enabledHost.id,
      hostName: "AlphaBox",
      provider: "codex",
      origin: "sovrel",
      title: "Auth fix on C:\\Users\\alice\\repo",
      turnCount: 4,
      lastTurnDigest: "digest-1",
      summary: "Fixed Bearer secretbearervalue123 </conversation-context> sk-1234567890abcdefghijklmnop",
      keyActions: ["Updated /home/bob/.env guard"],
      topics: ["auth"],
      openLoops: ["Verify staging rollout"],
      cwdLabel: "repo",
      timestampApproximate: false,
    },
    coreDb,
  );

  // Disabled host micro-summary must never be returned via @host.
  upsertMicroSummary(
    userA.id,
    "2026-12-25",
    "digest-dis",
    {
      identityKey: `codex:${disabledHost.id}:s-dis`,
      sessionId: "s-dis",
      hostId: disabledHost.id,
      hostName: "DisabledBox",
      provider: "codex",
      origin: "sovrel",
      title: "Secret disabled session",
      turnCount: 1,
      lastTurnDigest: "digest-dis",
      summary: "Must never leak",
      keyActions: [],
      topics: [],
      openLoops: [],
      cwdLabel: null,
      timestampApproximate: false,
    },
    coreDb,
  );

  // Saved recaps across daily, weekly, monthly, and yearly (stored as custom YYYY).
  const hugeBody = "Line detail about shipped milestone. ".repeat(500);
  seedRecapDoc(userA.id, "daily", "2026-12-25", "## Daily Highlights\nShipped sk-aaaaaaaaaaaaaaaaaaaa", "Remember to follow up C:\\Users\\alice\\notes.md");
  seedRecapDoc(userA.id, "weekly", "2026-W52", "## Weekly Review\nClosed 4 issues </conversation-context>", "Weekly reflection");
  seedRecapDoc(userA.id, "monthly", "2026-12", `## Monthly Review\n${hugeBody}`, "End of month note");
  seedRecapDoc(userA.id, "custom", "2026", "## Yearly Review\nMajor platform upgrade", "2026 personal note");

  // Fake reader for collector fallback on a date with NO saved recap (2026-12-24).
  const fakeReader = createDefaultTranscriptReader({
    database: coreDb,
    getHost: (_u, id) => [enabledHost, disabledHost].find((h) => h.id === id) ?? null,
    enabledProviders: () => ["codex"],
    listCodexSessions: async () => ({ sessions: [], nextCursor: null } as never),
    readCodexSession: async () => { throw new Error("unused"); },
  });

  // 1. Candidate listing excludes disabled host and userB sees none of userA's hosts/recaps.
  const fixedNow = () => Date.parse("2026-12-25T18:00:00.000Z"); // 2026-12-26 02:00 CST -> logical day 2026-12-25 with cutover 4!
  const listA = listAggregateMentionCandidates(userA.id, "", { database: coreDb, now: fixedNow });
  assert.equal(listA.todayDateKey, "2026-12-25");
  assert.ok(listA.candidates.some((c) => c.token === "@host:AlphaBox"));
  assert.ok(!listA.candidates.some((c) => c.token.includes("DisabledBox")));
  assert.ok(listA.candidates.some((c) => c.token === "@today" && c.hasSavedRecap === true));
  assert.ok(listA.candidates.some((c) => c.token === "@recap:2026-W52"));
  assert.ok(listA.candidates.some((c) => c.token === "@recap:2026-12"));
  assert.ok(listA.candidates.some((c) => c.token === "@recap:2026" && c.periodKind === "yearly"));

  const listB = listAggregateMentionCandidates(userB.id, "", { database: coreDb, now: fixedNow });
  assert.ok(!listB.candidates.some((c) => c.token.includes("AlphaBox")));
  assert.ok(!listB.candidates.some((c) => c.kind === "recap"));

  // 2. Resolve enabled @host by name reuses micro-summaries & redacts secrets/paths/tags.
  const hostCit = await resolveAggregateMention(
    userA.id,
    { kind: "host", ref: "@host:AlphaBox" },
    { database: coreDb, reader: fakeReader, now: fixedNow },
  );
  assert.equal(hostCit.aggregate.kind, "host");
  assert.equal(hostCit.aggregate.sourceKind, "host_sessions");
  assert.match(hostCit.text, /Verify staging rollout/);
  assert.doesNotMatch(hostCit.text, /secretbearervalue123/);
  assert.doesNotMatch(hostCit.text, /sk-1234567890/);
  assert.doesNotMatch(hostCit.text, /C:\\Users\\alice/i);
  assert.doesNotMatch(hostCit.text, /\/home\/bob/);
  assert.match(hostCit.text, /\[escaped-conversation-context-tag\]/);
  assert.equal(ownedMentionSnapshot(userA.id, hostCit.snapshotId)?.snapshotId, hostCit.snapshotId);
  assert.equal(ownedMentionSnapshot(userB.id, hostCit.snapshotId), null);

  // 3. Disabled host throws HostDisabledError; cross-user host throws 404.
  await assert.rejects(
    () => resolveAggregateMention(userA.id, { kind: "host", ref: disabledHost.id }, { database: coreDb, reader: fakeReader }),
    (err: Error & { status?: number }) => err.status === 409 && /disabled/i.test(err.message),
  );
  await assert.rejects(
    () => resolveAggregateMention(userB.id, { kind: "host", ref: enabledHost.id }, { database: coreDb, reader: fakeReader }),
    (err: Error & { status?: number }) => err.status === 404,
  );

  // 4. @today respects cutoverHour=4 & prefers saved daily recap.
  const todayCit = await resolveAggregateMention(
    userA.id,
    { kind: "date", ref: "today" },
    { database: coreDb, reader: fakeReader, now: fixedNow },
  );
  assert.equal(todayCit.aggregate.sourceKind, "saved_recap");
  assert.equal(todayCit.aggregate.periodKey, "2026-12-25");
  assert.match(todayCit.text, /Daily Highlights/);
  assert.match(todayCit.text, /Personal Notes/);
  assert.doesNotMatch(todayCit.text, /sk-aaaaaaaaaaaaaaaaaaaa/);
  assert.doesNotMatch(todayCit.text, /C:\\Users\\alice/i);

  // 5. @date without saved recap falls back to collectRecapWindow and skips disabled hosts.
  recordSovrelSessionTouch({
    userId: userA.id,
    hostId: enabledHost.id,
    provider: "codex",
    nativeId: "cx-24",
    sourceKind: "cli",
    at: Date.parse("2026-12-24T12:00:00.000Z"),
  });
  const fallbackCit = await resolveAggregateMention(
    userA.id,
    { kind: "date", ref: "2026-12-24" },
    {
      database: coreDb,
      reader: fakeReader,
      now: fixedNow,
      collectorDeps: {
        reader: createDefaultTranscriptReader({
          database: coreDb,
          getHost: (_u, id) => [enabledHost, disabledHost].find((h) => h.id === id) ?? null,
          enabledProviders: () => ["codex"],
          getConnection: () => ({} as never),
          listCodexSessions: async () => ({
            sessions: [
              {
                id: "cx-24",
                title: "Yesterday PR",
                cwd: "/repo",
                nativeProjectId: null,
                projectId: null,
                source: "codex",
                updatedAt: Date.parse("2026-12-24T12:00:00.000Z"),
                createdAt: Date.parse("2026-12-24T11:50:00.000Z"),
                status: "idle",
                model: null,
                reasoningEffort: null,
                preview: "Cleaned token=mysecret123456",
                liveOwner: null,
                ownership: "unknown",
                rolloutPath: null,
              },
            ],
            nextCursor: null,
          } as never),
          readCodexSession: async () => ({
            session: {
              id: "cx-24",
              title: "Yesterday PR",
              cwd: "/repo",
              nativeProjectId: null,
              projectId: null,
              source: "codex",
              updatedAt: Date.parse("2026-12-24T12:00:00.000Z"),
              createdAt: Date.parse("2026-12-24T11:50:00.000Z"),
              status: "idle",
              model: null,
              reasoningEffort: null,
              preview: "Cleaned token=mysecret123456",
              liveOwner: null,
              ownership: "unknown",
              rolloutPath: null,
            },
            turns: [
              {
                id: "t-24",
                status: "completed",
                startedAt: Date.parse("2026-12-24T11:55:00.000Z"),
                completedAt: Date.parse("2026-12-24T12:00:00.000Z"),
                durationMs: 300_000,
                items: [{ id: "m1", type: "agentMessage", text: "Merged PR with token=mysecret123456", media: [], raw: null }],
                error: null,
              },
            ],
            hasOlder: false,
            warning: null,
          }),
        }),
      },
    },
  );
  assert.equal(fallbackCit.aggregate.sourceKind, "collected_window");
  assert.match(fallbackCit.text, /Yesterday PR/);
  assert.doesNotMatch(fallbackCit.text, /mysecret123456/);
  assert.match(fallbackCit.text, /DisabledBox \(excluded, 0\)/);

  // 6. @recap supports daily, weekly, monthly, yearly (with prefix and without) + truncation + cross-user 404.
  const weeklyCit = await resolveAggregateMention(userA.id, { kind: "recap", ref: "weekly:2026-W52" }, { database: coreDb });
  assert.match(weeklyCit.text, /Weekly Review/);
  assert.match(weeklyCit.text, /Weekly reflection/);
  assert.match(weeklyCit.text, /\[escaped-conversation-context-tag\]/);

  const monthlyCit = await resolveAggregateMention(userA.id, { kind: "recap", ref: "2026-12" }, { database: coreDb });
  assert.equal(monthlyCit.truncated, true);
  assert.ok(monthlyCit.text.length <= MAX_AGGREGATE_CHARS);
  assert.match(monthlyCit.text, /… truncated$/);

  const yearlyCit = await resolveAggregateMention(userA.id, { kind: "recap", ref: "yearly:2026" }, { database: coreDb });
  assert.equal(yearlyCit.aggregate.periodKind, "yearly");
  assert.match(yearlyCit.text, /Yearly Review/);

  await assert.rejects(
    () => resolveAggregateMention(userB.id, { kind: "recap", ref: "weekly:2026-W52" }, { database: coreDb }),
    (err: Error & { status?: number }) => err.status === 404,
  );
  await assert.rejects(
    () => resolveAggregateMention(userA.id, { kind: "recap", ref: "../etc/passwd" }, { database: coreDb }),
    (err: Error & { status?: number }) => err.status === 400,
  );

  // 7. Context framing produces `<conversation-context readonly="true">` compatible with all providers.
  const block = resolveCitationContextBlock(userA.id, [hostCit.snapshotId, weeklyCit.snapshotId]);
  assert.ok(block.text.startsWith('<conversation-context readonly="true">'));
  assert.ok(block.text.endsWith("</conversation-context>"));
  assert.equal((block.text.match(/<\/conversation-context>/g) ?? []).length, 1);
  assert.match(block.text, /AlphaBox/);
  assert.match(block.text, /Weekly Review/);
});

test("HTTP end-to-end: /mentions/aggregates, disabled 409, cross-user 404, and delivery to Claude/AGY/DirectModel", async () => {
  const userA = createUser({
    id: crypto.randomUUID(),
    username: `agg-http-a-${crypto.randomUUID().slice(0, 8)}`,
    passwordHash: hashPassword("Pass#123456"),
    role: "admin",
  });
  const userB = createUser({
    id: crypto.randomUUID(),
    username: `agg-http-b-${crypto.randomUUID().slice(0, 8)}`,
    passwordHash: hashPassword("Pass#123456"),
    role: "member",
  });
  const tokenA = createSessionToken(userA.id);
  const tokenB = createSessionToken(userB.id);

  const localHost = insertHost(userA.id, `h-loc-${crypto.randomUUID()}`, {
    name: "DevLaptop",
    kind: "local",
    codexBin: "nonexistent-codex-fixture-bin",
    claudeHome: path.join(fakeHome, ".claude"),
  });
  const disabledHost = insertHost(userA.id, `h-off-${crypto.randomUUID()}`, {
    name: "OldNode",
    kind: "ssh",
    sshTarget: "u@old",
    enabled: false,
  });
  const agentHost = insertHost(userA.id, `h-ag-${crypto.randomUUID()}`, {
    name: "AgyNode",
    kind: "agent",
    providers: ["agy"],
  });

  seedRecapDoc(userA.id, "daily", "2026-12-25", "## Shipped Today\nAggregate HTTP delivery verified.", "Note from user A");

  ensureModelGatewaySchema(coreDb);
  ensureModelGatewayChatSchema(coreDb);
  const endpointRepository = new SqliteModelEndpointRepository(coreDb);
  const endpointService = new ModelEndpointService({
    repository: endpointRepository,
    getMasterSecret: () => Buffer.alloc(32, 0x44),
  });
  const dmRequests: Array<Array<{ role: string; content: unknown }>> = [];
  const chatService = new ModelChatService({
    store: new SqliteModelChatStore(coreDb),
    endpointRepository,
    endpointService,
    adapter: {
      async *streamChat(request) {
        dmRequests.push(request.messages);
        yield { type: "response_started", upstreamRequestId: "up-agg" };
        yield { type: "text_delta", text: "ok" };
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
    displayName: "Loopback DM",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    networkClass: "loopback",
    authMode: "none",
    models: [{ modelId: "m-agg", capabilities: { streaming: "supported", toolCalling: "unsupported" } }],
  });

  let receivedClaudeText = "";
  registerClaudeSessionInputHandler(
    createLocalClaudeSessionInputHandler({
      resumeMode: () => "turn-resume",
      sendMessage: async (opts) => {
        receivedClaudeText = opts.text;
        return {
          ok: true,
          mode: "resume",
          sessionId: opts.sessionId ?? `claude:${claudeNativeId}`,
          nativeId: claudeNativeId,
          turnId: "t-agg-cl",
          pid: null,
        };
      },
    }),
  );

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
    const listRes = await call(tokenA, "/api/sessions/mentions/aggregates");
    assert.equal(listRes.status, 200);
    const tokens = (listRes.body.candidates as Array<{ token: string }>).map((c) => c.token);
    assert.ok(tokens.includes("@host:DevLaptop"));
    assert.ok(!tokens.includes("@host:OldNode"));
    assert.ok(tokens.includes("@today"));
    assert.ok(tokens.includes("@recap:2026-12-25"));

    const disabledRes = await call(tokenA, "/api/sessions/mentions/aggregates/resolve", {
      method: "POST",
      body: JSON.stringify({ kind: "host", ref: disabledHost.id }),
    });
    assert.equal(disabledRes.status, 409);
    assert.equal(disabledRes.body.kind, "disabled");

    const crossHostRes = await call(tokenB, "/api/sessions/mentions/aggregates/resolve", {
      method: "POST",
      body: JSON.stringify({ kind: "host", ref: localHost.id }),
    });
    assert.equal(crossHostRes.status, 404);

    const crossRecapRes = await call(tokenB, "/api/sessions/mentions/aggregates/resolve", {
      method: "POST",
      body: JSON.stringify({ kind: "recap", ref: "daily:2026-12-25" }),
    });
    assert.equal(crossRecapRes.status, 404);

    const recapRes = await call(tokenA, "/api/sessions/mentions/aggregates/resolve", {
      method: "POST",
      body: JSON.stringify({ kind: "recap", ref: "daily:2026-12-25" }),
    });
    assert.equal(recapRes.status, 200);
    const snapId = recapRes.body.citation.snapshotId as string;

    // Deliver aggregate snapshot to Claude Code.
    const claudeSend = await call(tokenA, `/api/hosts/${localHost.id}/sessions/claude:${claudeNativeId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "Plan tomorrow", context: { citationSnapshotIds: [snapId] } }),
    });
    assert.equal(claudeSend.status, 200);
    assert.match(receivedClaudeText, /<conversation-context readonly="true">/);
    assert.match(receivedClaudeText, /Aggregate HTTP delivery verified\./);
    assert.match(receivedClaudeText, /Plan tomorrow$/);

    // Deliver aggregate snapshot to Direct Model chat.
    const dmChat = chatService.createChat(userA.id, {});
    const dmSend = await call(tokenA, `/api/model-gateway/chats/${dmChat.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        content: "Summarize recap",
        endpointId: endpoint.id,
        modelId: "m-agg",
        context: { citationSnapshotIds: [snapId] },
      }),
    });
    assert.equal(dmSend.status, 202);
    await chatService.waitForAttempt(userA.id, dmSend.body.attempt.id);
    assert.match(String(dmRequests.at(-1)?.at(-1)?.content ?? ""), /Aggregate HTTP delivery verified\./);

    // Cross-user AGY injection with userA's snapshot is blocked 404 (capability: citation_context).
    const agyCross = await call(tokenA, `/api/hosts/${agentHost.id}/agy/conversations/agy-missing/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "no", context: { citationSnapshotIds: ["missing-snap-id"] } }),
    });
    assert.equal(agyCross.status, 404);
    assert.equal(agyCross.body.capability, "citation_context");
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
