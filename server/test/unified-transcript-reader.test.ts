import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "unified-reader-test-"));
const dataDir = path.join(tmpRoot, "data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "unified-reader-test-secret-key-123456";

const { db: hubSqlite } = await import("../src/db/core.js");
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { ensureModelGatewayChatSchema } = await import("../src/modelGateway/chat/schema.js");
const {
  pathBasenameLabel,
  redactSecretPatterns,
  redactSensitiveText,
  redactTranscriptTurns,
} = await import("../src/sessions/redaction.js");
const {
  createDefaultTranscriptReader,
  DIRECT_MODEL_ID_PREFIX,
  TranscriptReaderError,
} = await import("../src/sessions/transcriptReader.js");
const { createDefaultExternalMcpBackend } = await import("../src/mcpServer/backend.js");
const sanitize = await import("../src/mcpServer/sanitize.js");
const { ExternalMcpDomainError } = await import("../src/mcpServer/types.js");
const { readSourceSessionContext } = await import("../src/sessions/handoffDispatch.js");
const { buildCitationContext, buildMentionCitation, readMention, rememberMentionCitation } = await import("../src/mentions.js");

test.after(() => {
  try {
    hubSqlite.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore */
  }
});

// Construct synthetic credentials dynamically to avoid false-positive secret scanners.
const SYNTH_PEM = [
  "-----BEGIN " + "PRIVATE KEY-----",
  "MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7",
  "-----END " + "PRIVATE KEY-----",
].join("\n");
const SYNTH_BEARER = "Bearer " + "abcdef1234567890abcdef";
const SYNTH_BASIC = "Basic " + "dXNlcjpzdXBlcnNlY3JldA==";
const SYNTH_JWT = "eyJhbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiIxMjM0NTY3ODkwIn0" + ".SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
const SYNTH_SK = "sk-" + "test1234567890abcdef123456";
const SYNTH_PK = "pk-" + "live1234567890abcdef123456";
const SYNTH_RK = "rk-" + "test1234567890abcdef123456";
const SYNTH_GH = "ghp_" + "1234567890abcdef123456";
const SYNTH_SLACK = "xoxb-" + "1234567890-abcdef";
const SYNTH_SVM = "svm_" + "abcdefghijklmno";
const SYNTH_AWS = "AKIA" + "IOSFODNN7EXAMPLE";
const SYNTH_WIN = "C:\\" + "Users\\alice\\secret-repo\\src\\app.ts";
const SYNTH_WIN_SPACE = "C:\\" + "Users\\Alice Smith\\docs\\notes.md";
const SYNTH_MAC = "/Users/" + "alice/dev/secret-app";
const SYNTH_LINUX = "/home/" + "alice/private/config.toml";

const alice = db.createUser({
  id: "tr-user-alice",
  username: "tr-alice",
  passwordHash: auth.hashPassword("alice-password-123"),
  role: "admin",
});
const bob = db.createUser({
  id: "tr-user-bob",
  username: "tr-bob",
  passwordHash: auth.hashPassword("bob-password-456"),
  role: "member",
});

function makeHost(
  userId: string,
  id: string,
  kind: "local" | "ssh" | "agent",
  extra: Partial<import("../src/db.js").HostConfig> = {},
): import("../src/db.js").HostRow {
  return {
    id,
    userId,
    config: { name: id, kind, enabled: true, ...extra },
    createdAt: 1,
    updatedAt: 1,
  };
}

function sampleTurn(
  id: string,
  userText: string,
  assistantText: string,
  startedAt: number | null = 1_760_000_000_000,
  completedAt: number | null = 1_760_000_005_000,
): import("../src/sessions/types.js").TranscriptTurn {
  return {
    id,
    status: "completed",
    startedAt,
    completedAt,
    durationMs: startedAt !== null && completedAt !== null ? completedAt - startedAt : null,
    items: [
      { id: `${id}-u`, type: "userMessage", text: userText, media: [], raw: null },
      { id: `${id}-a`, type: "agentMessage", text: assistantText, media: [], raw: null },
    ],
    error: null,
  };
}

function sampleSummary(id: string, title: string, cwd: string | null = SYNTH_WIN, updatedAt = 1_760_000_010_000) {
  return {
    id,
    title,
    cwd,
    nativeProjectId: null,
    projectId: null,
    source: "test",
    updatedAt,
    createdAt: updatedAt - 10_000,
    status: "idle" as const,
    model: "test-model",
    reasoningEffort: null,
    preview: `preview ${title}`,
    liveOwner: null,
    ownership: "unknown" as const,
    rolloutPath: null,
  };
}

test("redaction covers secrets, headers, JWT, query params, private IPv4, and OS home paths", () => {
  const raw = [
    SYNTH_PEM,
    "url=https://admin:hunter2@db.internal:5432/app",
    "ws=wss://user:pass@stream.example.invalid/ws",
    "q=https://example.invalid/api?key=k1&token=t2&api_key=ak3&secret=s4&password=p5&cookie=c6&session=se7&page=2",
    `Authorization: ${SYNTH_BEARER}`,
    `Authorization: ${SYNTH_BASIC}`,
    `jwt=${SYNTH_JWT}`,
    `${SYNTH_SK} ${SYNTH_PK} ${SYNTH_RK} ${SYNTH_GH} ${SYNTH_SLACK} ${SYNTH_SVM} ${SYNTH_AWS}`,
    "client_secret=supersecretvalue999 Cookie: sid=abcdef123456; theme=dark",
    "hosts: 10.0.0.5 172.16.10.20 192.168.1.42 100.64.1.2 169.254.169.254 keep 127.0.0.1 and 8.8.8.8",
    `paths: ${SYNTH_WIN} | ${SYNTH_WIN_SPACE} | ${SYNTH_MAC} | ${SYNTH_LINUX}`,
  ].join("\n");

  const scrubbed = redactSensitiveText(raw);
  for (const forbidden of [
    "PRIVATE KEY",
    "hunter2",
    "user:pass",
    "=k1",
    "=t2",
    "=ak3",
    "=s4",
    "=p5",
    "=c6",
    "=se7",
    "abcdef1234567890abcdef",
    "dXNlcjpzdXBlcnNlY3JldA==",
    "eyJhbGciOiJIUzI1NiJ9",
    SYNTH_SK,
    SYNTH_PK,
    SYNTH_RK,
    SYNTH_GH,
    SYNTH_SLACK,
    SYNTH_SVM,
    SYNTH_AWS,
    "supersecretvalue999",
    "sid=abcdef123456",
    "10.0.0.5",
    "172.16.10.20",
    "192.168.1.42",
    "100.64.1.2",
    "169.254.169.254",
    "alice",
    "Alice Smith",
  ]) {
    assert.equal(scrubbed.includes(forbidden), false, `leaked forbidden substring: ${forbidden}`);
  }
  assert.ok(scrubbed.includes("page=2"), "non-sensitive query parameter should stay intact");
  assert.equal(scrubbed.includes("127.0.0.1"), true, "loopback IPv4 should stay intact");
  assert.equal(scrubbed.includes("8.8.8.8"), true, "public IPv4 should stay intact");

  // Windows home regex must not greedily swallow prose before a later slash path.
  const prose = redactSensitiveText("C:\\Users\\alice failed reading /tmp/error.log");
  assert.equal(prose.includes("alice"), false);
  assert.ok(prose.includes("failed reading"), `expected prose preserved, got: ${prose}`);

  // Shared re-exports in mcpServer/sanitize.ts delegate to redaction.ts
  assert.equal(sanitize.redactSecretPatterns, redactSecretPatterns);
  assert.equal(sanitize.pathBasenameLabel, pathBasenameLabel);
  assert.equal(sanitize.redactExternalText(SYNTH_LINUX).includes("alice"), false);
  assert.equal(pathBasenameLabel(SYNTH_WIN), "app.ts");
  assert.equal(pathBasenameLabel(`/repo/${SYNTH_SK}`), "[REDACTED_SECRET]");

  // redactTranscriptTurns scrubs item text/name/output and turn error
  const redactedTurns = redactTranscriptTurns([
    {
      id: "t1",
      items: [{ type: "commandExecution", name: SYNTH_SK, text: SYNTH_BEARER, output: SYNTH_WIN }],
      error: `failed ${SYNTH_LINUX}`,
    },
  ]);
  assert.equal(redactedTurns[0]!.items[0]!.name, "[REDACTED_SECRET]");
  assert.equal(redactedTurns[0]!.items[0]!.text, "Bearer [REDACTED]");
  assert.equal(redactedTurns[0]!.items[0]!.output!.includes("alice"), false);
  assert.equal(redactedTurns[0]!.error!.includes("alice"), false);
});

test("unified reader covers codex (rpc/cache/offline), claude-code (local/pending/unsupported), paseo, and AGY (acp/local/ssh/agent)", async () => {
  const localHost = makeHost(alice.id, "local-1", "local", { providers: ["codex", "claude-code", "agy"] });
  const sshHost = makeHost(alice.id, "ssh-1", "ssh", { providers: ["codex", "claude-code", "agy"], sshTarget: "user@ssh" });
  const agentHost = makeHost(alice.id, "agent-1", "agent", { providers: ["agy"] });
  const agentClaudeHost = makeHost(alice.id, "agent-claude-1", "agent", { providers: ["codex", "claude-code", "agy"] });
  const disabledHost = makeHost(alice.id, "disabled-1", "local", { enabled: false });
  const bobHost = makeHost(bob.id, "bob-1", "local");
  const hosts = new Map([
    [localHost.id, localHost],
    [sshHost.id, sshHost],
    [agentHost.id, agentHost],
    [agentClaudeHost.id, agentClaudeHost],
    [disabledHost.id, disabledHost],
    [bobHost.id, bobHost],
  ]);

  let codexLiveFail = false;
  let agentOnline = true;
  let agentHistoryError: Error | null = null;
  let pendingActiveOwner: { userId: string; hostId: string } = { userId: alice.id, hostId: localHost.id };
  const fakeAgentCalls: string[] = [];

  const reader = createDefaultTranscriptReader({
    database: new DatabaseSync(":memory:"),
    getHost: (userId, hostId) => {
      const h = hosts.get(hostId);
      return h && h.userId === userId ? h : null;
    },
    getConnection: (_u, host) => ({ host } as unknown as import("../src/rpc/host-connection.js").HostConnection),
    listCodexSessions: async () => {
      if (codexLiveFail) throw new Error("rpc connection closed");
      return {
        sessions: [sampleSummary("cx-1", "Codex Thread", SYNTH_WIN, 5000)],
        nextCursor: null,
      };
    },
    readCodexSession: async () => {
      if (codexLiveFail) throw new Error("rpc connection closed");
      return {
        session: sampleSummary("cx-1", `Codex ${SYNTH_SK}`, SYNTH_WIN, 5000),
        turns: [sampleTurn("cx-t1", `hi ${SYNTH_BEARER}`, `ok ${SYNTH_LINUX}`, 1_760_000_000, 1_760_000_005)],
        nextCursor: null,
        warning: null,
      };
    },
    cachedCodexSession: (_h, sid) =>
      sid === "cx-cached"
        ? {
            session: sampleSummary("cx-cached", "Cached Codex", null, 4000),
            turns: [sampleTurn("c1", "cached q", "cached a")],
            nextCursor: null,
            warning: null,
          }
        : null,
    discoverClaude: async () => [
      { ...sampleSummary("claude:c-1", "Claude Chat", SYNTH_MAC, 6000), provider: "claude-code", nativeId: "c-1" },
    ],
    readClaude: async (_cfg, nativeId) => ({
      session: sampleSummary(`claude:${nativeId}`, "Claude Read", SYNTH_MAC, 6000),
      turns: [sampleTurn("cl-t1", "claude q", "claude a", 1_760_000_010_000, null)],
      nextCursor: null,
      warning: null,
    }),
    getPendingClaudeSession: (sid) =>
      sid === "claude:pending-1"
        ? {
            nativeId: "pending-1",
            title: "Pending Claude",
            cwd: SYNTH_MAC,
            hostId: localHost.id,
            userId: alice.id,
            createdAt: 1,
            updatedAt: 1,
            model: null,
            effort: null,
            permissionMode: null,
          }
        : sid === "claude:pending-bob"
          ? {
              nativeId: "pending-bob",
              title: "Bob Pending Secret",
              cwd: SYNTH_MAC,
              hostId: localHost.id,
              userId: bob.id,
              createdAt: 1,
              updatedAt: 1,
              model: null,
              effort: null,
              permissionMode: null,
            }
          : null,
    getActiveClaudeTurn: (nativeId) =>
      nativeId === "pending-1"
        ? { userId: pendingActiveOwner.userId, hostId: pendingActiveOwner.hostId, turn: sampleTurn("pend-t1", "running q", "") }
        : undefined,
    getAcpSession: (_u, hostId, cid) =>
      hostId === agentHost.id && cid === "acp-1" ? ({ id: "acp-1" } as never) : null,
    listAcpSessions: (_u, hostId) => (hostId === agentHost.id ? [{ id: "acp-1" } as never] : []),
    snapshotAcp: () => ({
      session: sampleSummary("agy:acp-1", "ACP Live", null, 9000),
      turns: [sampleTurn("acp-t1", "acp q", "acp a")],
      usage: null,
      configOptions: [],
      availableCommands: [],
    }),
    discoverLocalAgy: () => [
      {
        ...sampleSummary("agy:loc-1", "Local AGY", SYNTH_WIN, 7000),
        provider: "agy",
        conversationId: "loc-1",
        nativeId: "loc-1",
        archived: false,
        internal: false,
        numSteps: 2,
        turnCount: 1,
        tokenUsage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
        externalBusy: false,
        canDirectResume: true,
      },
    ],
    readLocalAgy: (sid) => ({
      session: {
        ...sampleSummary(sid, "Local AGY", SYNTH_WIN, 7000),
        provider: "agy",
        conversationId: "loc-1",
        nativeId: "loc-1",
        archived: false,
        internal: false,
        numSteps: 2,
        turnCount: 1,
        tokenUsage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
        externalBusy: false,
        canDirectResume: true,
      },
      turns: [sampleTurn("la-t1", "local agy q", "local agy a")],
      nextCursor: null,
      warning: null,
    }),
    discoverRemoteAgy: async () => [
      {
        ...sampleSummary("agy:rem-1", "SSH AGY", SYNTH_LINUX, 8000),
        provider: "agy",
        conversationId: "rem-1",
        nativeId: "rem-1",
        archived: false,
        internal: false,
        externalBusy: false,
        canDirectResume: false,
      },
    ],
    readRemoteAgy: async (_cfg, cid) =>
      cid === "rem-1"
        ? {
            session: sampleSummary("agy:rem-1", "SSH AGY", SYNTH_LINUX, 8000),
            turns: [sampleTurn("ra-t1", "remote q", "remote a")],
            nextCursor: null,
            warning: null,
          }
        : null,
    getAgentSession: () => (agentOnline ? ({} as never) : null),
    listAgy: async () => ({
      conversations: [
        {
          id: "agy:ag-1",
          conversationId: "ag-1",
          title: "Agent AGY",
          preview: "agent preview",
          workspace: SYNTH_LINUX,
          workspaces: [],
          updatedAt: 8500,
          numSteps: 3,
          internal: false,
          archived: false,
          nativeProjectId: null,
          projectId: null,
          dbBytes: 100,
          status: "idle",
          provider: "agy",
        },
      ],
      warning: null,
    }),
    callAgentAgy: async (_s, _h, action) => {
      fakeAgentCalls.push(action);
      if (agentHistoryError) throw agentHistoryError;
      return {
        turns: [{ id: "ag-t1", status: "completed", startedAt: 100, completedAt: 200, items: [{ id: "i1", type: "userMessage", text: "agent q" }] }],
      };
    },
    listLocalPaseo: () => [
      {
        ...sampleSummary("paseo:p-1", "Paseo Mirror", SYNTH_WIN, 3000),
        provider: "codex",
        paseoProvider: "codex",
        underlyingProvider: "codex",
        underlyingSessionId: null,
        agentId: "p-1",
        nativeId: "paseo:p-1",
        source: "paseo",
        ownership: "linked-readonly",
      },
    ],
    readLocalPaseo: (sid) => ({
      session: sampleSummary(sid, "Paseo Mirror", SYNTH_WIN, 3000),
      turns: [sampleTurn("p-t1", "paseo q", "paseo a")],
      nextCursor: null,
      warning: null,
    }),
  });

  // 1. Cross-user & disabled host isolation
  await assert.rejects(
    () => reader.listSessions(alice.id, { hostId: bobHost.id }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "not_found" && e.status === 404,
  );
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: disabledHost.id, sessionId: "cx-1" }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "host_disabled" && e.status === 409,
  );

  // 2. Local list aggregates codex + claude-code + agy + paseo and search matches basename (not full home path)
  const localList = await reader.listSessions(alice.id, { hostId: localHost.id });
  assert.deepEqual(
    localList.sessions.map((s) => `${s.provider}:${s.backend}`).sort(),
    ["agy:agy-local", "claude-code:claude-transcript", "codex:codex-rpc", "paseo:paseo-local"],
  );
  const byBasename = await reader.listSessions(alice.id, { hostId: localHost.id, search: "app.ts" });
  assert.ok(byBasename.sessions.length >= 2);
  const byHomePath = await reader.listSessions(alice.id, { hostId: localHost.id, search: "alice" });
  assert.equal(byHomePath.sessions.length, 0, "search must not leak or match full OS home directory paths");

  // 3. Codex live RPC (epoch seconds normalized) + redaction strips rawTurns/rawSummary
  const codexRead = await reader.readSession(alice.id, { hostId: localHost.id, sessionId: "cx-1", redact: true });
  assert.equal(codexRead.backend, "codex-rpc");
  assert.equal(codexRead.redacted, true);
  assert.equal(codexRead.rawTurns, undefined);
  assert.equal(codexRead.rawSummary, undefined);
  assert.equal(codexRead.cwd, "app.ts");
  assert.equal(codexRead.turns[0]!.startedAt, 1_760_000_000_000);
  assert.equal(codexRead.turns[0]!.completedAt, 1_760_000_005_000);
  assert.equal(codexRead.turns[0]!.timestampApproximate, false);
  assert.equal(JSON.stringify(codexRead).includes(SYNTH_SK), false);
  assert.equal(JSON.stringify(codexRead).includes("alice"), false);

  // 4. Codex cache fallback + preferCache + offline error
  const cachedDirect = await reader.readSession(alice.id, { hostId: localHost.id, sessionId: "cx-cached", turns: 1, preferCache: true });
  assert.equal(cachedDirect.backend, "codex-cache");
  codexLiveFail = true;
  const cachedFallback = await reader.readSession(alice.id, { hostId: localHost.id, sessionId: "cx-cached", turns: 5 });
  assert.equal(cachedFallback.backend, "codex-cache");
  assert.ok(cachedFallback.warnings.length === 1);
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: localHost.id, sessionId: "cx-1" }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "upstream_failed",
  );
  codexLiveFail = false;

  // 5. Partial failure during list degrades gracefully with warning
  codexLiveFail = true;
  const degradedList = await reader.listSessions(alice.id, { hostId: localHost.id });
  assert.ok(degradedList.warnings.some((w) => w.startsWith("codex:")));
  assert.ok(degradedList.sessions.some((s) => s.provider === "claude-code"));
  codexLiveFail = false;

  // 6. Claude-code (local, missing completedAt -> timestampApproximate=true, pending ownership, provider_disabled, unsupported_host)
  const claudeRead = await reader.readSession(alice.id, { hostId: localHost.id, sessionId: "claude:c-1" });
  assert.equal(claudeRead.backend, "claude-transcript");
  assert.equal(claudeRead.turns[0]!.completedAt, null);
  assert.equal(claudeRead.turns[0]!.timestampApproximate, true);
  const claudePending = await reader.readSession(alice.id, { hostId: localHost.id, sessionId: "claude:pending-1" });
  assert.equal(claudePending.turns[0]!.items[0]!.text, "running q");
  // Cross-user pending Claude session must return not_found (404).
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: localHost.id, sessionId: "claude:pending-bob" }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "not_found" && e.status === 404,
  );
  // Wrong hostId for pending Claude session must return not_found (404).
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: sshHost.id, sessionId: "claude:pending-1" }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "not_found" && e.status === 404,
  );
  // Mismatched active turn userId/hostId must be omitted from pending session read.
  pendingActiveOwner = { userId: bob.id, hostId: localHost.id };
  const claudePendingMismatchUser = await reader.readSession(alice.id, { hostId: localHost.id, sessionId: "claude:pending-1" });
  assert.equal(claudePendingMismatchUser.turns.length, 0);
  pendingActiveOwner = { userId: alice.id, hostId: sshHost.id };
  const claudePendingMismatchHost = await reader.readSession(alice.id, { hostId: localHost.id, sessionId: "claude:pending-1" });
  assert.equal(claudePendingMismatchHost.turns.length, 0);
  pendingActiveOwner = { userId: alice.id, hostId: localHost.id };
  // Disabled provider returns provider_disabled (409); enabled provider on unsupported host returns unsupported_host (409).
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: agentHost.id, sessionId: "claude:c-1" }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "provider_disabled" && e.status === 409,
  );
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: agentClaudeHost.id, sessionId: "claude:c-1" }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "unsupported_host" && e.status === 409,
  );

  // 7. AGY across ACP, local, SSH, agent (read-only history only, never start/send!)
  const agyAcp = await reader.readSession(alice.id, { hostId: agentHost.id, sessionId: "agy:acp-1" });
  assert.equal(agyAcp.backend, "agy-acp");
  const agyLocal = await reader.readSession(alice.id, { hostId: localHost.id, sessionId: "agy:loc-1" });
  assert.equal(agyLocal.backend, "agy-local");
  const agySsh = await reader.readSession(alice.id, { hostId: sshHost.id, sessionId: "agy:rem-1" });
  assert.equal(agySsh.backend, "agy-ssh");
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: sshHost.id, sessionId: "agy:missing" }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "not_found",
  );
  const agyAgent = await reader.readSession(alice.id, { hostId: agentHost.id, sessionId: "agy:ag-1" });
  assert.equal(agyAgent.backend, "agy-agent");
  assert.deepEqual(fakeAgentCalls, ["history"], "agent read must be strictly read-only history");
  agentHistoryError = new Error("agent history boom");
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: agentHost.id, sessionId: "agy:ag-1" }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "upstream_failed" && e.status === 502,
  );
  agentHistoryError = new Error("the agent is not connected");
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: agentHost.id, sessionId: "agy:ag-1" }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "host_offline" && e.status === 409,
  );
  agentHistoryError = null;
  agentOnline = false;
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: agentHost.id, sessionId: "agy:ag-1" }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "host_offline" && e.status === 409,
  );
  const offlineAgentList = await reader.listSessions(alice.id, { hostId: agentHost.id, providers: ["agy"] });
  assert.ok(offlineAgentList.sessions.some((s) => s.backend === "agy-acp"));
  assert.ok(offlineAgentList.warnings.some((w) => w.includes("not connected")));

  // 8. Paseo local read-only mirror + 404 on SSH
  const paseoRead = await reader.readSession(alice.id, { hostId: localHost.id, sessionId: "paseo:p-1" });
  assert.equal(paseoRead.backend, "paseo-local");
  assert.equal(paseoRead.readOnly, true);
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: sshHost.id, sessionId: "paseo:p-1" }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "not_found",
  );
});

test("direct-model SQLite reader safely handles missing tables and enforces strict userId isolation", async () => {
  const memDb = new DatabaseSync(":memory:");
  const host = makeHost(alice.id, "dm-host-1", "local");
  const bobHost = makeHost(bob.id, "dm-host-bob", "local");
  const reader = createDefaultTranscriptReader({
    database: memDb,
    getHost: (u, id) => {
      if (id === host.id && u === alice.id) return host;
      if (id === bobHost.id && u === bob.id) return bobHost;
      return null;
    },
    listCodexSessions: async () => ({ sessions: [], nextCursor: null }),
    discoverClaude: async () => [],
    discoverLocalAgy: () => [],
    listLocalPaseo: () => [],
  });

  // Tables not initialized yet -> graceful empty list and 404 read
  const emptyList = await reader.listSessions(alice.id, { hostId: host.id, providers: ["direct-model"] });
  assert.deepEqual(emptyList.sessions, []);
  assert.deepEqual(emptyList.warnings, []);
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: host.id, sessionId: `${DIRECT_MODEL_ID_PREFIX}c1` }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "not_found",
  );

  // Initialize real schema + seed users/chats/messages/attempts
  memDb.exec("CREATE TABLE users (id TEXT PRIMARY KEY)");
  memDb.prepare("INSERT INTO users (id) VALUES (?), (?)").run(alice.id, bob.id);
  ensureModelGatewayChatSchema(memDb);

  memDb.prepare("INSERT INTO model_gateway_chats VALUES (?, ?, ?, NULL, ?, ?)").run(alice.id, "chat-a", `Alice ${SYNTH_SK}`, 1_760_000_001_000, 1_760_000_003_000);
  memDb.prepare("INSERT INTO model_gateway_chats VALUES (?, ?, ?, NULL, ?, ?)").run(bob.id, "chat-b", "Bob Private", 1_760_000_001_000, 1_760_000_004_000);
  memDb.prepare("INSERT INTO model_gateway_messages VALUES (?, ?, ?, 'user', ?, 'att-1', 'op-1', ?)").run(alice.id, "m1", "chat-a", `Q1 ${SYNTH_BEARER}`, 1_760_000_001_100);
  memDb.prepare("INSERT INTO model_gateway_messages VALUES (?, ?, ?, 'assistant', ?, 'att-1', 'op-1', ?)").run(alice.id, "m2", "chat-a", `A1 ${SYNTH_LINUX}`, 1_760_000_001_500);
  memDb.prepare("INSERT INTO model_gateway_messages VALUES (?, ?, ?, 'user', ?, NULL, NULL, ?)").run(alice.id, "m3", "chat-a", "Q2 open turn", 1_760_000_002_500);
  memDb.prepare("INSERT INTO model_gateway_messages VALUES (?, ?, ?, 'user', ?, NULL, NULL, ?)").run(bob.id, "mb1", "chat-b", "Bob secret message", 1_760_000_002_000);
  memDb.prepare(`INSERT INTO model_gateway_attempts VALUES (?, 'att-1', 'chat-a', 'm1', 'm2', 'op-1', 'h', '{"assistantId":null,"revision":null,"displayName":null,"systemPrompt":"","temperature":null,"maxOutputTokens":null}', 'ep', 'gpt-test', 1, 1, 'completed', 'stop', NULL, NULL, NULL, 0, 1760000001100, 1760000001150, 1760000001500)`).run(alice.id);

  const aliceList = await reader.listSessions(alice.id, { hostId: host.id, providers: ["direct-model"] });
  assert.equal(aliceList.sessions.length, 1);
  assert.equal(aliceList.sessions[0]!.id, `${DIRECT_MODEL_ID_PREFIX}chat-a`);
  assert.equal(aliceList.sessions[0]!.model, "gpt-test");
  assert.equal(aliceList.sessions[0]!.readOnly, true);

  const aliceRead = await reader.readSession(alice.id, {
    hostId: host.id,
    sessionId: `${DIRECT_MODEL_ID_PREFIX}chat-a`,
    redact: true,
  });
  assert.equal(aliceRead.backend, "direct-model-sqlite");
  assert.equal(aliceRead.turns.length, 2);
  assert.equal(aliceRead.turns[0]!.timestampApproximate, false);
  assert.equal(aliceRead.turns[0]!.startedAt, 1_760_000_001_100);
  assert.equal(aliceRead.turns[0]!.completedAt, 1_760_000_001_500);
  assert.equal(aliceRead.turns[1]!.timestampApproximate, true);
  assert.equal(aliceRead.turns[1]!.completedAt, null);
  assert.equal(JSON.stringify(aliceRead).includes(SYNTH_SK), false);
  assert.equal(JSON.stringify(aliceRead).includes("abcdef1234567890abcdef"), false);
  assert.equal(JSON.stringify(aliceRead).includes("alice"), false);

  // Cross-user isolation: Alice cannot read Bob's chat
  await assert.rejects(
    () => reader.readSession(alice.id, { hostId: host.id, sessionId: `${DIRECT_MODEL_ID_PREFIX}chat-b` }),
    (e: unknown) => e instanceof TranscriptReaderError && e.code === "not_found" && e.status === 404,
  );
  memDb.close();
});

test("turn normalization strips reasoning/binary payloads, normalizes timestamps, and consumer bridges preserve contracts", async () => {
  const bigBase64 = "data:image/png;base64," + "A".repeat(120);
  const host = makeHost(alice.id, "norm-host", "local");
  const reader = createDefaultTranscriptReader({
    database: new DatabaseSync(":memory:"),
    getHost: (u, id) => (u === alice.id && id === host.id ? host : null),
    readCodexSession: async () => ({
      session: sampleSummary("cx-norm", "Norm", SYNTH_WIN, 1_760_000_009_999),
      turns: [
        {
          id: "t-missing-both",
          status: "completed",
          startedAt: null,
          completedAt: null,
          durationMs: null,
          error: null,
          items: [
            { id: "u1", type: "userMessage", text: `img ${bigBase64}`, media: [{ kind: "image", url: "/m/1" }], raw: null },
            { id: "r1", type: "reasoning", text: "hidden chain of thought", media: [], raw: null },
            {
              id: "c1",
              type: "commandExecution",
              text: "ls -la",
              media: [],
              tool: {
                type: "commandExecution",
                name: "shell",
                namespace: null,
                callId: "c1",
                status: "completed",
                arguments: { secret: SYNTH_SK },
                argumentsText: null,
                command: "ls -la",
                cwd: SYNTH_WIN,
                exitCode: 0,
                durationMs: 10,
                output: "secret tool output",
                stdout: null,
                stderr: null,
                error: null,
                tools: null,
                truncated: false,
              },
              raw: { secret: SYNTH_SK },
            },
          ],
        },
        {
          id: "t-only-end",
          status: "completed",
          startedAt: null,
          completedAt: 1_760_000_020_000,
          durationMs: null,
          error: null,
          items: [],
        },
      ],
      nextCursor: null,
      warning: null,
    }),
  });

  // Default read omits tool output, reasoning text, raw payload, and base64 blobs
  const safe = await reader.readSession(alice.id, { hostId: host.id, sessionId: "cx-norm" });
  assert.equal(safe.turns[0]!.timestampApproximate, true);
  assert.equal(safe.turns[0]!.startedAt, 1_760_000_009_999);
  assert.equal(safe.turns[0]!.items[0]!.text, "img [omitted binary payload]");
  assert.equal(safe.turns[0]!.items[0]!.hasMedia, true);
  assert.equal(safe.turns[0]!.items[0]!.mediaCount, 1);
  assert.equal(safe.turns[0]!.items[1]!.text, undefined);
  assert.equal(safe.turns[0]!.items[2]!.name, "shell");
  assert.equal(safe.turns[0]!.items[2]!.status, "completed");
  assert.equal(safe.turns[0]!.items[2]!.output, undefined);
  assert.equal(JSON.stringify(safe.turns).includes("hidden chain of thought"), false);
  assert.equal(JSON.stringify(safe.turns).includes("secret tool output"), false);
  assert.equal(JSON.stringify(safe.turns).includes(SYNTH_SK), false);
  assert.equal(safe.turns[1]!.timestampApproximate, true);
  assert.equal(safe.turns[1]!.startedAt, 1_760_000_020_000);

  // includeToolOutput=true restores bounded output (used by External MCP backend)
  const withOutput = await reader.readSession(alice.id, { hostId: host.id, sessionId: "cx-norm", includeToolOutput: true });
  assert.equal(withOutput.turns[0]!.items[2]!.output, "secret tool output");

  // External MCP backend maps TranscriptReaderError -> ExternalMcpDomainError
  const realHost = db.insertHost(alice.id, "mcp-bridge-host", { name: "bridge", kind: "local" });
  const mcpBackend = createDefaultExternalMcpBackend({
    transcriptReader: {
      listSessions: async () => {
        throw new TranscriptReaderError("provider_disabled", "disabled", 409);
      },
      readSession: async () => {
        throw new TranscriptReaderError("not_found", "missing", 404);
      },
    },
  });
  await assert.rejects(
    () => mcpBackend.listSessions(alice.id, { hostId: realHost.id, limit: 10 }),
    (e: unknown) => e instanceof ExternalMcpDomainError && e.code === "provider_disabled" && e.status === 409,
  );
  await assert.rejects(
    () => mcpBackend.readSession(alice.id, { hostId: realHost.id, sessionId: "x", turns: 5 }),
    (e: unknown) => e instanceof ExternalMcpDomainError && e.code === "not_found" && e.status === 404,
  );

  // Mention citation & context redact secrets and OS home paths
  const citation = buildMentionCitation(
    { providerId: "codex", hostId: host.id, nativeId: "t-sec" },
    sampleSummary("t-sec", `Title ${SYNTH_SK}`),
    [sampleTurn("t1", `ask ${SYNTH_BEARER}`, `ans ${SYNTH_LINUX}`)],
  );
  assert.equal(citation.summary.title.includes(SYNTH_SK), false);
  assert.equal(citation.text.includes("abcdef1234567890abcdef"), false);
  assert.equal(citation.text.includes("alice"), false);
  rememberMentionCitation(alice.id, citation);
  const ctx = buildCitationContext(alice.id, [citation.snapshotId]);
  assert.equal(ctx.text.includes("alice"), false);
  assert.equal(ctx.text.includes(SYNTH_SK), false);

  // Issue #571 removed the old Claude Code 409 guard: readMention now routes through UnifiedTranscriptReader.
  await assert.rejects(
    () => readMention(alice.id, host, "claude-code", "c-1"),
    (e: unknown) => e instanceof Error && /host not found/i.test(e.message),
  );

  // readSourceSessionContext swallows errors gracefully
  const emptyCtx = await readSourceSessionContext(alice.id, makeHost(alice.id, "missing-host", "local"), "nope", "codex");
  assert.deepEqual(emptyCtx, { provider: "codex", title: null, cwd: null, turns: [] });
});
