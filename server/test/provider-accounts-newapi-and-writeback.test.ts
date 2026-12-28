import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-578-p3-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "sovrel-578-phase3-master-secret-value-0123456789";

const { readRelaySecretFileWithMigration } = await import("../src/accounts/relayCrypto.js");
const {
  createRelayStation,
  deleteRelayStation,
  resolveRelayStationCredential,
  resolveRelayStationManagementCredential,
  setRelayStationManagementCredential,
} = await import("../src/accounts/relayStations.js");
const {
  fetchNewApiOverview,
  listNewApiTokens,
} = await import("../src/accounts/newApiAdapter.js");
const {
  MAX_CLI_WRITEBACK_BACKUPS,
  applyCliWriteback,
  listCliWritebackBackups,
  previewCliWriteback,
  rollbackCliWriteback,
} = await import("../src/accounts/cliWriteback.js");
const { createProviderAccountsRouter } = await import("../src/routes/providerAccounts.js");
const db = await import("../src/db.js");
const { db: rawSqlite } = await import("../src/db/core.js");
const auth = await import("../src/auth.js");

const userA = db.createUser({
  id: "u-578p3-a",
  username: "u-578p3-a",
  passwordHash: auth.hashPassword("alpha-pass-1234"),
  role: "admin",
});
const userB = db.createUser({
  id: "u-578p3-b",
  username: "u-578p3-b",
  passwordHash: auth.hashPassword("beta-pass-1234"),
  role: "user",
});
const sessionA = auth.createSessionToken(userA.id);
const sessionB = auth.createSessionToken(userB.id);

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

function makeSandbox(name: string) {
  const root = fs.mkdtempSync(path.join(tempRoot, `${name}-`));
  const store = path.join(root, "data");
  const codexHome = path.join(root, "codex");
  const claudeHome = path.join(root, "claude");
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(claudeHome, { recursive: true });
  return { root, store, codexHome, claudeHome };
}

test("#578-p3 dual-credential separation stores management_token in <id>.management.json with distinct AAD and validates managementUserId", () => {
  const sb = makeSandbox("dual-cred");
  const apiKey = "sk-runtime-api-key-11112222";
  const mgmtToken = "mgmt-access-token-33334444";
  const created = createRelayStation(
    { name: "NewAPI Main", baseUrl: "https://newapi.example.com", apiKey, adapter: "newapi" },
    { dataDir: sb.store, ownerUserId: userA.id },
  );
  const id = created.station.id;

  // Reject CRLF/space/control chars in managementUserId
  for (const badId of ["", "1\r\nX-Inject: true", "user with space", "bad/id", "a".repeat(65)]) {
    assert.throws(
      () =>
        setRelayStationManagementCredential(
          id,
          { managementUserId: badId, managementToken: mgmtToken },
          { dataDir: sb.store, ownerUserId: userA.id },
        ),
      (err: unknown) => (err as { code?: string }).code === "invalid_management_user_id",
    );
  }

  const configured = setRelayStationManagementCredential(
    id,
    { managementUserId: "42", managementToken: mgmtToken },
    { dataDir: sb.store, ownerUserId: userA.id },
  );
  assert.equal(configured.station.managementConfigured, true);
  assert.equal(configured.station.managementUserId, "42");
  assert.equal(configured.station.managementCredentialRevision, 1);
  assert.match(configured.station.maskedManagementToken ?? "", /4444$/);
  assert.ok(!JSON.stringify(configured).includes(mgmtToken));
  assert.ok(!JSON.stringify(configured).includes(apiKey));

  const relaysDir = path.join(sb.store, "provider-accounts", "relays");
  const runtimeFile = path.join(relaysDir, `${id}.json`);
  const mgmtFile = path.join(relaysDir, `${id}.management.json`);
  assert.ok(fs.existsSync(runtimeFile));
  assert.ok(fs.existsSync(mgmtFile));
  assert.ok(!fs.readFileSync(mgmtFile, "utf8").includes(mgmtToken));
  const mgmtDisk = JSON.parse(fs.readFileSync(mgmtFile, "utf8")) as { keyRole: string; revision: number };
  assert.equal(mgmtDisk.keyRole, "management_token");
  assert.equal(mgmtDisk.revision, 1);

  // Swapping role binding must fail closed (distinct AAD!)
  assert.throws(
    () =>
      readRelaySecretFileWithMigration(mgmtFile, {
        ownerScope: userA.id,
        accountId: id,
        keyRole: "api_key",
        credentialRevision: 1,
      }),
    /credential_corrupt|corrupt/i,
  );

  // Cross-user isolation
  assert.throws(
    () => resolveRelayStationManagementCredential(id, { dataDir: sb.store, ownerUserId: userB.id }),
    (err: unknown) => (err as { status?: number }).status === 404,
  );

  // Delete clears both encrypted secret files
  deleteRelayStation(id, { dataDir: sb.store, ownerUserId: userA.id });
  assert.ok(!fs.existsSync(runtimeFile));
  assert.ok(!fs.existsSync(mgmtFile));
});

test("#578-p3 NewAPI adapter handles overview, token fallback, WAF/auth/HTML/timeout/TLS/size errors, pricing, masked tokens, bind, and secret redaction", async () => {
  const sb = makeSandbox("newapi-http");
  const apiKey = "sk-runtime-secret-aaaa1111";
  const mgmtToken = "mgmt-secret-bbbb2222";
  const upstreamRawKey = "rawNewApiTokenKey999988887777";
  const expectedNormalized = `sk-${upstreamRawKey}`;

  let currentHandler: (url: string, init?: RequestInit) => Promise<Response> | Response = () =>
    new Response("{}", { status: 404 });

  const app = express();
  app.use(express.json());
  attachCookies(app);
  app.use(
    "/api/provider-accounts",
    createProviderAccountsRouter({
      codexOptions: { codexHome: sb.codexHome, dataDir: sb.store },
      claudeOptions: { claudeHome: sb.claudeHome, dataDir: sb.store },
      relayOptions: {
        dataDir: sb.store,
        lookupFn: async () => ["93.184.216.34"],
        fetchFn: async (input, init) => currentHandler(String(input), init),
      },
    }),
  );

  const { server, url: base } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const authA = { Cookie: `ch_session=${sessionA}`, "Content-Type": "application/json" };
    const authB = { Cookie: `ch_session=${sessionB}`, "Content-Type": "application/json" };

    // Create public HTTPS NewAPI station
    const created = (await (
      await fetch(`${base}/api/provider-accounts/relays`, {
        method: "POST",
        headers: authA,
        body: JSON.stringify({
          name: "NewAPI Prod",
          baseUrl: "https://api.newapi.test",
          apiKey,
          adapter: "newapi",
        }),
      })
    ).json()) as { station: { id: string } };
    const sid = created.station.id;

    // Without management credentials: tokens endpoint requires 400 management_credential_required
    const noMgmtTokens = await fetch(`${base}/api/provider-accounts/relays/${sid}/newapi/tokens`, { headers: authA });
    assert.equal(noMgmtTokens.status, 400);
    assert.equal(((await noMgmtTokens.json()) as { code: string }).code, "management_credential_required");

    // Token fallback overview when management credentials are absent
    currentHandler = (url, init) => {
      assert.equal(url, "https://api.newapi.test/api/usage/token/");
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${apiKey}`);
      return new Response(
        JSON.stringify({ code: true, data: { name: "cli-key", total_available: 1_000_000, total_used: 250_000 } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const fallbackOv = (await (
      await fetch(`${base}/api/provider-accounts/relays/${sid}/newapi/overview`, { headers: authA })
    ).json()) as { ok: boolean; credentialTier: string; unitAssumption: string; remainingUsd: number; usedUsd: number };
    assert.equal(fallbackOv.ok, true);
    assert.equal(fallbackOv.credentialTier, "token_fallback");
    assert.equal(fallbackOv.unitAssumption, "default_500000");
    assert.equal(fallbackOv.remainingUsd, 2);
    assert.equal(fallbackOv.usedUsd, 0.5);

    // Save management credential via HTTP
    const putMgmt = await fetch(`${base}/api/provider-accounts/relays/${sid}/management-credential`, {
      method: "PUT",
      headers: authA,
      body: JSON.stringify({ managementUserId: "7", managementToken: mgmtToken }),
    });
    assert.equal(putMgmt.status, 200);
    assert.ok(!(await putMgmt.text()).includes(mgmtToken));

    // Cross-user 404 on management & newapi endpoints
    assert.equal(
      (await fetch(`${base}/api/provider-accounts/relays/${sid}/newapi/overview`, { headers: authB })).status,
      404,
    );

    // Management overview with server-reported quota_per_unit
    currentHandler = (url, init) => {
      assert.equal(url, "https://api.newapi.test/api/user/self");
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${mgmtToken}`);
      assert.equal(new Headers(init?.headers).get("new-api-user"), "7");
      return new Response(
        JSON.stringify({
          success: true,
          data: { quota: 2_000_000, used_quota: 500_000, quota_per_unit: 1_000_000, group: "vip", username: "owner" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const mgmtOv = (await (
      await fetch(`${base}/api/provider-accounts/relays/${sid}/newapi/overview`, { headers: authA })
    ).json()) as { ok: boolean; credentialTier: string; unitAssumption: string; remainingUsd: number; group: string };
    assert.equal(mgmtOv.ok, true);
    assert.equal(mgmtOv.credentialTier, "management");
    assert.equal(mgmtOv.unitAssumption, "server_reported");
    assert.equal(mgmtOv.remainingUsd, 2);
    assert.equal(mgmtOv.group, "vip");

    // Honest WAF / Auth / HTML / Unsupported / Timeout / TLS / Oversized / Redirect errors (never $0)
    const cases: Array<[string, () => Response | Promise<Response>]> = [
      ["waf_blocked", () => new Response("<html><title>Just a moment...</title>Cloudflare</html>", { status: 403, headers: { "Content-Type": "text/html" } })],
      ["auth_failed", () => new Response(JSON.stringify({ message: `bad ${mgmtToken} and ${apiKey}` }), { status: 401, headers: { "Content-Type": "application/json" } })],
      ["invalid_json", () => new Response("<html><body>Hello</body></html>", { status: 200, headers: { "Content-Type": "text/html" } })],
      ["unsupported", () => new Response("not found", { status: 404 })],
      ["timeout", () => { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }],
      ["tls_error", () => { throw new Error("UNABLE_TO_VERIFY_LEAF_SIGNATURE"); }],
      ["response_too_large", () => new Response("a".repeat(300 * 1024), { status: 200, headers: { "Content-Type": "application/json" } })],
      ["upstream_error", () => new Response("", { status: 302, headers: { Location: "http://127.0.0.1/" } })],
    ];
    for (const [expectedCode, fn] of cases) {
      currentHandler = fn;
      const ovText = await (await fetch(`${base}/api/provider-accounts/relays/${sid}/newapi/overview`, { headers: authA })).text();
      assert.ok(!ovText.includes(apiKey), "apiKey must be redacted");
      assert.ok(!ovText.includes(mgmtToken), "mgmtToken must be redacted");
      const ov = JSON.parse(ovText) as { ok: boolean; errorCode: string; remainingUsd: number | null };
      assert.equal(ov.ok, false);
      assert.equal(ov.errorCode, expectedCode);
      assert.equal(ov.remainingUsd, null, `${expectedCode} must not fabricate $0`);
    }

    // Secret scrubbing in upstream 500 JSON message
    currentHandler = () =>
      new Response(JSON.stringify({ success: false, message: `leaked ${apiKey} and ${mgmtToken}` }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    const scrubbedText = await (
      await fetch(`${base}/api/provider-accounts/relays/${sid}/newapi/overview`, { headers: authA })
    ).text();
    assert.ok(!scrubbedText.includes(apiKey));
    assert.ok(!scrubbedText.includes(mgmtToken));

    // Pricing endpoint
    currentHandler = (url) => {
      assert.equal(url, "https://api.newapi.test/api/pricing");
      return new Response(
        JSON.stringify({
          success: true,
          data: [{ model_name: "gpt-5-codex", quota_type: 0, model_ratio: 1.5, completion_ratio: 4, model_price: 0, enable_groups: ["default", "vip"], supported_endpoint_types: ["openai"] }],
          group_ratio: { default: 1, vip: 0.8 },
          usable_group: { default: "Default", vip: "VIP" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const pricing = (await (
      await fetch(`${base}/api/provider-accounts/relays/${sid}/newapi/pricing`, { headers: authA })
    ).json()) as { ok: boolean; models: Array<{ modelName: string; modelRatio: number; completionRatio: number }>; groupRatios: Record<string, number> };
    assert.equal(pricing.ok, true);
    assert.equal(pricing.models[0]?.modelName, "gpt-5-codex");
    assert.equal(pricing.models[0]?.modelRatio, 1.5);
    assert.equal(pricing.models[0]?.completionRatio, 4);
    assert.equal(pricing.groupRatios.vip, 0.8);

    // Tokens listing (paginated { items } format) — zero plaintext key in response!
    currentHandler = (url) => {
      assert.equal(url, "https://api.newapi.test/api/token/?p=0&size=20");
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            total: 2,
            items: [
              { id: 11, name: "Work Key", key: upstreamRawKey, group: "vip", status: 1 },
              { id: 12, name: "Masked Key", key: "sk-abc***999", group: "default", status: 1 },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const tokensText = await (
      await fetch(`${base}/api/provider-accounts/relays/${sid}/newapi/tokens?p=0&size=20`, { headers: authA })
    ).text();
    assert.ok(!tokensText.includes(upstreamRawKey), "raw token key must never leak to browser");
    const tokensJson = JSON.parse(tokensText) as { ok: boolean; total: number; tokens: Array<{ id: string; maskedKey: string; keyAvailable: boolean }> };
    assert.equal(tokensJson.ok, true);
    assert.equal(tokensJson.total, 2);
    assert.equal(tokensJson.tokens[0]?.keyAvailable, true);
    assert.match(tokensJson.tokens[0]?.maskedKey ?? "", /^sk-\.\.\.7777$/);
    assert.equal(tokensJson.tokens[1]?.keyAvailable, false);

    // Bind masked key -> 422 token_key_unavailable
    currentHandler = () =>
      new Response(JSON.stringify({ success: true, data: { id: 12, name: "Masked", key: "sk-abc***999" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const maskedBind = await fetch(`${base}/api/provider-accounts/relays/${sid}/newapi/tokens/12/bind`, {
      method: "POST",
      headers: authA,
      body: JSON.stringify({ mode: "update" }),
    });
    assert.equal(maskedBind.status, 422);
    assert.equal(((await maskedBind.json()) as { code: string }).code, "token_key_unavailable");

    // Bind valid key (update station -> 200, bumps credentialRevision, normalizes sk- prefix)
    currentHandler = () =>
      new Response(JSON.stringify({ success: true, data: { id: 11, name: "Work Key", key: upstreamRawKey, group: "vip" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const updateBind = await fetch(`${base}/api/provider-accounts/relays/${sid}/newapi/tokens/11/bind`, {
      method: "POST",
      headers: authA,
      body: JSON.stringify({ mode: "update" }),
    });
    assert.equal(updateBind.status, 200);
    const updateText = await updateBind.text();
    assert.ok(!updateText.includes(upstreamRawKey));
    const updateJson = JSON.parse(updateText) as { station: { credentialRevision: number; boundNewApiToken: { tokenId: string } } };
    assert.equal(updateJson.station.credentialRevision, 2);
    assert.equal(updateJson.station.boundNewApiToken.tokenId, "11");
    assert.equal(
      resolveRelayStationCredential(sid, { dataDir: sb.store, ownerUserId: userA.id }).apiKey,
      expectedNormalized,
    );

    // Bind valid key (create_sibling -> 201)
    const siblingBind = await fetch(`${base}/api/provider-accounts/relays/${sid}/newapi/tokens/11/bind`, {
      method: "POST",
      headers: authA,
      body: JSON.stringify({ mode: "create_sibling", name: "Sibling Station" }),
    });
    assert.equal(siblingBind.status, 201);
    const siblingJson = (await siblingBind.json()) as { station: { id: string; name: string; adapter: string } };
    assert.notEqual(siblingJson.station.id, sid);
    assert.equal(siblingJson.station.name, "Sibling Station");
    assert.equal(siblingJson.station.adapter, "newapi");

    // Loopback gate on private station
    const localStation = createRelayStation(
      { name: "Local NewAPI", baseUrl: "http://127.0.0.1:3000", apiKey: "sk-local-12345678", adapter: "newapi" },
      { dataDir: sb.store, ownerUserId: userA.id },
    );
    const proxiedLocal = await fetch(`${base}/api/provider-accounts/relays/${localStation.station.id}/newapi/overview`, {
      headers: { ...authA, "X-Forwarded-For": "203.0.113.99" },
    });
    assert.equal(proxiedLocal.status, 403);
    assert.equal(((await proxiedLocal.json()) as { code: string }).code, "loopback_required");

    // Direct DNS rebinding check on public-https station rejects before fetch
    let rebindFetched = false;
    await assert.rejects(
      () =>
        fetchNewApiOverview(sid, {
          dataDir: sb.store,
          ownerUserId: userA.id,
          lookupFn: async () => ["169.254.169.254"],
          fetchFn: async () => {
            rebindFetched = true;
            return new Response("{}", { status: 200 });
          },
        }),
      /network class|unsafe_base_url/i,
    );
    assert.equal(rebindFetched, false);
    await assert.rejects(
      () =>
        listNewApiTokens(sid, {
          dataDir: sb.store,
          ownerUserId: userA.id,
          lookupFn: async () => ["127.0.0.1"],
          fetchFn: async () => new Response("{}", { status: 200 }),
        }),
      /network class|unsafe_base_url/i,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("#578-p3 CLI writeback enforces loopback gate, redacted preview, OAuth warning, confirm, CAS 409, max-5 backups, auto-rollback, explicit rollback, and symlink fence", async () => {
  const sb = makeSandbox("writeback");
  const apiKey = "sk-wb-relay-secret-55667788";
  const oauthAccessToken = "oauth-jwt-access-token-secret-9999";
  const station = createRelayStation(
    { name: "WB Relay", baseUrl: "https://wb.example.com", apiKey, defaultModel: "gpt-5-codex", targets: ["codex", "claude-code", "agy"] },
    { dataDir: sb.store, ownerUserId: userA.id },
  ).station;

  // Seed existing Codex OAuth auth.json & config.toml (claude/settings.json intentionally absent -> existed: false)
  const codexAuthPath = path.join(sb.codexHome, "auth.json");
  const codexConfigPath = path.join(sb.codexHome, "config.toml");
  const claudeSettingsPath = path.join(sb.claudeHome, "settings.json");
  const originalCodexAuth = JSON.stringify({ tokens: { access_token: oauthAccessToken, id_token: "id-tok-secret" } }, null, 2);
  const originalCodexConfig = 'model = "o3"\n';
  fs.writeFileSync(codexAuthPath, originalCodexAuth);
  fs.writeFileSync(codexConfigPath, originalCodexConfig);

  const app = express();
  app.use(express.json());
  attachCookies(app);
  app.use(
    "/api/provider-accounts",
    createProviderAccountsRouter({
      codexOptions: { codexHome: sb.codexHome, dataDir: sb.store },
      claudeOptions: { claudeHome: sb.claudeHome, dataDir: sb.store },
      relayOptions: { dataDir: sb.store },
    }),
  );

  const { server, url: base } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const authA = { Cookie: `ch_session=${sessionA}`, "Content-Type": "application/json" };

    // Loopback gate on all 4 writeback routes
    for (const [method, urlPath, body] of [
      ["POST", `/api/provider-accounts/relays/${station.id}/cli-writeback/preview`, { targets: ["codex"] }],
      ["POST", `/api/provider-accounts/relays/${station.id}/cli-writeback/apply`, { targets: ["codex"], confirmed: true, expectedDigests: {} }],
      ["GET", "/api/provider-accounts/relays/cli-writeback/backups", undefined],
      ["POST", "/api/provider-accounts/relays/cli-writeback/rollback", { backupId: "wb-1-abc", confirmed: true }],
    ] as const) {
      const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: { ...authA, "X-Forwarded-For": "203.0.113.10" },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(res.status, 403, `${method} ${urlPath} must require direct loopback`);
      assert.equal(((await res.json()) as { code: string }).code, "loopback_required");
    }

    // Preview shows OAuth warning and redacts all secrets & raw OS paths
    const prevText = await (
      await fetch(`${base}/api/provider-accounts/relays/${station.id}/cli-writeback/preview`, {
        method: "POST",
        headers: authA,
        body: JSON.stringify({ targets: ["codex", "claude-code", "agy"] }),
      })
    ).text();
    assert.ok(!prevText.includes(apiKey), "preview must redact relay apiKey");
    assert.ok(!prevText.includes(oauthAccessToken), "preview must redact Codex OAuth token");
    assert.ok(!prevText.includes("id-tok-secret"), "preview must redact id_token");
    assert.ok(!prevText.includes(tempRoot), "preview must not leak raw OS path");
    const prev = JSON.parse(prevText) as { warnings: string[]; expectedDigests: Record<string, string> };
    assert.ok(prev.warnings.includes("codex_oauth_will_be_replaced"));

    // Confirm required on apply
    const unconfirmed = await fetch(`${base}/api/provider-accounts/relays/${station.id}/cli-writeback/apply`, {
      method: "POST",
      headers: authA,
      body: JSON.stringify({ targets: ["codex"], expectedDigests: prev.expectedDigests, confirmed: false }),
    });
    assert.equal(unconfirmed.status, 400);
    assert.equal(((await unconfirmed.json()) as { code: string }).code, "cli_writeback_confirmation_required");

    // CAS conflict (409) when file changes between preview and apply
    fs.writeFileSync(codexConfigPath, 'model = "changed"\n');
    const conflict = await fetch(`${base}/api/provider-accounts/relays/${station.id}/cli-writeback/apply`, {
      method: "POST",
      headers: authA,
      body: JSON.stringify({ targets: ["codex", "claude-code", "agy"], expectedDigests: prev.expectedDigests, confirmed: true }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(((await conflict.json()) as { code: string }).code, "cli_writeback_revision_conflict");
    fs.writeFileSync(codexConfigPath, originalCodexConfig);

    // Fresh preview + apply writes files, creates backup, records appliedTargets
    const prev2 = (await (
      await fetch(`${base}/api/provider-accounts/relays/${station.id}/cli-writeback/preview`, {
        method: "POST",
        headers: authA,
        body: JSON.stringify({ targets: ["codex", "claude-code", "agy"] }),
      })
    ).json()) as { expectedDigests: Record<string, string> };
    const appliedRes = await fetch(`${base}/api/provider-accounts/relays/${station.id}/cli-writeback/apply`, {
      method: "POST",
      headers: authA,
      body: JSON.stringify({ targets: ["codex", "claude-code", "agy"], expectedDigests: prev2.expectedDigests, confirmed: true }),
    });
    assert.equal(appliedRes.status, 200);
    const applied = (await appliedRes.json()) as { backup: { backupId: string }; appliedTargets: string[]; stations: Array<{ id: string; appliedTargets: string[] }> };
    assert.deepEqual(applied.appliedTargets, ["codex", "claude-code", "agy"]);
    assert.ok(fs.existsSync(claudeSettingsPath));
    assert.ok(fs.readFileSync(codexAuthPath, "utf8").includes(apiKey));
    assert.deepEqual(applied.stations.find((s) => s.id === station.id)?.appliedTargets, ["codex", "claude-code", "agy"]);

    // Backups list hides raw paths & secrets
    const backupsText = await (await fetch(`${base}/api/provider-accounts/relays/cli-writeback/backups`, { headers: authA })).text();
    assert.ok(!backupsText.includes(tempRoot));
    assert.ok(!backupsText.includes(apiKey));

    // Rollback requires confirm + valid backupId
    assert.equal(
      (await fetch(`${base}/api/provider-accounts/relays/cli-writeback/rollback`, {
        method: "POST",
        headers: authA,
        body: JSON.stringify({ backupId: applied.backup.backupId, confirmed: false }),
      })).status,
      400,
    );
    assert.equal(
      (await fetch(`${base}/api/provider-accounts/relays/cli-writeback/rollback`, {
        method: "POST",
        headers: authA,
        body: JSON.stringify({ backupId: "../escape", confirmed: true }),
      })).status,
      400,
    );

    // Explicit rollback restores prior Codex files and removes newly created Claude settings.json & AGY active.json
    const rbRes = await fetch(`${base}/api/provider-accounts/relays/cli-writeback/rollback`, {
      method: "POST",
      headers: authA,
      body: JSON.stringify({ backupId: applied.backup.backupId, confirmed: true }),
    });
    assert.equal(rbRes.status, 200);
    assert.equal(fs.readFileSync(codexAuthPath, "utf8"), originalCodexAuth);
    assert.equal(fs.readFileSync(codexConfigPath, "utf8"), originalCodexConfig);
    assert.ok(!fs.existsSync(claudeSettingsPath), "rollback must unlink newly created file where existed===false");
    assert.ok(!fs.existsSync(path.join(sb.store, "provider-accounts", "agy-relay", "active.json")));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // Auto-rollback on mid-apply failure via afterWriteHook
  const failPrev = previewCliWriteback(station.id, ["codex", "claude-code"], {
    dataDir: sb.store,
    ownerUserId: userA.id,
    codexOptions: { codexHome: sb.codexHome },
    claudeOptions: { claudeHome: sb.claudeHome },
  });
  assert.throws(
    () =>
      applyCliWriteback(
        station.id,
        { targets: ["codex", "claude-code"], expectedDigests: failPrev.expectedDigests, confirmed: true },
        {
          dataDir: sb.store,
          ownerUserId: userA.id,
          codexOptions: { codexHome: sb.codexHome },
          claudeOptions: { claudeHome: sb.claudeHome },
          now: 2_000_000,
          afterWriteHook: (fileKey) => {
            if (fileKey === "claude-settings") throw new Error("simulated disk error");
          },
        },
      ),
    (err: unknown) => (err as { code?: string }).code === "cli_writeback_failed_rolled_back",
  );
  assert.equal(fs.readFileSync(codexAuthPath, "utf8"), originalCodexAuth);
  assert.ok(!fs.existsSync(claudeSettingsPath), "auto-rollback must remove newly created file");

  // Backup pruning caps at MAX_CLI_WRITEBACK_BACKUPS (5)
  for (let i = 0; i < 6; i += 1) {
    const p = previewCliWriteback(station.id, ["codex"], {
      dataDir: sb.store,
      ownerUserId: userA.id,
      codexOptions: { codexHome: sb.codexHome },
    });
    applyCliWriteback(
      station.id,
      { targets: ["codex"], expectedDigests: p.expectedDigests, confirmed: true },
      {
        dataDir: sb.store,
        ownerUserId: userA.id,
        codexOptions: { codexHome: sb.codexHome },
        now: 3_000_000 + i * 1_000,
      },
    );
  }
  const listed = listCliWritebackBackups({ dataDir: sb.store, ownerUserId: userA.id });
  assert.equal(listed.backups.length, MAX_CLI_WRITEBACK_BACKUPS);

  // Symlink fence test (gracefully skipped on Windows if unprivileged)
  const symDir = makeSandbox("symlink");
  const outsideFile = path.join(symDir.root, "outside.json");
  fs.writeFileSync(outsideFile, '{"OPENAI_API_KEY":"sk-outside-12345678"}');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideFile, path.join(symDir.codexHome, "auth.json"));
    symlinkCreated = true;
  } catch {
    /* unprivileged Windows env without symlink permission */
  }
  if (symlinkCreated) {
    const symStation = createRelayStation(
      { name: "Sym", baseUrl: "https://sym.example.com", apiKey: "sk-sym-12345678" },
      { dataDir: symDir.store, ownerUserId: userA.id },
    ).station;
    assert.throws(
      () =>
        previewCliWriteback(symStation.id, ["codex"], {
          dataDir: symDir.store,
          ownerUserId: userA.id,
          codexOptions: { codexHome: symDir.codexHome },
        }),
      (err: unknown) => (err as { code?: string }).code === "unsafe_target_path",
    );

    // Symlinked backup file must also be rejected on rollback
    const backupId = listed.backups[0]!.backupId;
    const ownerHash = (await import("node:crypto")).createHash("sha256").update(userA.id).digest("hex").slice(0, 32);
    const bakPath = path.join(sb.store, "provider-accounts", "cli-writeback-backups", ownerHash, backupId, "codex-auth.bak");
    if (fs.existsSync(bakPath)) {
      fs.unlinkSync(bakPath);
      fs.symlinkSync(outsideFile, bakPath);
      assert.throws(
        () =>
          rollbackCliWriteback(
            { backupId, confirmed: true },
            { dataDir: sb.store, ownerUserId: userA.id, codexOptions: { codexHome: sb.codexHome } },
          ),
        (err: unknown) => (err as { code?: string }).code === "unsafe_target_path",
      );
    }
  }
});

test.after(() => {
  try { rawSqlite.close(); } catch { /* ignore */ }
  try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
});
