import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import type { FetchLike } from "../src/auth/githubOAuth.js";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-github-auth-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "github-auth-test-secret-value-0123456789";

const db = await import("../src/db.js");
const { db: rawSqlite } = await import("../src/db/core.js");
const auth = await import("../src/auth.js");
const { env } = await import("../src/env.js");
const { CSRF_COOKIE, CSRF_HEADER, createCsrfToken, csrfProtection } = await import("../src/csrf.js");
const {
  GITHUB_DEVICE_CODE_URL,
  GITHUB_OAUTH_TOKEN_URL,
  GITHUB_USER_API_URL,
} = await import("../src/auth/githubOAuth.js");
const { createGitHubAuthRouter } = await import("../src/routes/githubAuth.js");
const { authRouter } = await import("../src/routes/auth.js");

const userA = db.createUser({
  id: "gh-user-a",
  username: "gh-alice",
  passwordHash: auth.hashPassword("alice-pass-1234"),
  role: "admin",
});
const userB = db.createUser({
  id: "gh-user-b",
  username: "gh-bob",
  passwordHash: auth.hashPassword("bob-pass-5678"),
  role: "member",
});

const sessionA = auth.createSessionToken(userA.id);
const sessionB = auth.createSessionToken(userB.id);
const csrfToken = createCsrfToken();

function cookieHeaders(base: string, session: string, withCsrf = true): Record<string, string> {
  const headers: Record<string, string> = {
    Cookie: withCsrf ? `ch_session=${session}; ${CSRF_COOKIE}=${csrfToken}` : `ch_session=${session}`,
    Origin: base,
    "Content-Type": "application/json",
  };
  if (withCsrf) {
    headers[CSRF_HEADER] = csrfToken;
  }
  return headers;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function buildTestServer(options: {
  fetchFn: FetchLike;
  now?: () => number;
  clientSecret?: string;
  allowRegistration?: boolean;
  defaultClientId?: string;
}) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use((req: Request, _res, next) => {
    const header = req.headers.cookie ?? "";
    const parsed: Record<string, string> = {};
    for (const part of header.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) parsed[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    (req as Request & { cookies: Record<string, string> }).cookies = parsed;
    next();
  });
  app.use(csrfProtection);
  app.use(
    "/api/auth/github",
    createGitHubAuthRouter({
      database: rawSqlite,
      fetchFn: options.fetchFn,
      now: options.now,
      getClientSecret: () => options.clientSecret ?? "",
      getEnvClientId: () => "",
      getDefaultClientId: () => options.defaultClientId ?? "",
      getAllowRegistration: () => options.allowRegistration ?? false,
    }),
  );
  app.use("/api/auth", authRouter);
  return app;
}

function clearGitHubTables(): void {
  rawSqlite.exec("DELETE FROM github_oauth_links; DELETE FROM github_auth_config;");
}

test("GitHub Device Flow lifecycle: config, start, pending, slow_down, link, login, unlinked rejection, unlink", async () => {
  clearGitHubTables();
  let clock = 1_760_000_000_000;
  const upstreamCalls: Array<{ url: string; method: string; body: string; authHeader: string }> = [];
  let tokenAttempt = 0;

  const mockFetch: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = String(init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    const headers = new Headers(init?.headers);
    const authHeader = headers.get("authorization") ?? "";
    upstreamCalls.push({ url, method, body, authHeader });

    if (url === GITHUB_DEVICE_CODE_URL) {
      return jsonResponse({
        device_code: "SECRET_DEVICE_CODE_NEVER_EXPOSE",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      });
    }
    if (url === GITHUB_OAUTH_TOKEN_URL) {
      tokenAttempt += 1;
      if (tokenAttempt === 1) {
        return jsonResponse({ error: "authorization_pending" });
      }
      if (tokenAttempt === 2) {
        return jsonResponse({ error: "slow_down", interval: 10 });
      }
      if (tokenAttempt === 3) {
        return jsonResponse({ access_token: "gho_EPHEMERAL_SECRET_TOKEN_LINK", token_type: "bearer" });
      }
      if (tokenAttempt === 4) {
        return jsonResponse({ access_token: "gho_EPHEMERAL_SECRET_TOKEN_LOGIN", token_type: "bearer" });
      }
      if (tokenAttempt === 5) {
        return jsonResponse({ access_token: "gho_EPHEMERAL_SECRET_TOKEN_UNLINKED", token_type: "bearer" });
      }
      return jsonResponse({ error: "access_denied" });
    }
    if (url === GITHUB_USER_API_URL) {
      if (authHeader.includes("UNLINKED")) {
        return jsonResponse({
          id: 999002,
          login: "stranger-dev",
          name: "Stranger",
          avatar_url: "https://avatars.githubusercontent.com/u/999002",
        });
      }
      return jsonResponse({
        id: 42001,
        login: "alice-gh",
        name: "Alice Octocat",
        avatar_url: "https://avatars.githubusercontent.com/u/42001",
      });
    }
    throw new Error(`Unexpected upstream URL: ${url}`);
  };

  const app = buildTestServer({ fetchFn: mockFetch, now: () => clock });
  const { server, url: base } = await listenOnEphemeralPort(() => createServer(app));
  try {
    // 1. Unauthenticated status before config
    const initStatus = await fetch(`${base}/api/auth/github/status`);
    assert.equal(initStatus.status, 200);
    assert.equal(initStatus.headers.get("cache-control"), "no-store");
    assert.deepEqual(await initStatus.json(), {
      configured: false,
      clientIdSource: "none",
      deviceFlowEnabled: false,
      oauthFlowEnabled: false,
    });

    // 2. Reject invalid config inputs
    const badClient = await fetch(`${base}/api/auth/github/config`, {
      method: "PUT",
      headers: cookieHeaders(base, sessionA),
      body: JSON.stringify({ clientId: "bad" }),
    });
    assert.equal(badClient.status, 400);

    const badCallback = await fetch(`${base}/api/auth/github/config`, {
      method: "PUT",
      headers: cookieHeaders(base, sessionA),
      body: JSON.stringify({
        clientId: "Ov23liValidClientId01",
        publicCallbackUrl: "http://evil.example.com/callback",
      }),
    });
    assert.equal(badCallback.status, 400);

    // 2b. Non-admin member cannot mutate global GitHub config (403 admin required)
    const memberCfg = await fetch(`${base}/api/auth/github/config`, {
      method: "PUT",
      headers: cookieHeaders(base, sessionB),
      body: JSON.stringify({ clientId: "Ov23liHijackedClient01" }),
    });
    assert.equal(memberCfg.status, 403);

    // 3. Save valid clientId as admin
    const saveCfg = await fetch(`${base}/api/auth/github/config`, {
      method: "PUT",
      headers: cookieHeaders(base, sessionA),
      body: JSON.stringify({ clientId: "Ov23liValidClientId01" }),
    });
    assert.equal(saveCfg.status, 200);
    const cfgBody = (await saveCfg.json()) as Record<string, unknown>;
    assert.equal(cfgBody.configured, true);
    assert.equal(cfgBody.deviceFlowEnabled, true);
    assert.equal(cfgBody.oauthFlowEnabled, false);

    // 4. Start device flow for linking (authenticated as userA)
    const startLinkRes = await fetch(`${base}/api/auth/github/device/start`, {
      method: "POST",
      headers: cookieHeaders(base, sessionA),
    });
    assert.equal(startLinkRes.status, 200);
    const startLinkText = await startLinkRes.text();
    assert.ok(!startLinkText.includes("SECRET_DEVICE_CODE_NEVER_EXPOSE"), "device_code must never leak to browser");
    const startedLink = JSON.parse(startLinkText) as {
      flowId: string;
      userCode: string;
      verificationUri: string;
      expiresIn: number;
      interval: number;
    };
    assert.equal(startedLink.userCode, "ABCD-1234");
    assert.equal(startedLink.verificationUri, "https://github.com/login/device");
    assert.equal(startedLink.interval, 5);
    assert.ok(startedLink.flowId.length >= 20);

    // 5. Poll 1: pending
    const poll1 = await fetch(`${base}/api/auth/github/device/poll`, {
      method: "POST",
      headers: cookieHeaders(base, sessionA),
      body: JSON.stringify({ flowId: startedLink.flowId, mode: "link" }),
    });
    assert.equal(poll1.status, 200);
    assert.deepEqual(await poll1.json(), { status: "pending", interval: 5 });

    // 6. Poll 2: slow_down increases interval
    const poll2 = await fetch(`${base}/api/auth/github/device/poll`, {
      method: "POST",
      headers: cookieHeaders(base, sessionA),
      body: JSON.stringify({ flowId: startedLink.flowId, mode: "link" }),
    });
    assert.equal(poll2.status, 200);
    assert.deepEqual(await poll2.json(), { status: "slow_down", interval: 10 });

    // 7. Tenant isolation: userB cannot poll userA's linking flow
    const hijacked = await fetch(`${base}/api/auth/github/device/poll`, {
      method: "POST",
      headers: cookieHeaders(base, sessionB),
      body: JSON.stringify({ flowId: startedLink.flowId, mode: "link" }),
    });
    assert.equal(hijacked.status, 403);

    // 8. Poll 3: authorized -> links userA and discards access_token
    const poll3 = await fetch(`${base}/api/auth/github/device/poll`, {
      method: "POST",
      headers: cookieHeaders(base, sessionA),
      body: JSON.stringify({ flowId: startedLink.flowId, mode: "link" }),
    });
    assert.equal(poll3.status, 200);
    const poll3Text = await poll3.text();
    assert.ok(!poll3Text.includes("gho_EPHEMERAL_SECRET_TOKEN"), "access_token must never leak to browser");
    const poll3Json = JSON.parse(poll3Text) as { status: string; linkedAccount: { login: string; name: string } };
    assert.equal(poll3Json.status, "linked");
    assert.equal(poll3Json.linkedAccount.login, "alice-gh");
    assert.equal(poll3Json.linkedAccount.name, "Alice Octocat");

    // Verify SQLite never contains access_token or device_code
    const dbDump = JSON.stringify({
      links: rawSqlite.prepare("SELECT * FROM github_oauth_links").all(),
      config: rawSqlite.prepare("SELECT * FROM github_auth_config").all(),
    });
    assert.ok(!dbDump.includes("SECRET_DEVICE_CODE"), "device_code must never touch SQLite");
    assert.ok(!dbDump.includes("gho_EPHEMERAL"), "access_token must never touch SQLite");

    // 9. Tenant isolation: userB status does NOT show userA's linkedAccount
    const statusA = await fetch(`${base}/api/auth/github/status`, {
      headers: { Cookie: `ch_session=${sessionA}` },
    });
    const statusAJson = (await statusA.json()) as { linkedAccount: { login: string } | null };
    assert.equal(statusAJson.linkedAccount?.login, "alice-gh");

    const statusB = await fetch(`${base}/api/auth/github/status`, {
      headers: { Cookie: `ch_session=${sessionB}` },
    });
    const statusBJson = (await statusB.json()) as {
      linkedAccount: unknown;
      clientId?: unknown;
      callbackUrl?: unknown;
    };
    assert.equal(statusBJson.linkedAccount, null);
    assert.equal(statusBJson.clientId, undefined);
    assert.equal(statusBJson.callbackUrl, undefined);

    // 10. Unauthenticated Device Flow login for linked GitHub user -> issues ch_session cookie
    const startLoginRes = await fetch(`${base}/api/auth/github/device/start`, { method: "POST" });
    assert.equal(startLoginRes.status, 200);
    const startedLogin = (await startLoginRes.json()) as { flowId: string };

    const pollLogin = await fetch(`${base}/api/auth/github/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flowId: startedLogin.flowId, mode: "login" }),
    });
    assert.equal(pollLogin.status, 200);
    const setCookie = pollLogin.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /ch_session=/);
    assert.match(setCookie, /HttpOnly/i);
    const loginJson = (await pollLogin.json()) as { status: string; user: { id: string; username: string } };
    assert.equal(loginJson.status, "authenticated");
    assert.equal(loginJson.user.id, userA.id);
    assert.equal(loginJson.user.username, userA.username);

    // 11. Unlinked GitHub account login rejected when allowRegistration is false
    const usersBefore = db.listUsers().length;
    const startUnlinked = await fetch(`${base}/api/auth/github/device/start`, { method: "POST" });
    const unlinkedFlow = (await startUnlinked.json()) as { flowId: string };
    const pollUnlinked = await fetch(`${base}/api/auth/github/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flowId: unlinkedFlow.flowId, mode: "login" }),
    });
    assert.equal(pollUnlinked.status, 403);
    const unlinkedBody = (await pollUnlinked.json()) as { code: string };
    assert.equal(unlinkedBody.code, "github_account_not_linked");
    assert.equal(db.listUsers().length, usersBefore, "unlinked login must not create a user when allowRegistration=false");

    // 12. Tenant isolation: userB unlink does not affect userA
    const unlinkB = await fetch(`${base}/api/auth/github/link`, {
      method: "DELETE",
      headers: cookieHeaders(base, sessionB),
    });
    assert.equal(unlinkB.status, 200);
    assert.deepEqual(await unlinkB.json(), { ok: true, unlinked: false });

    // 13. userA unlinks cleanly
    const unlinkA = await fetch(`${base}/api/auth/github/link`, {
      method: "DELETE",
      headers: cookieHeaders(base, sessionA),
    });
    assert.equal(unlinkA.status, 200);
    assert.deepEqual(await unlinkA.json(), { ok: true, unlinked: true });

    // 14. Access denied branch
    const startDenied = await fetch(`${base}/api/auth/github/device/start`, { method: "POST" });
    const deniedFlow = (await startDenied.json()) as { flowId: string };
    const pollDenied = await fetch(`${base}/api/auth/github/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flowId: deniedFlow.flowId, mode: "login" }),
    });
    assert.equal(pollDenied.status, 200);
    assert.deepEqual(await pollDenied.json(), { status: "denied" });

    // Every upstream request strictly targeted hardcoded github.com / api.github.com
    for (const call of upstreamCalls) {
      const parsed = new URL(call.url);
      assert.equal(parsed.protocol, "https:");
      assert.ok(parsed.hostname === "github.com" || parsed.hostname === "api.github.com");
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("GitHub Device Flow handles expiry, conflict across tenants, and allowRegistration=true", async () => {
  clearGitHubTables();
  let clock = 1_760_100_000_000;
  let tokenMode: "linkA" | "conflictB" | "newUser" = "linkA";

  const mockFetch: FetchLike = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === GITHUB_DEVICE_CODE_URL) {
      return jsonResponse({
        device_code: "DEV_CODE_2",
        user_code: "WXYZ-5678",
        verification_uri: "https://github.com/login/device",
        expires_in: 120,
        interval: 5,
      });
    }
    if (url === GITHUB_OAUTH_TOKEN_URL) {
      return jsonResponse({ access_token: `gho_token_${tokenMode}` });
    }
    if (url === GITHUB_USER_API_URL) {
      if (tokenMode === "newUser") {
        return jsonResponse({
          id: 777888,
          login: "brand-new-octo",
          name: "Brand New",
          avatar_url: "https://avatars.githubusercontent.com/u/777888",
        });
      }
      return jsonResponse({
        id: 555001,
        login: "shared-gh",
        name: "Shared",
        avatar_url: "https://avatars.githubusercontent.com/u/555001",
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const app = buildTestServer({ fetchFn: mockFetch, now: () => clock, allowRegistration: true });
  const { server, url: base } = await listenOnEphemeralPort(() => createServer(app));
  try {
    await fetch(`${base}/api/auth/github/config`, {
      method: "PUT",
      headers: cookieHeaders(base, sessionA),
      body: JSON.stringify({ clientId: "Ov23liConflictTest01" }),
    });

    // Expiry via clock advance
    const startExp = await fetch(`${base}/api/auth/github/device/start`, { method: "POST" });
    const expFlow = (await startExp.json()) as { flowId: string };
    clock += 180_000;
    const pollExp = await fetch(`${base}/api/auth/github/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flowId: expFlow.flowId, mode: "login" }),
    });
    assert.equal(pollExp.status, 200);
    assert.deepEqual(await pollExp.json(), { status: "expired" });

    // Link userA to github id 555001
    tokenMode = "linkA";
    const flowA = (await (
      await fetch(`${base}/api/auth/github/device/start`, {
        method: "POST",
        headers: cookieHeaders(base, sessionA),
      })
    ).json()) as { flowId: string };
    const linkA = await fetch(`${base}/api/auth/github/device/poll`, {
      method: "POST",
      headers: cookieHeaders(base, sessionA),
      body: JSON.stringify({ flowId: flowA.flowId, mode: "link" }),
    });
    assert.equal(linkA.status, 200);

    // userB tries to link same GitHub id 555001 -> 409 conflict
    tokenMode = "conflictB";
    const flowB = (await (
      await fetch(`${base}/api/auth/github/device/start`, {
        method: "POST",
        headers: cookieHeaders(base, sessionB),
      })
    ).json()) as { flowId: string };
    const linkB = await fetch(`${base}/api/auth/github/device/poll`, {
      method: "POST",
      headers: cookieHeaders(base, sessionB),
      body: JSON.stringify({ flowId: flowB.flowId, mode: "link" }),
    });
    assert.equal(linkB.status, 409);
    const conflictBody = (await linkB.json()) as { code: string };
    assert.equal(conflictBody.code, "github_account_already_linked");

    // allowRegistration=true creates member user on first login
    tokenMode = "newUser";
    const flowReg = (await (
      await fetch(`${base}/api/auth/github/device/start`, { method: "POST" })
    ).json()) as { flowId: string };
    const regLogin = await fetch(`${base}/api/auth/github/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flowId: flowReg.flowId, mode: "login" }),
    });
    assert.equal(regLogin.status, 200);
    const regJson = (await regLogin.json()) as { status: string; user: { username: string; role: string } };
    assert.equal(regJson.status, "authenticated");
    assert.equal(regJson.user.username, "brand-new-octo");
    assert.equal(regJson.user.role, "member");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Standard GitHub OAuth flow validates state one-time and never stores client_secret in DB", async () => {
  clearGitHubTables();
  const serverSecret = "ENV_ONLY_GITHUB_CLIENT_SECRET_XYZ";

  const mockFetch: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === GITHUB_OAUTH_TOKEN_URL) {
      const body = String(init?.body ?? "");
      assert.ok(body.includes(`client_secret=${serverSecret}`), "token exchange uses env client_secret");
      return jsonResponse({ access_token: "gho_OAUTH_EPHEMERAL_TOKEN" });
    }
    if (url === GITHUB_USER_API_URL) {
      return jsonResponse({
        id: 888111,
        login: "oauth-alice",
        name: "OAuth Alice",
        avatar_url: "https://avatars.githubusercontent.com/u/888111",
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const app = buildTestServer({ fetchFn: mockFetch, clientSecret: serverSecret });
  const { server, url: base } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const cfg = await fetch(`${base}/api/auth/github/config`, {
      method: "PUT",
      headers: cookieHeaders(base, sessionA),
      body: JSON.stringify({
        clientId: "Ov23liOAuthClient001",
        publicCallbackUrl: "https://hub.example.com/api/auth/github/oauth/callback",
      }),
    });
    assert.equal(cfg.status, 200);
    const cfgJson = (await cfg.json()) as { oauthFlowEnabled: boolean };
    assert.equal(cfgJson.oauthFlowEnabled, true);

    // Start standard OAuth link
    const startOAuth = await fetch(`${base}/api/auth/github/oauth/start`, {
      method: "POST",
      headers: cookieHeaders(base, sessionA),
      body: JSON.stringify({ mode: "link" }),
    });
    assert.equal(startOAuth.status, 200);
    const { authorizeUrl } = (await startOAuth.json()) as { authorizeUrl: string };
    const parsedAuth = new URL(authorizeUrl);
    assert.equal(parsedAuth.origin, "https://github.com");
    const state = parsedAuth.searchParams.get("state") ?? "";
    assert.ok(state.length >= 20);

    // Invalid state rejected
    const badState = await fetch(`${base}/api/auth/github/oauth/callback?code=abc&state=forged-state`, {
      headers: { Cookie: `ch_session=${sessionA}` },
      redirect: "manual",
    });
    assert.equal(badState.status, 400);

    // Valid callback links account and redirects safely to relative root path
    const okCb = await fetch(
      `${base}/api/auth/github/oauth/callback?code=valid-code&state=${encodeURIComponent(state)}`,
      {
        headers: { Cookie: `ch_session=${sessionA}` },
        redirect: "manual",
      },
    );
    assert.equal(okCb.status, 302);
    assert.equal(okCb.headers.get("location"), "/?github_auth=linked");

    // Replaying the same state fails immediately (one-time consume)
    const replay = await fetch(
      `${base}/api/auth/github/oauth/callback?code=valid-code&state=${encodeURIComponent(state)}`,
      {
        headers: { Cookie: `ch_session=${sessionA}` },
        redirect: "manual",
      },
    );
    assert.equal(replay.status, 400);

    // Verify client_secret and access_token never touched SQLite
    const dbDump = JSON.stringify({
      links: rawSqlite.prepare("SELECT * FROM github_oauth_links").all(),
      config: rawSqlite.prepare("SELECT * FROM github_auth_config").all(),
    });
    assert.ok(!dbDump.includes(serverSecret));
    assert.ok(!dbDump.includes("gho_OAUTH_EPHEMERAL_TOKEN"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("CSRF protection guards all mutating GitHub auth and password routes in remote-secure mode", async () => {
  const prevMode = env.remoteSecurityMode;
  env.remoteSecurityMode = "remote-secure";
  const app = buildTestServer({ fetchFn: async () => jsonResponse({}) });
  const { server, url: base } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const noCsrfConfig = await fetch(`${base}/api/auth/github/config`, {
      method: "PUT",
      headers: cookieHeaders(base, sessionA, false),
      body: JSON.stringify({ clientId: "Ov23liCsrfTest00001" }),
    });
    assert.equal(noCsrfConfig.status, 403);

    const noCsrfStart = await fetch(`${base}/api/auth/github/device/start`, {
      method: "POST",
      headers: cookieHeaders(base, sessionA, false),
    });
    assert.equal(noCsrfStart.status, 403);

    const noCsrfUnlink = await fetch(`${base}/api/auth/github/link`, {
      method: "DELETE",
      headers: cookieHeaders(base, sessionA, false),
    });
    assert.equal(noCsrfUnlink.status, 403);

    const noCsrfPwd = await fetch(`${base}/api/auth/password`, {
      method: "POST",
      headers: cookieHeaders(base, sessionA, false),
      body: JSON.stringify({ currentPassword: "alice-pass-1234", newPassword: "new-password-999" }),
    });
    assert.equal(noCsrfPwd.status, 403);

    // With valid CSRF token: self-service password change enforces Cache-Control: no-store
    const badPwd = await fetch(`${base}/api/auth/password`, {
      method: "POST",
      headers: cookieHeaders(base, sessionA, true),
      body: JSON.stringify({ currentPassword: "wrong-password", newPassword: "new-password-999" }),
    });
    assert.equal(badPwd.status, 401);
    assert.equal(badPwd.headers.get("cache-control"), "no-store");

    const okPwd = await fetch(`${base}/api/auth/password`, {
      method: "POST",
      headers: cookieHeaders(base, sessionA, true),
      body: JSON.stringify({ currentPassword: "alice-pass-1234", newPassword: "new-password-999" }),
    });
    assert.equal(okPwd.status, 200);
    assert.equal(okPwd.headers.get("cache-control"), "no-store");
    assert.ok(auth.authenticate(userA.username, "new-password-999"));

    // Brute-force guard on POST /api/auth/password returns 429 after > 20 failed attempts
    for (let i = 0; i < 21; i += 1) {
      const attempt = await fetch(`${base}/api/auth/password`, {
        method: "POST",
        headers: cookieHeaders(base, sessionB, true),
        body: JSON.stringify({ currentPassword: "wrong-password", newPassword: "bob-new-pass-999" }),
      });
      assert.equal(attempt.status, 401);
      assert.equal(attempt.headers.get("cache-control"), "no-store");
    }
    const throttled = await fetch(`${base}/api/auth/password`, {
      method: "POST",
      headers: cookieHeaders(base, sessionB, true),
      body: JSON.stringify({ currentPassword: "bob-pass-5678", newPassword: "bob-new-pass-999" }),
    });
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get("cache-control"), "no-store");
  } finally {
    env.remoteSecurityMode = prevMode;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Issue 661: built-in default public GitHub OAuth Client ID is enabled and overridable", async () => {
  clearGitHubTables();
  const { DEFAULT_SOVREL_GITHUB_CLIENT_ID } = await import("../src/db/githubAuthSchema.js");
  assert.equal(DEFAULT_SOVREL_GITHUB_CLIENT_ID, "Ov23liywLIwBKWkAcW2y");

  const app = express();
  app.use(express.json());
  app.use((req: Request, _res, next) => {
    const header = req.headers.cookie ?? "";
    const parsed: Record<string, string> = {};
    for (const part of header.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) parsed[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    (req as Request & { cookies: Record<string, string> }).cookies = parsed;
    next();
  });
  app.use(
    "/api/auth/github",
    createGitHubAuthRouter({
      database: rawSqlite,
      fetchFn: async () => jsonResponse({}),
      getEnvClientId: () => "",
      getClientSecret: () => "",
    }),
  );
  const { server, url: base } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const statusRes = await fetch(`${base}/api/auth/github/status`, {
      headers: { Cookie: `ch_session=${sessionA}` },
    });
    assert.equal(statusRes.status, 200);
    const body = (await statusRes.json()) as Record<string, unknown>;
    assert.equal(body.configured, true);
    assert.equal(body.deviceFlowEnabled, true);
    assert.equal(body.oauthFlowEnabled, false);
    assert.equal(body.clientIdSource, "default");
    assert.equal(body.clientId, "Ov23liywLIwBKWkAcW2y");

    // DB override still wins over built-in default
    const overrideRes = await fetch(`${base}/api/auth/github/config`, {
      method: "PUT",
      headers: { Cookie: `ch_session=${sessionA}`, "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: "Ov23liCustomOverride01" }),
    });
    assert.equal(overrideRes.status, 200);
    const afterOverride = (await overrideRes.json()) as Record<string, unknown>;
    assert.equal(afterOverride.clientIdSource, "db");
    assert.equal(afterOverride.clientId, "Ov23liCustomOverride01");
  } finally {
    clearGitHubTables();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test.after(() => {
  try {
    rawSqlite.close();
  } catch {
    // Already closed.
  }
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best-effort temp cleanup on Windows.
  }
});
