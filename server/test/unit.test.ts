import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { MentionCitation } from "../../web/src/lib/api.ts";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

test("compiled server modules load", () => {
  assert.ok(fs.existsSync(path.join(distDir, "index.js")));
});

test("slash commands are identified without intercepting inline slash text", async () => {
  const { isNativeSlashCommandCandidate } = await import(
    "../../web/src/lib/inputSemantics.ts"
  );
  assert.equal(isNativeSlashCommandCandidate("/model"), true);
  assert.equal(isNativeSlashCommandCandidate("  /permissions full"), true);
  assert.equal(isNativeSlashCommandCandidate("/home/project/file"), false);
  assert.equal(isNativeSlashCommandCandidate("/Users/example/project"), false);
  assert.equal(isNativeSlashCommandCandidate("Explain /model to me"), false);
  assert.equal(isNativeSlashCommandCandidate(""), false);
});

test("mention chips keep a frozen-safe view and block unsupported sends", async () => {
  const { mentionChipView, mentionSendError } = await import(
    "../../web/src/lib/mentions.ts"
  );
  const citation: MentionCitation = {
    snapshotId: "550e8400-e29b-41d4-a716-446655440010",
    readOnly: true,
    snapshotState: "live",
    capturedAt: 1700000000000,
    frozenAt: null,
    identity: { providerId: "codex", hostId: "host-1", nativeId: "thread-1" },
    identityKey: 'conversation:v1:["codex","default","host-1","thread-1"]',
    source: {
      providerId: "codex",
      hostId: "host-1",
      nativeId: "thread-1",
      href: "/api/hosts/host-1/sessions/thread-1",
    },
    summary: {
      title: "Source conversation",
      preview: " line one \n line two ",
      workspaceId: null,
      updatedAt: 1700000000000,
      status: "idle",
    },
    turns: [],
    items: [
      { turnId: "turn-1", itemId: "item-1", type: "userMessage", text: "hello" },
      { turnId: "turn-1", itemId: "item-2", type: "agentMessage", text: "world" },
    ],
    text: "User: hello\n\nAssistant: world",
    truncated: false,
    omittedItemIds: [],
  };
  const view = mentionChipView(citation, "dev-box");
  assert.equal(view.title, "Source conversation");
  assert.equal(view.source, "Codex · dev-box");
  assert.equal(view.preview, "line one line two");
  assert.equal(view.snapshot, "Live snapshot");
  assert.equal(view.itemCount, 2);
  assert.equal(mentionSendError(1), null);
  assert.match(mentionSendError(1, false) ?? "", /not supported by this provider/);
  assert.equal(mentionSendError(0), null);

  const frozen = mentionChipView(
    {
      ...citation,
      snapshotState: "frozen",
      frozenAt: 1700000001000,
      summary: { ...citation.summary, preview: "x".repeat(200) },
    },
    null,
  );
  assert.equal(frozen.source, "Codex · host-1");
  assert.equal(frozen.snapshot, "Frozen snapshot");
  assert.equal(frozen.preview.length, 161);
  assert.ok(frozen.preview.endsWith("…"));
});

test("password hashing round-trips and rejects wrong passwords", async () => {
  const { hashPassword, verifyPassword } = await import(distModule("auth.js"));
  const stored = hashPassword("correct horse battery staple");
  assert.equal(verifyPassword("correct horse battery staple", stored), true);
  assert.equal(verifyPassword("wrong password", stored), false);
  assert.equal(verifyPassword("correct horse battery staple", "not-a-hash"), false);
});

test("session token is signed and expires", async () => {
  const { createSessionToken, readSessionToken } = await import(distModule("auth.js"));
  const token = createSessionToken("user-1");
  const payload = readSessionToken(token);
  assert.equal(payload?.uid, "user-1");
  assert.ok((payload?.exp ?? 0) > Date.now());
  assert.equal(readSessionToken(`${token}tampered`), null);
  assert.equal(readSessionToken(undefined), null);
});

test("mention citations freeze only after an authorized read", async () => {
  const {
    buildCitationContext,
    buildMentionCitation,
    frozenMentionCitation,
    rememberMentionCitation,
  } = await import(distModule("mentions.js"));
  const identity = {
    providerId: "codex",
    hostId: "host-mention",
    nativeId: "thread-mention",
  };
  const citation = buildMentionCitation(
    identity,
    {
      id: "thread-mention",
      title: "Mention fixture",
      cwd: null,
      nativeProjectId: null,
      projectId: null,
      source: null,
      updatedAt: 10,
      createdAt: 5,
      status: "idle",
      model: null,
      reasoningEffort: null,
      preview: "fixture",
      liveOwner: null,
      ownership: "unknown",
      rolloutPath: null,
    },
    [{
      id: "turn-mention",
      status: "completed",
      startedAt: 10,
      completedAt: 20,
      durationMs: 10,
      error: null,
      items: [
        { id: "user-mention", type: "userMessage", text: "question", media: [], raw: null },
        { id: "tool-mention", type: "commandExecution", text: "secret", media: [], raw: null },
        { id: "assistant-mention", type: "agentMessage", text: "answer", media: [], raw: null },
      ],
    }],
  );
  assert.equal(citation.snapshotState, "live");
  assert.match(citation.snapshotId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(citation.items.map((entry) => entry.itemId), [
    "user-mention",
    "assistant-mention",
  ]);
  assert.doesNotMatch(citation.text, /secret/);

  assert.equal(frozenMentionCitation("user-mention", citation.identityKey), null);
  rememberMentionCitation("user-mention", citation);
  const frozen = frozenMentionCitation("user-mention", citation.identityKey);
  assert.equal(frozen?.snapshotState, "frozen");
  assert.equal(frozen?.capturedAt, citation.capturedAt);
  assert.ok((frozen?.frozenAt ?? 0) >= citation.capturedAt);
  assert.equal(frozenMentionCitation("other-user", citation.identityKey), null);

  const context = buildCitationContext("user-mention", [citation.snapshotId]);
  assert.match(context.text, /\[Workspace citation context\]/);
  assert.match(context.text, /question/);
  assert.match(context.text, /answer/);
  assert.doesNotMatch(context.text, /secret/);
  assert.equal(context.citations[0]?.snapshotState, "frozen");
  assert.equal(context.citations[0]?.identityKey, citation.identityKey);
  assert.throws(
    () => buildCitationContext("other-user", [citation.snapshotId]),
    /snapshot was not found/,
  );
});

test("media detection covers the formats the console renders", async () => {
  const { mediaKindOf } = await import(distModule("sessions.js"));
  assert.equal(mediaKindOf("C:/tmp/a.png"), "image");
  assert.equal(mediaKindOf("/tmp/demo.mp4"), "video");
  assert.equal(mediaKindOf("/tmp/voice.mp3"), "audio");
  assert.equal(mediaKindOf("/tmp/notes.txt"), null);
});

test("telemetry expiry labels describe the cache window", async () => {
  const { formatTelemetryExpiry } = await import("../../web/src/lib/format.ts");
  const now = 1_700_000_000_000;
  assert.equal(formatTelemetryExpiry(null), "");
  assert.equal(formatTelemetryExpiry(now + 15_000, now), "15 秒后过期");
  assert.equal(formatTelemetryExpiry(now + 90_000, now), "2 分钟后过期");
  assert.equal(formatTelemetryExpiry(now, now), "已过期");
  assert.equal(formatTelemetryExpiry(now, now + 1_000), "已过期");
});

test("host telemetry cache reuses a fresh sample until it expires", async () => {
  const { sampleHostTelemetry, clearHostTelemetry } = await import(distModule("telemetry.js"));
  const host = {
    id: "cache-local",
    userId: "cache-user",
    config: { name: "cache local", kind: "local" },
    createdAt: 0,
    updatedAt: 0,
  };
  clearHostTelemetry(host.userId, host.id);

  const sampledAt = 1_000_000;
  const first = await sampleHostTelemetry(host.userId, host, sampledAt);
  assert.equal(first.status, "fresh");
  assert.equal(first.sampledAt, sampledAt);
  assert.equal(first.expiresAt, sampledAt + 15_000);

  const cached = await sampleHostTelemetry(host.userId, host, sampledAt + 14_000);
  assert.equal(cached.sampledAt, first.sampledAt, "a read inside the cache window must reuse the sample");
  assert.equal(cached.expiresAt, first.expiresAt, "cache reuse must keep the original expiry");
  assert.deepEqual(cached.memory, first.memory);

  const refreshed = await sampleHostTelemetry(host.userId, host, sampledAt + 16_000);
  assert.equal(refreshed.status, "fresh");
  assert.equal(refreshed.sampledAt, sampledAt + 16_000);
  assert.equal(refreshed.expiresAt, sampledAt + 31_000);

  clearHostTelemetry(host.userId, host.id);
});

test("host telemetry reports unsupported host kinds without sampling", async () => {
  const { sampleHostTelemetry, clearHostTelemetry } = await import(distModule("telemetry.js"));
  const host = {
    id: "cache-ws",
    userId: "cache-user",
    config: { name: "cache ws", kind: "ws", wsUrl: "ws://127.0.0.1:1" },
    createdAt: 0,
    updatedAt: 0,
  };
  clearHostTelemetry(host.userId, host.id);

  const telemetry = await sampleHostTelemetry(host.userId, host, 2_000_000);
  assert.equal(telemetry.status, "unsupported");
  assert.equal(telemetry.sampledAt, null);
  assert.equal(telemetry.expiresAt, null);
  assert.equal(telemetry.memory, null);
  assert.equal(telemetry.cpuPercent, null);

  clearHostTelemetry(host.userId, host.id);
});

test("host telemetry maps sampler failures to offline and stale", async () => {
  const { sampleHostTelemetry, clearHostTelemetry } = await import(distModule("telemetry.js"));
  const host = {
    id: "cache-fail",
    userId: "cache-user",
    config: { name: "cache fail", kind: "ssh", sshTarget: "fixture" },
    createdAt: 0,
    updatedAt: 0,
  };
  clearHostTelemetry(host.userId, host.id);

  const failing = () => Promise.reject(new Error("fixture unreachable"));
  const offline = await sampleHostTelemetry(host.userId, host, 3_000_000, failing);
  assert.equal(offline.status, "offline");
  assert.equal(offline.sampledAt, null);
  assert.equal(offline.expiresAt, null);
  assert.equal(offline.error, "fixture unreachable");

  clearHostTelemetry(host.userId, host.id);
  const healthy = (config: { name: string; kind: string }, now: number) => ({
    status: "fresh",
    sampledAt: now,
    expiresAt: now + 15_000,
    cpuPercent: 12.5,
    load1: 0.5,
    cpuCount: 4,
    memory: { usedBytes: 512, totalBytes: 1024, percent: 50 },
    disk: { mount: "/", usedBytes: 256, totalBytes: 1024, percent: 25 },
    gpu: null,
    error: null,
  });
  const fresh = await sampleHostTelemetry(host.userId, host, 3_000_000, healthy);
  assert.equal(fresh.status, "fresh");
  assert.equal(fresh.sampledAt, 3_000_000);

  const stale = await sampleHostTelemetry(host.userId, host, 3_016_000, failing);
  assert.equal(stale.status, "stale");
  assert.equal(stale.sampledAt, 3_000_000, "stale must keep the last good sample time");
  assert.equal(stale.expiresAt, 3_016_000, "stale marks the sample expired now");
  assert.equal(stale.cpuPercent, 12.5, "stale must keep the last good readings");
  assert.equal(stale.error, "fixture unreachable");

  clearHostTelemetry(host.userId, host.id);
});

test("probe failures map to stable kinds without exposing paths", async () => {
  const probe = await import(distModule("probe.js"));
  const transport = await import(distModule("rpc/transport.js"));

  assert.equal(probe.classifyProbeFailure(new Error("login required"), "offline").kind, "auth-required");
  assert.equal(probe.classifyProbeFailure(new Error("boom"), "auth-required").kind, "auth-required");
  assert.equal(
    probe.classifyProbeFailure(new Error("ssh authentication failed"), "offline").kind,
    "auth-required",
  );
  assert.equal(
    probe.classifyProbeFailure(
      new Error("ssh: Permission denied (publickey,password)."),
      "offline",
    ).kind,
    "auth-required",
  );
  assert.equal(
    probe.classifyProbeFailure(new Error("Permission denied"), "offline").kind,
    "internal",
  );
  assert.equal(
    probe.classifyProbeFailure(new Error("ssh host key verification failed"), "auth-required").kind,
    "host-key",
  );
  assert.equal(
    probe.classifyProbeFailure(
      new Error("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!"),
      "offline",
    ).kind,
    "host-key",
  );
  assert.equal(
    probe.classifyProbeFailure(new Error("initialize timed out after 25000ms"), "offline").kind,
    "timeout",
  );
  assert.equal(
    probe.classifyProbeFailure(new Error("managed Codex app-server did not become ready"), "offline").kind,
    "timeout",
  );
  assert.equal(
    probe.classifyProbeFailure(new Error("codex app-server exited with code 127"), "offline").kind,
    "cli-missing",
  );
  assert.equal(
    probe.classifyProbeFailure(new Error("spawn C:\\tools\\codex.exe ENOENT"), "offline").kind,
    "cli-missing",
  );
  assert.equal(
    probe.classifyProbeFailure(
      new Error("Codex CLI not found. Set CODEX_HUB_CODEX_BIN or install Codex CLI."),
      "offline",
    ).kind,
    "cli-missing",
  );
  assert.equal(
    probe.classifyProbeFailure(
      new transport.RpcError("initialize", "bad request", -32600),
      "offline",
    ).kind,
    "protocol-error",
  );
  assert.equal(
    probe.classifyProbeFailure(new Error("cannot open ws://127.0.0.1:1"), "offline").kind,
    "unreachable",
  );
  assert.equal(
    probe.classifyProbeFailure(new Error("SSH local forward exited with code 255"), "offline").kind,
    "unreachable",
  );
  // Real ChildProcess exit/close strings from StdioTransport and WebSocketTransport.
  assert.equal(
    probe.classifyProbeFailure(new Error("app-server exited (code=255, signal=none)"), "offline").kind,
    "unreachable",
  );
  assert.equal(
    probe.classifyProbeFailure(new Error("websocket error at ws://127.0.0.1:1"), "offline").kind,
    "unreachable",
  );
  assert.equal(
    probe.classifyProbeFailure(new Error("transport closed"), "offline").kind,
    "unreachable",
  );
  // Common OpenSSH stderr wording must map to unreachable, not internal.
  assert.equal(
    probe.classifyProbeFailure(
      new Error("ssh: connect to host fixture port 22: Connection refused"),
      "offline",
    ).kind,
    "unreachable",
  );
  assert.equal(
    probe.classifyProbeFailure(
      new Error("ssh: Could not resolve hostname fixture: Name or service not known"),
      "offline",
    ).kind,
    "unreachable",
  );
  assert.equal(
    probe.classifyProbeFailure(
      new Error("ssh: connect to host fixture port 22: Connection timed out"),
      "offline",
    ).kind,
    "timeout",
  );
  assert.equal(
    probe.classifyProbeFailure(new Error("app-server exited (code=127, signal=none)"), "offline").kind,
    "cli-missing",
  );
  // A missing Gateway ssh binary must not be reported as a missing Host CLI.
  assert.equal(
    probe.classifyProbeFailure(new Error("spawn ssh ENOENT"), "offline").kind,
    "internal",
  );
  assert.equal(probe.classifyProbeFailure(new Error("boom"), "offline").kind, "internal");

  const missing = probe.classifyProbeFailure(new Error("spawn C:\\tools\\codex.exe ENOENT"), "offline");
  assert.equal(missing.detail, "codex CLI was not found on the host");
  assert.ok(!missing.detail.includes("codex.exe"));

  assert.equal(probe.redactAbsolutePaths("cannot open ws://127.0.0.1:1"), "cannot open ws://127.0.0.1:1");
  assert.equal(
    probe.redactAbsolutePaths("cannot open ws://host/control"),
    "cannot open ws://host/control",
  );
  assert.equal(probe.redactAbsolutePaths("spawn C:\\tools\\codex.exe ENOENT"), "spawn <path> ENOENT");
  assert.equal(probe.redactAbsolutePaths("open /tmp/codex-app-server.log"), "open <path>");
  assert.equal(probe.redactAbsolutePaths(null), null);
});

test("shared API vocabulary keeps provider, ownership and error values stable", async () => {
  const contracts = await import(distModule("contracts.js"));
  assert.deepEqual(contracts.PROVIDER_IDS, ["codex", "agy", "claude-code"]);
  assert.deepEqual(contracts.PROVIDER_CAPABILITIES, [
    "discover",
    "read",
    "stream",
    "send",
    "interrupt",
    "imageInput",
    "approval",
    "fork",
    "slash",
    "mention",
    "terminal",
  ]);
  assert.deepEqual(contracts.SESSION_OWNERSHIPS, [
    "hub-owned",
    "native-external",
    "linked-readonly",
    "unknown",
  ]);
  assert.equal(contracts.supportsIdempotency("POST", "/api/hosts"), true);
  assert.equal(contracts.supportsIdempotency("PATCH", "/hosts/host-1"), true);
  assert.equal(contracts.supportsIdempotency("POST", "/api/projects"), true);
  assert.equal(contracts.supportsIdempotency("POST", "/api/workspaces"), true);
  assert.equal(contracts.supportsIdempotency("PATCH", "/api/workspaces/workspace-1"), true);
  assert.equal(contracts.supportsIdempotency("PATCH", "/api/sessions/state"), true);
  assert.equal(contracts.supportsIdempotency("GET", "/api/hosts"), false);
  assert.equal(contracts.supportsIdempotency("POST", "/api/agents"), false);
  assert.equal(contracts.supportsIdempotency("POST", "/api/hosts/host-1/services"), false);
  assert.equal(contracts.supportsIdempotency("POST", "/api/hosts/host-1/probe"), false);
  assert.equal(
    contracts.supportsIdempotency("POST", "/api/hosts/host-1/providers/codex/probe"),
    false,
  );
  assert.equal(
    contracts.supportsIdempotency("POST", "/api/hosts/host-1/providers/claude-code/probe"),
    false,
  );
  assert.equal(
    contracts.supportsIdempotency("POST", "/api/hosts/host-1/sessions/thread-1/exec"),
    false,
  );
  assert.equal(contracts.supportsIdempotency("POST", "/api/auth/login"), false);
  assert.equal(contracts.apiErrorCodeForStatus(401), "unauthenticated");
  assert.equal(contracts.apiErrorCodeForStatus(404), "not_found");
  assert.equal(contracts.apiErrorCodeForStatus(502), "upstream_failed");
});

test("Claude discovery reads bounded metadata and leaves native session state unknown", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-index-fixture-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, "projects", "C--fixture");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(
    path.join(project, "session-1.jsonl"),
    [
      JSON.stringify({
        type: "user",
        timestamp: "2026-11-27T10:00:00.000Z",
        cwd: "C:\\fixture",
        slug: "Fixture Session",
        message: { role: "user", content: [{ type: "text", text: "first request" }] },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-27T10:01:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "response" }] },
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-11-27T10:02:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "latest request" }] },
      }),
      "{truncated",
    ].join("\n"),
  );

  const { discoverClaudeSessionsFromHome } = await import(distModule("claude.js"));
  const sessions = discoverClaudeSessionsFromHome(home);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.id, "claude:session-1");
  assert.equal(sessions[0]?.provider, "claude-code");
  assert.equal(sessions[0]?.title, "Fixture Session");
  assert.equal(sessions[0]?.cwd, "C:\\fixture");
  assert.equal(sessions[0]?.preview, "latest request");
  assert.equal(sessions[0]?.status, "unknown");
  assert.equal(sessions[0]?.ownership, "linked-readonly");
});

test("conversation identity keys remain stable and collision-resistant across tuple fields", async () => {
  const { conversationIdentityKey, parseConversationIdentityKey } = await import(
    distModule("contracts.js")
  );
  const identity = {
    providerId: "codex",
    hostId: "host:one",
    nativeId: "thread:one",
  };
  const key = conversationIdentityKey(identity);
  assert.equal(
    key,
    'conversation:v1:["codex","default","host:one","thread:one"]',
  );
  assert.equal(
    conversationIdentityKey({ ...identity, providerInstanceId: "default" }),
    key,
  );
  assert.equal(
    conversationIdentityKey({ ...identity, providerInstanceId: "   " }),
    key,
  );
  assert.notEqual(conversationIdentityKey({ ...identity, providerId: "agy" }), key);
  assert.notEqual(conversationIdentityKey({ ...identity, hostId: "host:two" }), key);
  assert.notEqual(conversationIdentityKey({ ...identity, nativeId: "thread:two" }), key);
  assert.notEqual(
    conversationIdentityKey({ ...identity, providerInstanceId: "work" }),
    key,
  );
  assert.notEqual(
    conversationIdentityKey({
      providerId: "codex",
      hostId: "host:one",
      nativeId: "thread:one",
    }),
    conversationIdentityKey({
      providerId: "codex",
      hostId: "host",
      nativeId: "one:thread:one",
    }),
  );

  // Archive provenance stores identity keys in SQLite, so parsing must reject
  // anything that is not exactly the versioned tuple shape.
  assert.deepEqual(parseConversationIdentityKey(key), {
    providerId: "codex",
    providerInstanceId: "default",
    hostId: "host:one",
    nativeId: "thread:one",
  });
  assert.equal(parseConversationIdentityKey("thread:one"), null);
  assert.equal(parseConversationIdentityKey("conversation:v1:not json"), null);
  assert.equal(parseConversationIdentityKey("conversation:v1:[1,2,3]"), null);
  assert.equal(
    parseConversationIdentityKey('conversation:v1:["unknown","default","h","n"]'),
    null,
  );
  assert.equal(
    parseConversationIdentityKey('conversation:v1:["codex","default","","n"]'),
    null,
  );
  assert.equal(
    parseConversationIdentityKey('conversation:v1:["codex","default","h","n","extra"]'),
    null,
  );
});

test("idempotency middleware does not execute an active operation twice", async (t) => {
  const database = await import(distModule("db.js"));
  const userId = crypto.randomUUID();
  const user = database.createUser({
    id: userId,
    username: `idempotency-${userId}`,
    passwordHash: "test-only",
    role: "member",
  });
  t.after(() => database.deleteUser(userId));

  const { idempotencyContract } = await import(distModule("idempotency.js"));
  const operationId = crypto.randomUUID();
  const input = { name: "active operation", kind: "local" };
  const headers = new Map([
    ["content-type", "application/json"],
    ["idempotency-key", operationId],
  ]);
  const request = {
    method: "POST",
    path: "/api/hosts",
    originalUrl: "/api/hosts",
    body: input,
    get: (name) => headers.get(name.toLowerCase()),
    user,
  };
  const createResponse = () => {
    const responseHeaders = new Map();
    const listeners = new Map();
    const response = {
      statusCode: 200,
      body: undefined,
      status(status) {
        this.statusCode = status;
        return this;
      },
      setHeader(name, value) {
        responseHeaders.set(name.toLowerCase(), String(value));
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
      once(event, listener) {
        listeners.set(event, listener);
        return this;
      },
    };
    return { response, responseHeaders, listeners };
  };

  const first = createResponse();
  let nextCalls = 0;
  idempotencyContract(request, first.response, () => {
    nextCalls += 1;
  });
  assert.equal(nextCalls, 1);

  const concurrent = createResponse();
  idempotencyContract(request, concurrent.response, () => {
    nextCalls += 1;
  });
  assert.equal(nextCalls, 1);
  assert.equal(concurrent.response.statusCode, 202);
  assert.equal(concurrent.response.body.code, "operation_in_progress");
  assert.equal(concurrent.responseHeaders.get("retry-after"), "1");

  first.response.json({ host: { id: "host-1" } });
  const replay = createResponse();
  idempotencyContract(request, replay.response, () => {
    nextCalls += 1;
  });
  assert.equal(nextCalls, 1);
  assert.equal(replay.response.statusCode, 200);
  assert.deepEqual(replay.response.body, { host: { id: "host-1" } });
  assert.equal(replay.responseHeaders.get("idempotency-replayed"), "true");
});

test("session summary distinguishes ownership from active writer", async () => {
  const { mapThread } = await import(distModule("sessions.js"));
  const session = mapThread({
    id: "thread-1",
    source: "desktop",
    projectId: "native-project-1",
  });
  assert.equal(session.liveOwner, null);
  assert.equal(session.ownership, "unknown");
  assert.equal(session.nativeProjectId, "native-project-1");
  assert.equal(session.projectId, "native-project-1");

  const preferred = mapThread({
    id: "thread-2",
    nativeProjectId: "native-project-2",
    projectId: "legacy-project-value",
  });
  assert.equal(preferred.nativeProjectId, "native-project-2");
  assert.equal(preferred.projectId, "native-project-2");
});

test("session discovery forwards bounded list and does not infer loaded ownership", async () => {
  const { listSessions } = await import(distModule("sessions.js"));
  const calls: Array<{ method: string; timeoutMs: number | undefined }> = [];
  const connection = {
    host: { id: "host-1", config: { kind: "local" } },
    async request(method: string, _params: unknown, timeoutMs?: number) {
      calls.push({ method, timeoutMs });
      return method === "thread/list"
        ? { data: [{ id: "thread-1", name: "Fixture thread" }] }
        : { data: [] };
    },
  };

  const result = await listSessions(connection, {
    limit: 10,
    requestTimeoutMs: 15_000,
    ownershipTimeoutMs: 2_000,
  });

  assert.deepEqual(result.sessions.map((session: { id: string }) => session.id), ["thread-1"]);
  assert.deepEqual(calls, [{ method: "thread/list", timeoutMs: 15_000 }]);
  assert.equal(result.sessions[0]!.liveOwner, null);
});

test("rollout scan finds the active turn and its items", async () => {
  const { scanRollout } = await import(distModule("rollout.js"));
  const lines = [
    {
      timestamp: "2026-11-25T00:00:00.000Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-1" },
    },
    {
      timestamp: "2026-11-25T00:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: { type: "AgentMessage", id: "item-1", content: [{ type: "Text", text: "hello" }] },
      },
    },
  ].map((entry) => JSON.stringify(entry));
  const snapshot = scanRollout(lines.join("\n"), "host-1", "/repo");
  assert.equal(snapshot.running, true);
  assert.equal(snapshot.turnId, "turn-1");
  const turn = snapshot.turns.find((entry) => entry.id === "turn-1");
  assert.equal(turn?.items[0]?.text, "hello");
  assert.equal(turn?.items[0]?.type, "agentMessage");
});

test("rollout scan skips harness context without dropping user text", async () => {
  const { scanRollout } = await import(distModule("rollout.js"));
  const lines = [
    {
      timestamp: "2026-11-25T00:00:00.000Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-context" },
    },
    {
      timestamp: "2026-11-25T00:00:01.000Z",
      type: "response_item",
      payload: {
        type: "message",
        id: "context-1",
        role: "user",
        content: [{ type: "input_text", text: "# AGENTS.md instructions" }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ["agents_md.instructions", "environments.environment_context"],
          content_item_metadata: [
            { provenance: { type: "agents_md" } },
            { provenance: { type: "harness", hook: false } },
          ],
        },
      },
    },
    {
      timestamp: "2026-11-25T00:00:02.000Z",
      type: "response_item",
      payload: {
        type: "message",
        id: "user-1",
        role: "user",
        content: [{ type: "input_text", text: "real user text" }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ["user.text"],
          content_item_metadata: [{ provenance: { type: "user" } }],
        },
      },
    },
    {
      timestamp: "2026-11-25T00:00:03.000Z",
      type: "response_item",
      payload: {
        type: "message",
        id: "agent-1",
        role: "assistant",
        content: [{ type: "output_text", text: "agent reply" }],
      },
    },
  ].map((entry) => JSON.stringify(entry));
  const snapshot = scanRollout(lines.join("\n"), "host-1", "/repo");
  const turn = snapshot.turns.find((entry) => entry.id === "turn-context");
  assert.deepEqual(
    turn?.items.map((item) => ({ id: item.id, type: item.type, text: item.text })),
    [
      { id: "user-1", type: "userMessage", text: "real user text" },
      { id: "agent-1", type: "agentMessage", text: "agent reply" },
    ],
  );
});

test("service proxy policy scopes redirect paths and cookies by proxy mode", async () => {
  const policy = await import(distModule("serviceProxyPolicy.js"));

  assert.equal(policy.serviceLoopbackScheme(), "http");
  assert.equal(
    policy.stripHubAuthCookies(
      "ch_session=hub; app_session=1; Ch_Service=service; theme=dark",
    ),
    "app_session=1; theme=dark",
  );
  assert.equal(policy.stripHubAuthCookies("ch_service=service"), "");

  const upstreamHeaders: Array<[string, string]> = [
    ["set-cookie", "app_session=1"],
    ["set-cookie", "theme=dark"],
    ["location", "/login"],
    ["content-length", "42"],
    ["x-service", "kept"],
  ];

  const pathPrefix = policy.serviceProxyResponseHeaders(
    upstreamHeaders,
    "path-prefix",
    "service-1",
  );
  assert.deepEqual(pathPrefix.headers, [
    ["location", "/svc/service-1/login"],
    ["x-service", "kept"],
  ]);
  assert.deepEqual(pathPrefix.cookies, []);

  const hostname = policy.serviceProxyResponseHeaders(
    upstreamHeaders,
    "hostname",
    "service-1",
  );
  assert.deepEqual(hostname.headers, [
    ["location", "/login"],
    ["x-service", "kept"],
  ]);
  assert.deepEqual(hostname.cookies, ["app_session=1", "theme=dark"]);

  assert.equal(
    policy.serviceRedirectLocation("https://example.test/login", "service-1", "path-prefix"),
    null,
  );
  assert.equal(
    policy.serviceRedirectLocation("/svc/service-1/login", "service-1", "path-prefix"),
    "/svc/service-1/login",
  );
});

test("service proxy policy blocks cross-origin redirects and unsafe hostname cookies", async () => {
  const policy = await import(distModule("serviceProxyPolicy.js"));

  assert.equal(
    policy.serviceRedirectLocation("//evil.test/login", "service-1", "hostname"),
    "/evil.test/login",
  );
  assert.equal(
    policy.serviceRedirectLocation("/\\evil.test/login", "service-1", "hostname"),
    "/evil.test/login",
  );
  assert.equal(
    policy.serviceRedirectLocation("///evil.test/login", "service-1", "hostname"),
    "/evil.test/login",
  );
  assert.equal(
    policy.serviceRedirectLocation("\\\\evil.test/login", "service-1", "hostname"),
    "/evil.test/login",
  );
  assert.equal(
    policy.serviceRedirectLocation("/\t/evil.test/login", "service-1", "hostname"),
    "/evil.test/login",
  );
  assert.equal(
    policy.serviceRedirectLocation("//evil.test/login", "service-1", "path-prefix"),
    "/svc/service-1/evil.test/login",
  );
  assert.equal(
    policy.serviceRedirectLocation("http://localhost:3000/login", "service-1", "hostname"),
    null,
  );
  assert.equal(
    policy.serviceRedirectLocation("https:\\\\evil.test/login", "service-1", "path-prefix"),
    null,
  );

  assert.equal(
    policy.sanitizeHostnameServiceCookie("ch_session=attacker; Path=/; Domain=.hub.test"),
    null,
  );
  assert.equal(
    policy.sanitizeHostnameServiceCookie("Ch_Service=attacker; Path=/; Domain=hub.test"),
    null,
  );
  assert.equal(
    policy.sanitizeHostnameServiceCookie(
      "app_session=ok; Path=/; HttpOnly; Domain=.hub.test; SameSite=Lax",
    ),
    "app_session=ok; Path=/; HttpOnly; SameSite=Lax",
  );

  const hostname = policy.serviceProxyResponseHeaders(
    [
      ["location", "//evil.test/login"],
      ["set-cookie", "ch_session=attacker"],
      ["set-cookie", "ch_service=attacker"],
      ["set-cookie", "app_session=ok; Domain=.hub.test; SameSite=Lax"],
      ["set-cookie", "ch_session_extra=kept"],
    ],
    "hostname",
    "service-1",
  );
  assert.deepEqual(hostname.headers, [["location", "/evil.test/login"]]);
  assert.deepEqual(hostname.cookies, [
    "app_session=ok; SameSite=Lax",
    "ch_session_extra=kept",
  ]);
});
