import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-r3-track6-"));
const dataDir = path.join(tempRoot, "hub-data");
const codexHome = path.join(tempRoot, "codex-home");
const claudeHome = path.join(tempRoot, "claude-home");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(codexHome, { recursive: true });
fs.mkdirSync(claudeHome, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "r3-track6-test-secret-value-0123456789";

const { REMOTE_BOOTSTRAP_PATH_ENTRIES, REMOTE_PATH_BOOTSTRAP_PREFIX, wrapRemoteShellCommand } =
  await import("../src/rpc/remotePathBootstrap.js");
const {
  checkLocalAgyAuthMarkers,
  classifyAgyLoginStatusResult,
  probeSshPosixAgyAuthMarkers,
} = await import("../src/providerProbeAuth.js");
const { parseWindowsProviderProbeResult } = await import("../src/windowsSshProbe.js");
const {
  PROBE_UNKNOWN_LOGIN_TTL_MS,
  PROVIDER_PROBE_TTL_MS,
  clearProviderProbes,
  latestProviderProbe,
  probeProvider,
} = await import("../src/provider-probe.js");
const {
  normalizeRelayAgyUrl,
  normalizeRelayClaudeUrl,
  normalizeRelayCodexUrl,
  normalizeRelayRootUrl,
  resolveActiveAgyRelayEnv,
} = await import("../src/accounts/relayStations.js");
const { createProviderAccountsRouter } = await import("../src/routes/providerAccounts.js");
const {
  classifyGitHubCredentialInput,
  sanitizeGitHubInput,
  validateGitHubClientId,
} = await import("../src/auth/githubOAuth.js");
const { createGitHubAuthRouter, createSovrelRelayConfigRouter } = await import(
  "../src/routes/githubAuth.js"
);
const db = await import("../src/db.js");
const { db: rawSqlite } = await import("../src/db/core.js");
const auth = await import("../src/auth.js");

const userA = db.createUser({
  id: "r3-t6-admin",
  username: "r3-t6-admin",
  passwordHash: auth.hashPassword("admin-pass-1234"),
  role: "admin",
});
const sessionA = auth.createSessionToken(userA.id);

function attachCookies(app: express.Express) {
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
}

test("#10 remotePathBootstrap includes .agy/bin, .claude/local, and safe POSIX proxy extraction", () => {
  assert.ok(REMOTE_BOOTSTRAP_PATH_ENTRIES.includes("$HOME/.agy/bin"));
  assert.ok(REMOTE_BOOTSTRAP_PATH_ENTRIES.includes("$HOME/.claude/local"));
  const wrapped = wrapRemoteShellCommand("'agy' 'login' '--status'");
  assert.ok(wrapped.includes("$HOME/.profile"));
  assert.ok(wrapped.includes("$HOME/.bash_profile"));
  assert.ok(wrapped.includes("$HOME/.bashrc"));
  assert.ok(wrapped.includes("/etc/environment"));
  assert.ok(wrapped.includes("http_proxy"));
  assert.ok(wrapped.includes("https_proxy"));
  assert.ok(wrapped.includes("all_proxy"));
  assert.ok(wrapped.includes("no_proxy"));
  assert.ok(wrapped.includes("HTTP_PROXY"));
  assert.ok(wrapped.includes("HTTPS_PROXY"));
  assert.ok(!REMOTE_PATH_BOOTSTRAP_PREFIX.includes("eval "));
  assert.equal(wrapRemoteShellCommand(wrapped), wrapped);
});

test("#10 AGY login status treats proxy/network exit-1 failures as unknown and falls back to antigravity_state.pbtxt & XDG markers", async () => {
  const networkFailures = [
    "Could not verify saved credentials: context deadline exceeded",
    "Get https://oauth2.googleapis.com: i/o timeout",
    "dial tcp 142.250.1.1:443: connection refused",
    "network is unreachable",
    "tls handshake timeout",
  ];
  for (const stderr of networkFailures) {
    assert.equal(
      classifyAgyLoginStatusResult({
        ok: false,
        stdout: "",
        stderr,
        code: 1,
        timedOut: false,
      }),
      "unknown",
      stderr,
    );
  }
  assert.equal(
    classifyAgyLoginStatusResult({
      ok: false,
      stdout: "Not signed in.\n",
      stderr: "",
      code: 1,
      timedOut: false,
    }),
    "unauthenticated",
  );

  // Banner noise before __SOVREL_AGY_AUTH__=ok must not break SSH marker parsing
  const markerAuth = await probeSshPosixAgyAuthMarkers(async (cmd) => {
    assert.ok(cmd[2]?.includes("antigravity_state.pbtxt"));
    assert.ok(cmd[2]?.includes("accounts.json"));
    assert.ok(cmd[2]?.includes("agy-key.env"));
    assert.ok(cmd[2]?.includes("GEMINI_API_KEY"));
    assert.ok(cmd[2]?.includes("antigravity*"));
    return {
      ok: true,
      stdout: "Welcome to zgca!\n__SOVREL_AGY_AUTH__=ok\n",
      stderr: "",
      code: 0,
      timedOut: false,
    };
  });
  assert.equal(markerAuth, "authenticated");

  // Local marker detection finds antigravity_state.pbtxt and XDG config marker
  const fakeHome = path.join(tempRoot, "agy-local-home");
  const statePath = path.join(fakeHome, ".gemini", "antigravity-cli", "antigravity_state.pbtxt");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, "state_version: 1\nemail: hidden\n");
  assert.equal(checkLocalAgyAuthMarkers({ HOME: fakeHome, USERPROFILE: fakeHome }), "authenticated");

  const fakeXdgHome = path.join(tempRoot, "agy-xdg-home");
  const xdgMarker = path.join(fakeXdgHome, ".config", "antigravity-cli", "auth.json");
  fs.mkdirSync(path.dirname(xdgMarker), { recursive: true });
  fs.writeFileSync(xdgMarker, '{"ok":true}');
  assert.equal(
    checkLocalAgyAuthMarkers({ HOME: fakeXdgHome, USERPROFILE: fakeXdgHome }),
    "authenticated",
  );

  // Windows SSH probe uses authMarkerFound fallback when login --status hits proxy failure
  const winParsed = parseWindowsProviderProbeResult("agy", {
    ok: true,
    stdout: JSON.stringify({
      found: true,
      exitCode: 0,
      versionText: "1.6.4",
      loginStatusExit: 1,
      loginStatusText: "Could not verify saved credentials: i/o timeout",
      authExit: null,
      authText: "",
      whoamiExit: null,
      whoamiText: "",
      authMarkerFound: true,
    }),
    stderr: "",
    code: 0,
    timedOut: false,
  });
  assert.equal(winParsed.availability, "available");
  assert.equal(winParsed.loginStatus, "authenticated");
});

test("#10 provider-probe uses 60s TTL for available + unknown/null loginStatus", async () => {
  assert.equal(PROBE_UNKNOWN_LOGIN_TTL_MS, 60_000);
  assert.ok(PROBE_UNKNOWN_LOGIN_TTL_MS < PROVIDER_PROBE_TTL_MS);

  const host = {
    id: "r3-t6-zgca",
    userId: userA.id,
    config: { name: "zgca", kind: "ssh" as const, sshTarget: "root@zgca.invalid", agyBin: "agy" },
    createdAt: 0,
    updatedAt: 0,
  };
  let calls = 0;
  const unknownRunner = async (_cfg: unknown, cmd: string[]) => {
    calls += 1;
    const args = cmd[0] === "env" ? cmd.slice(2) : cmd;
    if (args[1] === "--version") {
      return { ok: true, stdout: "1.6.4\n", stderr: "", code: 0, timedOut: false };
    }
    if (args[1] === "login" && args[2] === "--status") {
      return {
        ok: false,
        stdout: "",
        stderr: "Could not verify saved credentials: context deadline exceeded",
        code: 1,
        timedOut: false,
      };
    }
    return { ok: false, stdout: "", stderr: "", code: 2, timedOut: false };
  };

  const t0 = 1_760_000_000_000;
  const first = await probeProvider(userA.id, host, "agy", {
    now: t0,
    force: true,
    runner: unknownRunner,
  });
  assert.equal(first.availability, "available");
  assert.equal(first.loginStatus, "unknown");
  assert.equal(first.expiresAt, t0 + 60_000);
  assert.equal(calls, 3);

  // At t0 + 65s, non-force read triggers background re-probe (stale) instead of caching for 10min
  await probeProvider(userA.id, host, "agy", {
    now: t0 + 65_000,
    force: false,
    runner: unknownRunner,
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(calls > 3, "unknown login probe must revalidate after 60s");
  assert.equal(latestProviderProbe(userA.id, host.id, "agy")?.probedAt, t0 + 65_000);
  clearProviderProbes(userA.id, host.id);
});

test("Special #2 relay stations normalize URLs, hide secrets, discover models, apply to Codex/Claude/AGY, and toggle AGY off", async () => {
  assert.equal(normalizeRelayRootUrl("https://relay.example.com/v1/"), "https://relay.example.com");
  assert.equal(normalizeRelayCodexUrl("https://relay.example.com"), "https://relay.example.com/v1");
  assert.equal(normalizeRelayClaudeUrl("https://relay.example.com/v1/"), "https://relay.example.com");
  assert.equal(normalizeRelayAgyUrl("https://relay.example.com/v1"), "https://relay.example.com");

  const secretKey = "sk-relay-super-secret-value-9988";
  let seenAuthHeader = "";
  let seenModelsUrl = "";

  const app = express();
  app.use(express.json());
  attachCookies(app);
  app.use(
    "/api/provider-accounts",
    createProviderAccountsRouter({
      codexOptions: { codexHome, dataDir },
      claudeOptions: { claudeHome, dataDir },
      relayOptions: {
        dataDir,
        fetchFn: async (input, init) => {
          seenModelsUrl = String(input);
          seenAuthHeader = new Headers(init?.headers).get("authorization") ?? "";
          return new Response(
            JSON.stringify({ data: [{ id: "gpt-5-codex" }, { id: "claude-sonnet-4-5" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      },
    }),
  );

  const { server, url: base } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const authHeader = { Cookie: `ch_session=${sessionA}`, "Content-Type": "application/json" };

    // Create station
    const createRes = await fetch(`${base}/api/provider-accounts/relays`, {
      method: "POST",
      headers: authHeader,
      body: JSON.stringify({
        name: "My Primary Relay",
        baseUrl: "https://relay.example.com/v1/",
        apiKey: secretKey,
        defaultModel: "gpt-5-codex",
        targets: ["codex", "claude-code", "agy"],
      }),
    });
    assert.equal(createRes.status, 201);
    const createText = await createRes.text();
    assert.ok(!createText.includes(secretKey), "raw API key must never leave HTTP response");
    const created = JSON.parse(createText) as {
      station: { id: string; baseUrl: string; codexUrl: string; claudeUrl: string; agyUrl: string; maskedApiKey: string };
    };
    assert.equal(created.station.baseUrl, "https://relay.example.com");
    assert.equal(created.station.codexUrl, "https://relay.example.com/v1");
    assert.equal(created.station.claudeUrl, "https://relay.example.com");
    assert.equal(created.station.agyUrl, "https://relay.example.com");
    assert.match(created.station.maskedApiKey, /9988$/);

    // Discover models
    const discoverRes = await fetch(
      `${base}/api/provider-accounts/relays/${created.station.id}/discover-models`,
      { method: "POST", headers: authHeader, body: JSON.stringify({}) },
    );
    assert.equal(discoverRes.status, 200);
    const discovered = (await discoverRes.json()) as { ok: boolean; models: string[] };
    assert.equal(discovered.ok, true);
    assert.equal(seenModelsUrl, "https://relay.example.com/v1/models");
    assert.equal(seenAuthHeader, `Bearer ${secretKey}`);
    assert.deepEqual(discovered.models, ["claude-sonnet-4-5", "gpt-5-codex"]);

    // Apply to all 3 targets
    const applyRes = await fetch(
      `${base}/api/provider-accounts/relays/${created.station.id}/apply`,
      {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ targets: ["codex", "claude-code", "agy"] }),
      },
    );
    assert.equal(applyRes.status, 200);
    const appliedText = await applyRes.text();
    assert.ok(!appliedText.includes(secretKey));
    const applied = JSON.parse(appliedText) as {
      appliedTargets: string[];
      agyRelay: { enabled: boolean; baseUrl: string };
    };
    assert.deepEqual(applied.appliedTargets, ["codex", "claude-code", "agy"]);
    assert.equal(applied.agyRelay.enabled, true);
    assert.equal(applied.agyRelay.baseUrl, "https://relay.example.com");

    // Verify Codex config got /v1, Claude settings got root URL, AGY env helper injects keys
    const codexToml = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    assert.ok(codexToml.includes('base_url = "https://relay.example.com/v1"'));
    const claudeSettings = JSON.parse(
      fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8"),
    ) as { env: Record<string, string> };
    assert.equal(claudeSettings.env.ANTHROPIC_BASE_URL, "https://relay.example.com");
    assert.deepEqual(resolveActiveAgyRelayEnv({ dataDir }), {
      GEMINI_API_KEY: secretKey,
      GOOGLE_GEMINI_BASE_URL: "https://relay.example.com",
      GEMINI_MODEL: "gpt-5-codex",
    });

    // Toggle AGY relay off -> returns empty env overlay
    const disableRes = await fetch(`${base}/api/provider-accounts/relays/agy/disable`, {
      method: "POST",
      headers: authHeader,
      body: JSON.stringify({}),
    });
    assert.equal(disableRes.status, 200);
    assert.deepEqual(resolveActiveAgyRelayEnv({ dataDir }), {});
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Special #3 GitHub multi-token sanitization/rejection, token-link, cli-link, and Sovrel relay-config", async () => {
  assert.equal(sanitizeGitHubInput('GITHUB_CLIENT_ID="Ov23liTestClientId123"'), "Ov23liTestClientId123");
  assert.equal(classifyGitHubCredentialInput("ghp_1234567890abcdef").kind, "pat");
  assert.equal(classifyGitHubCredentialInput("github_pat_1234567890").kind, "pat");
  assert.equal(classifyGitHubCredentialInput("gho_1234567890abcdef").kind, "pat");
  assert.equal(classifyGitHubCredentialInput("Ov23liTestClientId123").kind, "oauth_client_id");
  assert.equal(validateGitHubClientId("ghp_1234567890abcdef").ok, false);
  assert.equal(validateGitHubClientId("github_pat_1234567890").ok, false);
  assert.equal(validateGitHubClientId("gho_1234567890abcdef").ok, false);
  assert.equal(validateGitHubClientId('CLIENT_ID="Ov23liTestClientId123"').ok, true);

  rawSqlite.exec("DELETE FROM github_oauth_links; DELETE FROM github_auth_config;");
  const fakePat = "ghp_ephemeralTokenNeverPersist1234";
  const relayToken = "relay-secret-token-value-5678";

  const app = express();
  app.use(express.json());
  attachCookies(app);
  app.use(
    "/api/auth/github",
    createGitHubAuthRouter({
      database: rawSqlite,
      dataDir,
      fetchFn: async (input) => {
        if (String(input).includes("api.github.com/user")) {
          return new Response(
            JSON.stringify({ id: 31337, login: "pat-user", name: "PAT User", avatar_url: null }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      },
      fetchGhCliUser: async () => ({
        id: 42424,
        login: "cli-user",
        name: "CLI User",
        avatarUrl: null,
      }),
    }),
  );
  app.use(
    "/api/auth/relay-config",
    createSovrelRelayConfigRouter({
      dataDir,
      fetchFn: async () => new Response("upgrade required", { status: 426 }),
    }),
  );

  const { server, url: base } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const authHeader = { Cookie: `ch_session=${sessionA}`, "Content-Type": "application/json" };

    // Reject PAT in /config
    const rejectPat = await fetch(`${base}/api/auth/github/config`, {
      method: "PUT",
      headers: authHeader,
      body: JSON.stringify({ clientId: fakePat }),
    });
    assert.equal(rejectPat.status, 400);

    // One-time token-link verifies and never persists PAT
    const tokRes = await fetch(`${base}/api/auth/github/token-link`, {
      method: "POST",
      headers: authHeader,
      body: JSON.stringify({ token: `TOKEN="${fakePat}"` }),
    });
    assert.equal(tokRes.status, 200);
    const tokText = await tokRes.text();
    assert.ok(!tokText.includes(fakePat));
    assert.equal((JSON.parse(tokText) as { linkedAccount: { login: string } }).linkedAccount.login, "pat-user");
    const dbDump = JSON.stringify(rawSqlite.prepare("SELECT * FROM github_oauth_links").all());
    assert.ok(!dbDump.includes(fakePat));

    // One-click CLI link updates linked account
    const cliRes = await fetch(`${base}/api/auth/github/cli-link`, {
      method: "POST",
      headers: authHeader,
      body: JSON.stringify({}),
    });
    assert.equal(cliRes.status, 200);
    assert.equal(((await cliRes.json()) as { linkedAccount: { login: string } }).linkedAccount.login, "cli-user");

    // Relay config PUT / GET / POST test (never returns plaintext token)
    const putRelay = await fetch(`${base}/api/auth/relay-config`, {
      method: "PUT",
      headers: authHeader,
      body: JSON.stringify({
        serverUrl: "wss://relay.sovrel.test/",
        routeId: "team-a",
        token: relayToken,
      }),
    });
    assert.equal(putRelay.status, 200);
    const putRelayText = await putRelay.text();
    assert.ok(!putRelayText.includes(relayToken));
    const parsedPut = JSON.parse(putRelayText) as { serverUrl: string; routeId: string; maskedToken: string; tokenConfigured: boolean };
    assert.equal(parsedPut.serverUrl, "wss://relay.sovrel.test");
    assert.equal(parsedPut.routeId, "team-a");
    assert.equal(parsedPut.tokenConfigured, true);
    assert.match(parsedPut.maskedToken, /5678$/);

    const getRelayText = await (await fetch(`${base}/api/auth/relay-config`, { headers: authHeader })).text();
    assert.ok(!getRelayText.includes(relayToken));

    const testRelay = await fetch(`${base}/api/auth/relay-config/test`, {
      method: "POST",
      headers: authHeader,
      body: JSON.stringify({}),
    });
    assert.equal(testRelay.status, 200);
    assert.equal(((await testRelay.json()) as { ok: boolean }).ok, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test.after(() => {
  try {
    rawSqlite.close();
  } catch {
    /* already closed */
  }
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* best-effort temp cleanup */
  }
});
