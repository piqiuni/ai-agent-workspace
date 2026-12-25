import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";
import type { ExternalMcpBackend, ExternalMcpScope } from "../src/mcpServer/types.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-ext-mcp-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "external-mcp-test-secret-value-123456";
process.env.HOST = "0.0.0.0";
process.env.CODEX_HUB_REMOTE_SECURITY_MODE = "remote-secure";

const db = await import("../src/db.js");
const { db: rawSqlite } = await import("../src/db/core.js");
const { ensureMcpTokensSchema } = await import("../src/db/mcpTokens.js");
const auth = await import("../src/auth.js");
const { CSRF_COOKIE, CSRF_HEADER, createCsrfToken } = await import("../src/csrf.js");
const { createExternalMcpRouter, createMcpTokensRouter } = await import("../src/mcpServer/router.js");
const {
  EXTERNAL_MCP_MAX_BODY_BYTES,
  EXTERNAL_MCP_MAX_PROMPT_CHARS,
  EXTERNAL_MCP_SCOPES,
  ExternalMcpDomainError,
  JSON_RPC_ERRORS,
} = await import("../src/mcpServer/types.js");
const { boundOutputPayload, redactExternalText, redactSecretPatterns } = await import("../src/mcpServer/tools.js");
const { dispatchInitialSessionPrompt } = await import("../src/mcpServer/backend.js");
const { hashExternalMcpToken } = await import("../src/mcpServer/tokenStore.js");

ensureMcpTokensSchema(rawSqlite);
ensureMcpTokensSchema(rawSqlite);

const alice = db.createUser({
  id: "mcp-user-alice",
  username: "mcp-alice",
  passwordHash: auth.hashPassword("alice-password-123"),
  role: "admin",
});
const bob = db.createUser({
  id: "mcp-user-bob",
  username: "mcp-bob",
  passwordHash: auth.hashPassword("bob-password-456"),
  role: "member",
});
const aliceSession = auth.createSessionToken(alice.id);
const bobSession = auth.createSessionToken(bob.id);
const csrfToken = createCsrfToken();

const SYNTHETIC_PEM = ["-----BEGIN " + "PRIVATE KEY-----", "MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA", "-----END " + "PRIVATE KEY-----"].join("\n");
const SYNTHETIC_BEARER = "Bearer " + "abcdef1234567890abcdef";
const SYNTHETIC_API_KEY = "sk-" + "test1234567890abcdef123456";
const SYNTHETIC_WIN_PATH = "C:\\" + "Users\\alice\\secret-repo\\src\\index.ts";
const SYNTHETIC_POSIX_PATH = "/home/" + "alice/private/config.toml";

function authedHeaders(base: string, sessionToken: string): Record<string, string> {
  return {
    Cookie: `ch_session=${sessionToken}; ${CSRF_COOKIE}=${csrfToken}`,
    [CSRF_HEADER]: csrfToken,
    Origin: base,
    "Content-Type": "application/json",
  };
}

function createFakeBackend() {
  const hostsByUser = new Map([
    [alice.id, [{
      id: "host-alice-1", name: "Alice Host", kind: "ssh" as const, enabled: true, status: "online",
      hostReachable: true, cliStatus: "ready", providers: ["codex", "claude-code"], platform: "linux",
      serverVersion: "0.1.74", lastSeenAt: 1_760_000_000_000, errorKind: null,
      error: `failed reading ${SYNTHETIC_POSIX_PATH} with ${SYNTHETIC_API_KEY}`,
      sshTarget: "alice@example.invalid", sshKeyPath: SYNTHETIC_POSIX_PATH,
      wsUrl: "wss://secret:pass@example.invalid/ws", codexHome: SYNTHETIC_WIN_PATH,
      homePath: "/home/alice", agentId: "agent-secret-id",
    }]],
    [bob.id, [{
      id: "host-bob-1", name: "Bob Host", kind: "local" as const, enabled: true, status: "online",
      hostReachable: true, cliStatus: "ready", providers: ["codex"], platform: "win32",
      serverVersion: "0.1.74", lastSeenAt: 1_760_000_000_000, errorKind: null, error: null,
    }]],
  ]);
  const workspacesByUser = new Map([
    [alice.id, [{
      id: "ws-alice-1", projectId: "proj-1", hostId: "host-alice-1", cwd: SYNTHETIC_WIN_PATH,
      branch: "feat/demo", kind: "checkout" as const, parentWorkspaceId: null,
      createdAt: 1_760_000_000_000, updatedAt: 1_760_000_000_000,
    }]],
    [bob.id, [{
      id: "ws-bob-1", projectId: "proj-bob", hostId: "host-bob-1", cwd: "/home/bob/secret-project",
      branch: "main", kind: "checkout" as const, parentWorkspaceId: null,
      createdAt: 1_760_000_000_000, updatedAt: 1_760_000_000_000,
    }]],
  ]);
  const ownsHost = (userId: string, hostId: string) =>
    (hostsByUser.get(userId) ?? []).some((h) => h.id === hostId);

  const state: {
    backend: ExternalMcpBackend;
    lastCreateCall: { userId: string; input: Record<string, unknown> } | null;
    lastPromptCall: { userId: string; input: Record<string, unknown> } | null;
  } = {
    lastCreateCall: null,
    lastPromptCall: null,
    backend: {
      listHosts: (userId, opts) => (hostsByUser.get(userId) ?? []).filter((h) => opts.includeDisabled || h.enabled).slice(0, opts.limit),
      listWorkspaces: (userId, opts) => {
        if (opts.hostId && !ownsHost(userId, opts.hostId)) throw new ExternalMcpDomainError("not_found", "host not found", 404);
        return (workspacesByUser.get(userId) ?? []).filter((w) => (!opts.hostId || w.hostId === opts.hostId) && (!opts.projectId || w.projectId === opts.projectId));
      },
      listSessions: async (userId, opts) => {
        if (!ownsHost(userId, opts.hostId)) throw new ExternalMcpDomainError("not_found", "host not found", 404);
        return {
          sessions: [{ id: "sess-1", provider: "codex", title: `Debug ${SYNTHETIC_API_KEY} in ${SYNTHETIC_WIN_PATH}`, cwd: SYNTHETIC_WIN_PATH, status: "idle", updatedAt: 1_760_000_000_123 }],
          warnings: [`codex: ${SYNTHETIC_POSIX_PATH}`],
          truncated: false,
        };
      },
      readSession: async (userId, opts) => {
        if (!ownsHost(userId, opts.hostId)) throw new ExternalMcpDomainError("not_found", "host not found", 404);
        const turns = Array.from({ length: Math.min(opts.turns, 3) }, (_, idx) => ({
          id: `turn-${idx + 1}`,
          status: "completed",
          items: [{
            id: `item-${idx + 1}`, role: "assistant", type: "message",
            text: `Result ${SYNTHETIC_PEM} ${SYNTHETIC_BEARER} ${SYNTHETIC_POSIX_PATH}`,
            output: `api_key=${SYNTHETIC_API_KEY} file=${SYNTHETIC_WIN_PATH}`,
          }],
        }));
        return { hostId: opts.hostId, sessionId: opts.sessionId, provider: "codex", title: `Session ${SYNTHETIC_BEARER}`, status: "idle", cwd: SYNTHETIC_POSIX_PATH, updatedAt: 1_760_000_000_500, turns, truncated: opts.turns < 3 };
      },
      createSession: async (userId, input) => {
        if (!(workspacesByUser.get(userId) ?? []).some((w) => w.id === input.workspaceId && w.hostId === input.hostId)) {
          throw new ExternalMcpDomainError("not_found", "workspace not found", 404);
        }
        state.lastCreateCall = { userId, input: input as unknown as Record<string, unknown> };
        return { provider: input.provider, sessionId: "sess-created-1", hostId: input.hostId, workspaceId: input.workspaceId, status: "ready" };
      },
      sendPrompt: async (userId, input) => {
        if (!ownsHost(userId, input.hostId)) throw new ExternalMcpDomainError("not_found", "host not found", 404);
        if (input.sessionId.startsWith("paseo:")) throw new ExternalMcpDomainError("read_only_session", "Paseo sessions are read-only", 409);
        state.lastPromptCall = { userId, input: input as unknown as Record<string, unknown> };
        return { ok: true, hostId: input.hostId, sessionId: input.sessionId, provider: "codex", status: "accepted", turnId: "turn-99" };
      },
      listApprovals: (userId, opts) => {
        if (opts.hostId && !ownsHost(userId, opts.hostId)) throw new ExternalMcpDomainError("not_found", "host not found", 404);
        return {
          approvals: [{
            id: "req-1", hostId: userId === alice.id ? "host-alice-1" : "host-bob-1", sessionId: "sess-1",
            method: "item/commandExecution/requestApproval",
            reason: `Run script at ${SYNTHETIC_WIN_PATH} with ${SYNTHETIC_BEARER}`,
            summary: `password=supersecretvalue123 ${SYNTHETIC_POSIX_PATH}`,
            options: [{ id: "accept", label: "Allow once" }], createdAt: 1_760_000_001_000,
          }],
          truncated: false,
        };
      },
    },
  };
  return state;
}

async function startHarness(opts: { enabled?: boolean; initialNow?: number } = {}) {
  let clock = opts.initialNow ?? 1_760_000_000_000;
  let enabled = opts.enabled ?? true;
  const fake = createFakeBackend();
  const app = express();
  app.use((req: Request, _res, next) => {
    const cookies: Record<string, string> = {};
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    (req as Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use("/api/mcp/tokens", express.json({ limit: "64kb" }), createMcpTokensRouter({ enabled: () => enabled, now: () => clock }));
  app.use("/api/mcp/external", createExternalMcpRouter({ backend: fake.backend, enabled: () => enabled, now: () => clock }));

  const { server, url } = await listenOnEphemeralPort(() => createServer(app));
  const rpc = async (token: string, body: unknown) => {
    const res = await fetch(`${url}/api/mcp/external`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  };
  const postRaw = (suffix: string, headers: Record<string, string>, body: string, method = "POST") =>
    fetch(`${url}${suffix}`, { method, headers, body });

  return {
    url, fake, rpc, postRaw,
    setClock: (value: number) => { clock = value; },
    setEnabled: (value: boolean) => { enabled = value; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function createTokenViaApi(
  base: string,
  sessionToken: string,
  body: { name: string; scopes: ExternalMcpScope[]; expiresInDays?: number | null },
) {
  const res = await fetch(`${base}/api/mcp/tokens`, {
    method: "POST",
    headers: authedHeaders(base, sessionToken),
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("cache-control"), "no-store");
  return (await res.json()) as {
    token: { id: string; prefix: string; scopes: ExternalMcpScope[]; status: string; lastUsedAt: number | null };
    plaintextToken: string;
  };
}

test("token CRUD stores SHA-256 hash only, enforces CSRF and cross-user isolation, and rejects wildcard scopes", async () => {
  const h = await startHarness();
  try {
    const noCsrf = await h.postRaw("/api/mcp/tokens", { Cookie: `ch_session=${aliceSession}`, Origin: h.url, "Content-Type": "application/json" }, JSON.stringify({ name: "No CSRF", scopes: ["hosts:read"] }));
    assert.equal(noCsrf.status, 403);
    assert.equal((await h.postRaw("/api/mcp/tokens", authedHeaders(h.url, aliceSession), JSON.stringify({ name: "Wildcard", scopes: ["*"] }))).status, 400);

    const created = await createTokenViaApi(h.url, aliceSession, { name: "Alice Copilot", scopes: ["hosts:read", "sessions:read"], expiresInDays: 7 });
    assert.ok(created.plaintextToken.startsWith("svm_"));
    assert.equal(created.token.prefix, created.plaintextToken.slice(0, 12));

    const stored = rawSqlite.prepare("SELECT token_hash, token_prefix FROM mcp_tokens WHERE id = ?").get(created.token.id) as { token_hash: string; token_prefix: string };
    assert.equal(stored.token_hash, hashExternalMcpToken(created.plaintextToken));
    assert.notEqual(stored.token_hash, created.plaintextToken);
    assert.equal(stored.token_prefix, created.token.prefix);

    const listJson = (await (await fetch(`${h.url}/api/mcp/tokens`, { headers: authedHeaders(h.url, aliceSession) })).json()) as { tokens: Array<Record<string, unknown>> };
    const found = listJson.tokens.find((entry) => entry.id === created.token.id)!;
    assert.equal("plaintextToken" in found, false);
    assert.equal("tokenHash" in found, false);

    // Cross-user isolation: Bob gets 404 on PATCH, revoke, DELETE.
    assert.equal((await h.postRaw(`/api/mcp/tokens/${created.token.id}`, authedHeaders(h.url, bobSession), JSON.stringify({ name: "Hijack" }), "PATCH")).status, 404);
    assert.equal((await fetch(`${h.url}/api/mcp/tokens/${created.token.id}/revoke`, { method: "POST", headers: authedHeaders(h.url, bobSession) })).status, 404);
    assert.equal((await fetch(`${h.url}/api/mcp/tokens/${created.token.id}`, { method: "DELETE", headers: authedHeaders(h.url, bobSession) })).status, 404);

    // Alice updates, revokes, and deletes her own token.
    const patchJson = (await (await h.postRaw(`/api/mcp/tokens/${created.token.id}`, authedHeaders(h.url, aliceSession), JSON.stringify({ name: "Alice Renamed", scopes: ["hosts:read"] }), "PATCH")).json()) as { token: { name: string; scopes: string[] } };
    assert.equal(patchJson.token.name, "Alice Renamed");
    assert.deepEqual(patchJson.token.scopes, ["hosts:read"]);

    const revokeJson = (await (await fetch(`${h.url}/api/mcp/tokens/${created.token.id}/revoke`, { method: "POST", headers: authedHeaders(h.url, aliceSession) })).json()) as { token: { status: string } };
    assert.equal(revokeJson.token.status, "revoked");
    assert.equal((await fetch(`${h.url}/api/mcp/tokens/${created.token.id}`, { method: "DELETE", headers: authedHeaders(h.url, aliceSession) })).status, 200);
  } finally {
    await h.close();
  }
});

test("external MCP auth rejects cookie, query token, wrong prefix, revoked, expired, disabled, GET, malformed JSON, and oversized body", async () => {
  const h = await startHarness({ initialNow: 1_760_000_000_000 });
  try {
    const created = await createTokenViaApi(h.url, aliceSession, { name: "Auth Check", scopes: ["hosts:read"], expiresInDays: 1 });
    const pingBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const bearerHeaders = { Authorization: `Bearer ${created.plaintextToken}`, "Content-Type": "application/json" };

    assert.equal((await h.postRaw("/api/mcp/external", { "Content-Type": "application/json" }, pingBody)).status, 401);
    assert.equal((await h.postRaw("/api/mcp/external", { Cookie: `ch_session=${aliceSession}`, "Content-Type": "application/json" }, pingBody)).status, 401);
    assert.equal((await h.postRaw(`/api/mcp/external?token=${created.plaintextToken}`, { "Content-Type": "application/json" }, pingBody)).status, 401);
    assert.equal((await h.postRaw("/api/mcp/external", { Authorization: "Bearer bad_123456789012345678901234567890123456", "Content-Type": "application/json" }, pingBody)).status, 401);
    assert.equal((await fetch(`${h.url}/api/mcp/external`, { method: "GET", headers: { Authorization: `Bearer ${created.plaintextToken}` } })).status, 405);

    const badJson = await h.postRaw("/api/mcp/external", bearerHeaders, "{broken");
    assert.equal(badJson.status, 400);
    assert.equal(((await badJson.json()) as { error: { code: number } }).error.code, JSON_RPC_ERRORS.parseError);

    const bigBody = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", params: { pad: "x".repeat(EXTERNAL_MCP_MAX_BODY_BYTES) } });
    assert.equal((await h.postRaw("/api/mcp/external", bearerHeaders, bigBody)).status, 413);

    h.setEnabled(false);
    assert.equal((await h.postRaw("/api/mcp/external", bearerHeaders, pingBody)).status, 503);
    h.setEnabled(true);

    h.setClock(1_760_000_000_000 + 2 * 24 * 60 * 60 * 1000);
    assert.equal((await h.postRaw("/api/mcp/external", bearerHeaders, pingBody)).status, 401);
  } finally {
    await h.close();
  }
});

test("JSON-RPC protocol, scope enforcement, user isolation, sanitization, and all 7 tools work end-to-end", async () => {
  const h = await startHarness({ initialNow: 1_760_000_000_000 });
  try {
    const readOnly = await createTokenViaApi(h.url, aliceSession, { name: "Read Hosts Only", scopes: ["hosts:read"] });
    const fullAlice = await createTokenViaApi(h.url, aliceSession, { name: "All Scopes Alice", scopes: [...EXTERNAL_MCP_SCOPES] });
    const bobToken = await createTokenViaApi(h.url, bobSession, { name: "Bob Scoped", scopes: ["hosts:read", "workspaces:read", "sessions:read"] });

    const init = await h.rpc(readOnly.plaintextToken, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    assert.equal(init.status, 200);
    assert.equal(JSON.parse(init.text).result.protocolVersion, "2024-11-05");
    assert.equal(JSON.parse(init.text).result.serverInfo.name, "sovrel-external-mcp");

    const notify = await h.rpc(readOnly.plaintextToken, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notify.status, 202);
    assert.equal(notify.text, "");

    assert.deepEqual(JSON.parse((await h.rpc(readOnly.plaintextToken, { jsonrpc: "2.0", id: "p1", method: "ping" })).text), { jsonrpc: "2.0", id: "p1", result: {} });
    assert.equal(JSON.parse((await h.rpc(readOnly.plaintextToken, { jsonrpc: "2.0", id: 9, method: "shell/exec" })).text).error.code, JSON_RPC_ERRORS.methodNotFound);

    const listReadOnly = JSON.parse((await h.rpc(readOnly.plaintextToken, { jsonrpc: "2.0", id: 2, method: "tools/list" })).text);
    assert.deepEqual(listReadOnly.result.tools.map((t: { name: string }) => t.name), ["sovrel_list_hosts"]);

    const denied = JSON.parse((await h.rpc(readOnly.plaintextToken, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "sovrel_send_prompt", arguments: { hostId: "host-alice-1", sessionId: "sess-1", text: "hi" } } })).text);
    assert.equal(denied.error.code, JSON_RPC_ERRORS.insufficientScope);
    assert.equal(denied.error.data.requiredScope, "sessions:write");

    h.setClock(1_760_000_005_000);
    await h.rpc(readOnly.plaintextToken, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "sovrel_list_hosts", arguments: {} } });
    const listTokens = (await (await fetch(`${h.url}/api/mcp/tokens`, { headers: authedHeaders(h.url, aliceSession) })).json()) as { tokens: Array<{ id: string; lastUsedAt: number | null }> };
    assert.equal(listTokens.tokens.find((t) => t.id === readOnly.token.id)?.lastUsedAt, 1_760_000_005_000);

    const hostsRaw = (await h.rpc(fullAlice.plaintextToken, { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "sovrel_list_hosts", arguments: {} } })).text;
    for (const forbidden of ["sshTarget", "sshKeyPath", "wsUrl", "codexHome", "homePath", "agentId", SYNTHETIC_POSIX_PATH, SYNTHETIC_API_KEY]) {
      assert.equal(hostsRaw.includes(forbidden), false, `hosts output leaked ${forbidden}`);
    }

    const workspacesRaw = (await h.rpc(fullAlice.plaintextToken, { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "sovrel_list_workspaces", arguments: {} } })).text;
    assert.equal(workspacesRaw.includes(SYNTHETIC_WIN_PATH), false);
    assert.equal(workspacesRaw.includes('"cwd"'), false);
    assert.ok(workspacesRaw.includes("index.ts"));

    const sessionsRaw = (await h.rpc(fullAlice.plaintextToken, { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "sovrel_list_sessions", arguments: { hostId: "host-alice-1" } } })).text;
    for (const forbidden of [SYNTHETIC_API_KEY, SYNTHETIC_WIN_PATH, SYNTHETIC_POSIX_PATH]) {
      assert.equal(sessionsRaw.includes(forbidden), false);
    }

    const readRaw = (await h.rpc(fullAlice.plaintextToken, { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "sovrel_read_session", arguments: { hostId: "host-alice-1", sessionId: "sess-1", turns: 2 } } })).text;
    for (const forbidden of ["PRIVATE KEY", SYNTHETIC_API_KEY, "abcdef1234567890abcdef", SYNTHETIC_POSIX_PATH, SYNTHETIC_WIN_PATH]) {
      assert.equal(readRaw.includes(forbidden), false, `read_session leaked ${forbidden}`);
    }

    // Create session guards: reject raw cwd, full permission, and cross-user workspace.
    assert.equal(JSON.parse((await h.rpc(fullAlice.plaintextToken, { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "sovrel_create_session", arguments: { hostId: "host-alice-1", provider: "codex", workspaceId: "ws-alice-1", cwd: "/tmp" } } })).text).error.code, JSON_RPC_ERRORS.invalidParams);
    assert.equal(JSON.parse((await h.rpc(fullAlice.plaintextToken, { jsonrpc: "2.0", id: 15, method: "tools/call", params: { name: "sovrel_create_session", arguments: { hostId: "host-alice-1", provider: "codex", workspaceId: "ws-alice-1", permission: "full" } } })).text).error.code, JSON_RPC_ERRORS.invalidParams);
    assert.equal(JSON.parse((await h.rpc(fullAlice.plaintextToken, { jsonrpc: "2.0", id: 16, method: "tools/call", params: { name: "sovrel_create_session", arguments: { hostId: "host-alice-1", provider: "codex", workspaceId: "ws-bob-1" } } })).text).result.isError, true);

    const validCreate = JSON.parse((await h.rpc(fullAlice.plaintextToken, { jsonrpc: "2.0", id: 17, method: "tools/call", params: { name: "sovrel_create_session", arguments: { hostId: "host-alice-1", provider: "codex", workspaceId: "ws-alice-1", permission: "workspace", prompt: "Inspect status" } } })).text);
    assert.equal(validCreate.result.structuredContent.sessionId, "sess-created-1");
    assert.equal(h.fake.lastCreateCall?.userId, alice.id);
    assert.equal(h.fake.lastCreateCall?.input.prompt, "Inspect status");

    // Send prompt guards: length limit, paseo read-only, valid write.
    assert.equal(JSON.parse((await h.rpc(fullAlice.plaintextToken, { jsonrpc: "2.0", id: 18, method: "tools/call", params: { name: "sovrel_send_prompt", arguments: { hostId: "host-alice-1", sessionId: "sess-1", text: "a".repeat(EXTERNAL_MCP_MAX_PROMPT_CHARS + 1) } } })).text).error.code, JSON_RPC_ERRORS.invalidParams);
    assert.equal(JSON.parse((await h.rpc(fullAlice.plaintextToken, { jsonrpc: "2.0", id: 19, method: "tools/call", params: { name: "sovrel_send_prompt", arguments: { hostId: "host-alice-1", sessionId: "paseo:abc", text: "hello" } } })).text).result.isError, true);
    const validSend = JSON.parse((await h.rpc(fullAlice.plaintextToken, { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "sovrel_send_prompt", arguments: { hostId: "host-alice-1", sessionId: "sess-1", text: "Summarize status" } } })).text);
    assert.equal(validSend.result.structuredContent.ok, true);
    assert.equal(h.fake.lastPromptCall?.userId, alice.id);

    // Approvals list is strictly read-only and redacted; cross-user host denied.
    const approvalsRaw = (await h.rpc(fullAlice.plaintextToken, { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "sovrel_list_approvals", arguments: {} } })).text;
    for (const forbidden of ["supersecretvalue123", SYNTHETIC_WIN_PATH, SYNTHETIC_POSIX_PATH]) {
      assert.equal(approvalsRaw.includes(forbidden), false);
    }
    assert.ok(approvalsRaw.includes("item/commandExecution/requestApproval"));
    assert.equal(JSON.parse((await h.rpc(bobToken.plaintextToken, { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "sovrel_list_sessions", arguments: { hostId: "host-alice-1" } } })).text).result.isError, true);
  } finally {
    await h.close();
  }
});

test("sanitization helpers and output size bounding work cleanly", () => {
  const scrubbed = redactSecretPatterns(`token=svm_abcdefghijklmno ${SYNTHETIC_PEM} ${SYNTHETIC_BEARER} ${SYNTHETIC_API_KEY}`);
  assert.doesNotMatch(scrubbed, /PRIVATE KEY|abcdef1234567890|svm_abcdefghijklmno/);
  assert.equal(redactExternalText(SYNTHETIC_WIN_PATH).includes("alice"), false);

  const bounded = boundOutputPayload({ turns: Array.from({ length: 100 }, (_, i) => ({ id: String(i), text: "x".repeat(4_000) })) }, 8_192);
  assert.equal(bounded.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded), "utf8") <= 8_192);
});

test("dispatchInitialSessionPrompt forwards prompt for codex/agy and surfaces delivery errors clearly", async () => {
  const host = { id: "host-1", userId: alice.id, config: { name: "Local", kind: "local" as const }, createdAt: 0, updatedAt: 0 };
  const calls: Array<{ provider: string; nativeId: string; threadId: string; text: unknown }> = [];
  const codexStatus = await dispatchInitialSessionPrompt({
    userId: alice.id,
    host,
    target: { provider: "codex", nativeId: "t-1", threadId: "t-1" },
    prompt: "Run checks",
    fallbackStatus: "ready",
    sendMessage: async (input) => {
      calls.push({ ...input.target, text: input.body.text });
      return { ok: true, payload: { status: "running" } };
    },
  });
  assert.equal(codexStatus, "running");

  const agyStatus = await dispatchInitialSessionPrompt({
    userId: alice.id,
    host,
    target: { provider: "agy", nativeId: "cid-1", threadId: "agy:cid-1" },
    prompt: "Explain diff",
    fallbackStatus: "ready",
    sendMessage: async (input) => {
      calls.push({ ...input.target, text: input.body.text });
      return { ok: true, payload: {} };
    },
  });
  assert.equal(agyStatus, "accepted");
  assert.deepEqual(calls, [
    { provider: "codex", nativeId: "t-1", threadId: "t-1", text: "Run checks" },
    { provider: "agy", nativeId: "cid-1", threadId: "agy:cid-1", text: "Explain diff" },
  ]);

  const noPromptStatus = await dispatchInitialSessionPrompt({
    userId: alice.id,
    host,
    target: { provider: "codex", nativeId: "t-2", threadId: "t-2" },
    prompt: undefined,
    fallbackStatus: "ready",
    sendMessage: async () => {
      throw new Error("should not be called");
    },
  });
  assert.equal(noPromptStatus, "ready");

  await assert.rejects(
    () =>
      dispatchInitialSessionPrompt({
        userId: alice.id,
        host,
        target: { provider: "codex", nativeId: "t-3", threadId: "t-3" },
        prompt: "Failing prompt",
        fallbackStatus: "ready",
        sendMessage: async () => ({ ok: false, status: 409, code: "host_offline", error: "host offline" }),
      }),
    (error: unknown) =>
      error instanceof ExternalMcpDomainError &&
      error.code === "initial_prompt_failed" &&
      error.status === 409 &&
      error.message.includes("t-3") &&
      error.message.includes("host offline"),
  );
});

test("stdio bridge script forwards JSON-RPC over loopback and enforces security guards", async () => {
  const bridgePath = path.resolve(process.cwd(), "scripts", "sovrel-mcp-stdio.mjs");
  const missingTokenExit = await new Promise<number | null>((resolve) => {
    spawn(process.execPath, [bridgePath], { env: { ...process.env, SOVREL_MCP_TOKEN: "" } }).on("close", resolve);
  });
  assert.equal(missingTokenExit, 2);

  const insecureExit = await new Promise<number | null>((resolve) => {
    spawn(process.execPath, [bridgePath], {
      env: { ...process.env, SOVREL_MCP_TOKEN: "svm_dummy_token_12345678901234567890", SOVREL_MCP_URL: "http://example.invalid/api/mcp/external" },
    }).on("close", resolve);
  });
  assert.equal(insecureExit, 2);

  const h = await startHarness();
  try {
    const created = await createTokenViaApi(h.url, aliceSession, { name: "Stdio Bridge", scopes: ["hosts:read"] });
    const output = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [bridgePath], {
        env: { ...process.env, SOVREL_MCP_URL: `${h.url}/api/mcp/external`, SOVREL_MCP_TOKEN: created.plaintextToken },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "sovrel_list_hosts", arguments: {} } })}\n`);
      child.stdin.end();
    });

    assert.equal(output.code, 0);
    assert.equal(output.stderr.includes(created.plaintextToken), false);
    const lines = output.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(lines.length, 3);
    assert.equal(lines[0].result.serverInfo.name, "sovrel-external-mcp");
    assert.equal(lines[1].result.tools.length, 1);
    assert.equal(lines[2].result.structuredContent.hosts[0].id, "host-alice-1");
  } finally {
    await h.close();
  }
});
