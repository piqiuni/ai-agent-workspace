import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-578-accounts-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "sovrel-578-master-secret-value-0123456789abcdef";

const {
  AGY_RELAY_ACCOUNT_ID,
  AGY_RELAY_OWNER_SCOPE,
  encryptRelaySecret,
  readAgyRelayActiveWithMigration,
  readRelaySecretFileWithMigration,
  withDecryptedRelaySecret,
  writeRelaySecretFileV2,
} = await import("../src/accounts/relayCrypto.js");
const { encryptModelCredential } = await import("../src/modelGateway/credentialCrypto.js");
const {
  fetchRelayModelsSafe,
  validateAndClassifyRelayUrl,
} = await import("../src/accounts/relayUrlGuard.js");
const {
  discoverLocalCliCandidates,
  importLocalCliCandidate,
  parseCodexTomlLite,
  resyncRelayStationFromCli,
} = await import("../src/accounts/localCliDiscovery.js");
const {
  createRelayStation,
  resolveActiveAgyRelayEnv,
  resolveRelayStationCredential,
} = await import("../src/accounts/relayStations.js");
const { createProviderAccountsRouter } = await import("../src/routes/providerAccounts.js");
const db = await import("../src/db.js");
const { db: rawSqlite } = await import("../src/db/core.js");
const auth = await import("../src/auth.js");

const userA = db.createUser({
  id: "u-578-alpha",
  username: "u-578-alpha",
  passwordHash: auth.hashPassword("alpha-pass-1234"),
  role: "admin",
});
const userB = db.createUser({
  id: "u-578-beta",
  username: "u-578-beta",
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

function flipFirstBitBase64Url(segment: string): string {
  const buf = Buffer.from(segment, "base64url");
  buf[0] = buf[0]! ^ 0x01;
  return buf.toString("base64url");
}

test("#578 relayCrypto enforces distinct HKDF domain, AEAD tamper rejection, and AAD binding", () => {
  const master = Buffer.from("0123456789abcdef0123456789abcdef0123456789abcdef", "utf8");
  const wrongMaster = Buffer.from("fedcba9876543210fedcba9876543210fedcba9876543210", "utf8");
  const binding = {
    ownerScope: "u-578-alpha",
    accountId: "relay-abc12345",
    keyRole: "api_key" as const,
    credentialRevision: 1,
  };
  const secret = "sk-provider-secret-roundtrip-1234";
  const secretBuf = Buffer.from(secret, "utf8");
  const env = encryptRelaySecret(secretBuf, binding, master);
  assert.match(env, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

  const roundTrip = withDecryptedRelaySecret(env, binding, master, (buf) => {
    const text = buf.toString("utf8");
    return { text, ref: buf };
  });
  assert.equal(roundTrip.text, secret);
  assert.ok(roundTrip.ref.every((b) => b === 0), "plaintext buffer must be zeroed in finally");

  // Cross-domain rejection vs modelGateway HKDF domain
  const gatewayEnv = encryptModelCredential(
    Buffer.from(secret, "utf8"),
    { userId: binding.ownerScope, endpointId: binding.accountId, credentialRevision: 1 },
    master,
  );
  assert.throws(
    () => withDecryptedRelaySecret(gatewayEnv, binding, master, (b) => b.toString("utf8")),
    /credential_corrupt|corrupt/i,
  );

  // 1-bit tamper on nonce, tag, ciphertext
  const [ver, nonce, tag, cipher] = env.split(".");
  for (const tampered of [
    `${ver}.${flipFirstBitBase64Url(nonce!)}.${tag}.${cipher}`,
    `${ver}.${nonce}.${flipFirstBitBase64Url(tag!)}.${cipher}`,
    `${ver}.${nonce}.${tag}.${flipFirstBitBase64Url(cipher!)}`,
  ]) {
    assert.throws(
      () => withDecryptedRelaySecret(tampered, binding, master, (b) => b.toString("utf8")),
      /credential_corrupt|corrupt/i,
    );
  }

  // Wrong master key
  assert.throws(
    () => withDecryptedRelaySecret(env, binding, wrongMaster, (b) => b.toString("utf8")),
    /credential_corrupt|corrupt/i,
  );

  // AAD mismatches across ownerScope, accountId, keyRole, credentialRevision
  for (const badBinding of [
    { ...binding, ownerScope: "u-578-beta" },
    { ...binding, accountId: "relay-other999" },
    { ...binding, keyRole: "management_token" as const },
    { ...binding, credentialRevision: 2 },
  ]) {
    assert.throws(
      () => withDecryptedRelaySecret(env, badBinding, master, (b) => b.toString("utf8")),
      /credential_corrupt|corrupt/i,
    );
  }
});

test("#578 legacy plaintext station and agy-relay files transparently migrate to v2 and fail closed when tampered", () => {
  const dir = fs.mkdtempSync(path.join(tempRoot, "migrate-"));
  const relaysDir = path.join(dir, "provider-accounts", "relays");
  const agyDir = path.join(dir, "provider-accounts", "agy-relay");
  fs.mkdirSync(relaysDir, { recursive: true });
  fs.mkdirSync(agyDir, { recursive: true });

  const stationId = "relay-legacy01";
  const secretKey = "sk-legacy-plaintext-key-5566";
  fs.writeFileSync(
    path.join(relaysDir, "stations.json"),
    JSON.stringify({
      version: 1,
      stations: [
        {
          id: stationId,
          name: "Legacy Relay",
          baseUrl: "https://legacy.example.com",
          maskedApiKey: "sk-...5566",
          defaultModel: "gpt-5",
          wireApi: "responses",
          claudeAuthField: "ANTHROPIC_AUTH_TOKEN",
          targets: ["codex"],
          appliedTargets: [],
          discoveredModels: [],
          lastTestedAt: null,
          lastTestOk: null,
          lastTestError: null,
          syncedModelGateway: false,
          syncedRelayQuota: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    }),
  );
  const secretPath = path.join(relaysDir, `${stationId}.json`);
  fs.writeFileSync(secretPath, JSON.stringify({ apiKey: secretKey }));

  const resolved = resolveRelayStationCredential(stationId, { dataDir: dir });
  assert.equal(resolved.apiKey, secretKey);
  assert.equal(resolved.station.encryptedAtRest, true);

  const migratedRaw = fs.readFileSync(secretPath, "utf8");
  assert.ok(!migratedRaw.includes(secretKey), "migrated secret file must contain zero plaintext");
  const migratedJson = JSON.parse(migratedRaw) as { version: number; apiKeyEnc: string; apiKey?: string };
  assert.equal(migratedJson.version, 2);
  assert.equal(migratedJson.apiKey, undefined);
  assert.match(migratedJson.apiKeyEnc, /^v1\./);

  // Tampered v2 file with injected legacy plaintext MUST fail closed, never fall back!
  fs.writeFileSync(
    secretPath,
    JSON.stringify({
      version: 2,
      ownerScope: "local-owner",
      keyRole: "api_key",
      revision: 1,
      apiKeyEnc: "v1.bad.bad.bad",
      apiKey: secretKey,
    }),
  );
  assert.throws(
    () => readRelaySecretFileWithMigration(secretPath, { ownerScope: "local-owner", accountId: stationId, keyRole: "api_key", credentialRevision: 1 }),
    /credential_corrupt|corrupt/i,
  );

  // Legacy AGY active.json migration
  const agyPath = path.join(agyDir, "active.json");
  const agyKey = "sk-agy-legacy-7788";
  fs.writeFileSync(
    agyPath,
    JSON.stringify({
      enabled: true,
      stationId,
      label: "Legacy AGY",
      baseUrl: "https://legacy.example.com",
      apiKey: agyKey,
      defaultModel: "gemini-2.5-pro",
      updatedAt: 2000,
    }),
  );
  const envOut = resolveActiveAgyRelayEnv({ dataDir: dir });
  assert.deepEqual(envOut, {
    GEMINI_API_KEY: agyKey,
    GOOGLE_GEMINI_BASE_URL: "https://legacy.example.com",
    GEMINI_MODEL: "gemini-2.5-pro",
  });
  const agyDisk = fs.readFileSync(agyPath, "utf8");
  assert.ok(!agyDisk.includes(agyKey));
  const agyJson = JSON.parse(agyDisk) as { version: number; ownerScope: string; apiKeyEnc: string };
  assert.equal(agyJson.version, 2);
  assert.equal(agyJson.ownerScope, AGY_RELAY_OWNER_SCOPE);
  assert.ok(readAgyRelayActiveWithMigration(agyPath)?.apiKey === agyKey);
  assert.equal(AGY_RELAY_ACCOUNT_ID, "agy-relay-active");

  // Fresh writeRelaySecretFileV2 keeps zero plaintext on disk
  const freshPath = path.join(relaysDir, "fresh.json");
  writeRelaySecretFileV2(freshPath, "sk-fresh-9900", {
    ownerScope: "u-578-alpha",
    accountId: "fresh",
    keyRole: "api_key",
    credentialRevision: 1,
  });
  assert.ok(!fs.readFileSync(freshPath, "utf8").includes("sk-fresh-9900"));
});

test("#578 relayUrlGuard blocks SSRF/metadata/non-HTTPS, enforces DNS rebinding check, redirect:error, and 256 KiB cap", async () => {
  for (const bad of [
    "http://169.254.169.254/latest/meta-data",
    "http://metadata.google.internal",
    "http://0.0.0.0:8080",
    "https://224.0.0.1",
    "https://user:pass@relay.example.com",
    "https://relay.example.com?token=abc",
    "https://relay.example.com#frag",
    "http://relay.example.com",
  ]) {
    assert.throws(() => validateAndClassifyRelayUrl(bad), `must reject ${bad}`);
  }
  assert.equal(validateAndClassifyRelayUrl("http://127.0.0.1:11434").networkClass, "loopback");
  assert.equal(validateAndClassifyRelayUrl("http://192.168.1.5:3000").networkClass, "owner-private");
  assert.equal(validateAndClassifyRelayUrl("https://relay.example.com").networkClass, "public-https");

  // DNS rebinding to metadata / loopback on public-https host must abort before fetch
  let fetchCalled = false;
  await assert.rejects(
    () =>
      fetchRelayModelsSafe({
        modelsUrl: "https://rebind.example.com/v1/models",
        apiKey: "sk-test-key-1234",
        networkClass: "public-https",
        lookupFn: async () => ["169.254.169.254"],
        fetchFn: async () => {
          fetchCalled = true;
          return new Response("{}", { status: 200 });
        },
      }),
    /network class|unsafe_base_url/i,
  );
  assert.equal(fetchCalled, false);

  // Oversized response (>256 KiB) fails cleanly and sends redirect: "error"
  let seenRedirect = "";
  const bigRes = await fetchRelayModelsSafe({
    modelsUrl: "https://big.example.com/v1/models",
    apiKey: "sk-big-secret-1234",
    networkClass: "public-https",
    lookupFn: async () => ["93.184.216.34"],
    fetchFn: async (_url, init) => {
      seenRedirect = init?.redirect ?? "";
      return new Response("x".repeat(300 * 1024), { status: 200 });
    },
  });
  assert.equal(seenRedirect, "error");
  assert.equal(bigRes.ok, false);
  assert.match(bigRes.error ?? "", /262144/);
});

test("#578 localCliDiscovery parses TOML/JSON/env allowlist, excludes OAuth, fences symlinks, and handles Copy-on-Import + Re-sync", () => {
  const dir = fs.mkdtempSync(path.join(tempRoot, "discovery-"));
  const codexHome = path.join(dir, ".codex");
  const claudeHome = path.join(dir, ".claude");
  const storeDir = path.join(dir, "store");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(claudeHome, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });

  const codexKey = "sk-codex-toml-key-1111";
  const codexKeyRotated = "sk-codex-toml-key-2222";
  const claudeKey = "sk-claude-settings-3333";
  const unrelatedSecret = "top-secret-unrelated-env-9999";

  const toml = [
    'model_provider = "custom_relay"',
    'model = "gpt-5-codex"',
    "",
    "[model_providers.custom_relay]",
    'name = "My Codex Relay"',
    'base_url = "https://codex-relay.example.com/v1"',
    'env_key = "OPENAI_API_KEY"',
    'wire_api = "chat"',
  ].join("\n");
  fs.writeFileSync(path.join(codexHome, "config.toml"), "\uFEFF" + toml);
  const parsedToml = parseCodexTomlLite(toml);
  assert.equal(parsedToml.modelProvider, "custom_relay");
  assert.equal(parsedToml.providers[0]?.wireApi, "chat");

  // ChatGPT OAuth auth.json + custom relay in config.toml
  fs.writeFileSync(
    path.join(codexHome, "auth.json"),
    JSON.stringify({ tokens: { access_token: "ya.oauth-never-import" } }),
  );
  // Claude settings.json + .credentials.json
  fs.writeFileSync(
    path.join(claudeHome, "settings.json"),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: "https://claude-relay.example.com",
        ANTHROPIC_AUTH_TOKEN: claudeKey,
        ANTHROPIC_MODEL: "claude-sonnet-4-5",
      },
    }),
  );
  fs.writeFileSync(
    path.join(claudeHome, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-never-import" } }),
  );

  // Symlink fence on settings.local.json (skip gracefully on Windows if unprivileged)
  const targetOutside = path.join(dir, "outside.json");
  fs.writeFileSync(
    targetOutside,
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://symlink.example.com", ANTHROPIC_API_KEY: "sk-symlink-bad-8888" } }),
  );
  let symlinkCreated = false;
  try {
    fs.symlinkSync(targetOutside, path.join(claudeHome, "settings.local.json"));
    symlinkCreated = true;
  } catch {
    /* unprivileged Windows env without symlink permission */
  }

  const fakeEnv = {
    OPENAI_API_KEY: codexKey,
    GEMINI_API_KEY: "AIzaGeminiTestKey4444",
    GOOGLE_GEMINI_BASE_URL: "https://gemini-relay.example.com",
    UNRELATED_SECRET_TOKEN: unrelatedSecret,
  };

  const discovered = discoverLocalCliCandidates({
    codexHome,
    claudeHome,
    dataDir: storeDir,
    ownerUserId: userA.id,
    env: fakeEnv,
  });
  const dump = JSON.stringify(discovered);
  assert.ok(!dump.includes(codexKey));
  assert.ok(!dump.includes(claudeKey));
  assert.ok(!dump.includes(unrelatedSecret));
  assert.ok(!dump.includes(tempRoot), "raw OS paths must never appear in discovery DTO");
  if (symlinkCreated) {
    assert.ok(!dump.includes("symlink.example.com"), "symlinked config must be ignored");
  }

  const codexCand = discovered.candidates.find((c) => c.sourceType === "codex-config");
  const claudeCand = discovered.candidates.find((c) => c.sourceType === "claude-settings");
  const claudeOauth = discovered.candidates.find((c) => c.sourceType === "claude-oauth");
  assert.ok(codexCand?.importable);
  assert.equal(codexCand.configOriginLabel, "~/.codex/config.toml");
  assert.ok(claudeCand?.importable);
  assert.equal(claudeOauth?.importable, false);
  assert.equal(claudeOauth?.nonImportableReason, "oauth_cli_only");

  // OAuth rejection
  assert.throws(
    () =>
      importLocalCliCandidate(claudeOauth!.candidateId, {
        codexHome,
        claudeHome,
        dataDir: storeDir,
        ownerUserId: userA.id,
        env: fakeEnv,
      }),
    (error: unknown) => (error as { code?: string; status?: number }).code === "oauth_cli_only",
  );

  // Copy-on-Import encrypts & isolates from CLI edits
  const imported = importLocalCliCandidate(codexCand!.candidateId, {
    codexHome,
    claudeHome,
    dataDir: storeDir,
    ownerUserId: userA.id,
    env: fakeEnv,
    now: 1000,
  });
  assert.equal(imported.station.encryptedAtRest, true);
  assert.equal(imported.station.credentialRevision, 1);
  assert.equal(imported.station.importSource?.originLabel, "~/.codex/config.toml");

  const mutatedEnv = { ...fakeEnv, OPENAI_API_KEY: codexKeyRotated };
  assert.equal(
    resolveRelayStationCredential(imported.station.id, { dataDir: storeDir, ownerUserId: userA.id }).apiKey,
    codexKey,
    "imported station must stay isolated from CLI key rotation",
  );

  const afterDrift = discoverLocalCliCandidates({
    codexHome,
    claudeHome,
    dataDir: storeDir,
    ownerUserId: userA.id,
    env: mutatedEnv,
  });
  const driftedCand = afterDrift.candidates.find((c) => c.candidateId === codexCand!.candidateId);
  assert.equal(driftedCand?.alreadyImportedStationId, imported.station.id);
  assert.equal(driftedCand?.keyDriftedFromImported, true);

  // Re-sync bumps credentialRevision and updates encrypted secret + lastSyncedAt
  const resynced = resyncRelayStationFromCli(imported.station.id, {
    codexHome,
    claudeHome,
    dataDir: storeDir,
    ownerUserId: userA.id,
    env: mutatedEnv,
    now: 5000,
  });
  assert.equal(resynced.station.credentialRevision, 2);
  assert.equal(resynced.station.importSource?.lastSyncedAt, 5000);
  assert.equal(
    resolveRelayStationCredential(imported.station.id, { dataDir: storeDir, ownerUserId: userA.id }).apiKey,
    codexKeyRotated,
  );
});

test("#578 HTTP routes enforce loopback-only discovery/private targets, cross-user 404, and scope enforcement", async () => {
  const dir = fs.mkdtempSync(path.join(tempRoot, "http-"));
  const codexHome = path.join(dir, ".codex");
  const claudeHome = path.join(dir, ".claude");
  const storeDir = path.join(dir, "store");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(claudeHome, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });

  const localKey = "sk-http-discovery-key-7777";
  fs.writeFileSync(
    path.join(claudeHome, "settings.json"),
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://http-relay.example.com", ANTHROPIC_API_KEY: localKey } }),
  );

  // Station scoped only to ["cli", "chat"] owned by userA
  const restricted = createRelayStation(
    {
      name: "Scoped Relay",
      baseUrl: "https://scoped.example.com",
      apiKey: "sk-scoped-key-1234",
      scopes: ["cli", "chat"],
      kind: "relay",
      adapter: "newapi",
    },
    { dataDir: storeDir, ownerUserId: userA.id },
  );
  assert.throws(
    () =>
      resolveRelayStationCredential(restricted.station.id, {
        dataDir: storeDir,
        userId: userA.id,
        requiredScope: "image",
      }),
    (error: unknown) =>
      (error as { code?: string; status?: number }).code === "scope_not_permitted" &&
      (error as { status?: number }).status === 403,
  );
  assert.throws(
    () =>
      resolveRelayStationCredential(restricted.station.id, {
        dataDir: storeDir,
        userId: userB.id,
      }),
    (error: unknown) =>
      (error as { code?: string; status?: number }).code === "station_not_found" &&
      (error as { status?: number }).status === 404,
  );

  const app = express();
  app.use(express.json());
  attachCookies(app);
  app.use(
    "/api/provider-accounts",
    createProviderAccountsRouter({
      codexOptions: { codexHome, dataDir: storeDir },
      claudeOptions: { claudeHome, dataDir: storeDir },
      relayOptions: { dataDir: storeDir },
      discoveryOptions: { codexHome, claudeHome, dataDir: storeDir, env: {} },
    }),
  );

  const { server, url: base } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const authA = { Cookie: `ch_session=${sessionA}`, "Content-Type": "application/json" };
    const authB = { Cookie: `ch_session=${sessionB}`, "Content-Type": "application/json" };

    // Proxy-forwarded discovery -> 403 loopback_required
    const proxiedDiscover = await fetch(`${base}/api/provider-accounts/relays/discover-local`, {
      headers: { ...authA, "X-Forwarded-For": "203.0.113.10" },
    });
    assert.equal(proxiedDiscover.status, 403);
    assert.equal(((await proxiedDiscover.json()) as { code: string }).code, "loopback_required");

    // Proxy-forwarded loopback station create -> 403 loopback_required
    const proxiedPrivateCreate = await fetch(`${base}/api/provider-accounts/relays`, {
      method: "POST",
      headers: { ...authA, "X-Forwarded-For": "203.0.113.10" },
      body: JSON.stringify({ baseUrl: "http://127.0.0.1:11434", apiKey: "sk-local-ollama-1234" }),
    });
    assert.equal(proxiedPrivateCreate.status, 403);

    // Direct loopback discovery -> 200 with zero plaintext or OS path
    const discRes = await fetch(`${base}/api/provider-accounts/relays/discover-local`, {
      headers: authA,
    });
    assert.equal(discRes.status, 200);
    const discText = await discRes.text();
    assert.ok(!discText.includes(localKey));
    assert.ok(!discText.includes(tempRoot));
    const discJson = JSON.parse(discText) as { candidates: Array<{ candidateId: string; sourceType: string }> };
    const target = discJson.candidates.find((c) => c.sourceType === "claude-settings")!;
    assert.ok(target);

    // Direct loopback import -> 201
    const impRes = await fetch(`${base}/api/provider-accounts/relays/import-local`, {
      method: "POST",
      headers: authA,
      body: JSON.stringify({ candidateId: target.candidateId }),
    });
    assert.equal(impRes.status, 201);
    const impText = await impRes.text();
    assert.ok(!impText.includes(localKey));
    const impId = (JSON.parse(impText) as { station: { id: string } }).station.id;

    // Cross-user isolation: userB sees empty list and gets 404 on userA's station
    const listB = (await (await fetch(`${base}/api/provider-accounts/relays`, { headers: authB })).json()) as {
      stations: unknown[];
    };
    assert.equal(listB.stations.length, 0);
    for (const [method, urlPath] of [
      ["PUT", `/api/provider-accounts/relays/${impId}`],
      ["DELETE", `/api/provider-accounts/relays/${impId}`],
      ["POST", `/api/provider-accounts/relays/${impId}/resync-local`],
    ] as const) {
      const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: authB,
        body: method === "DELETE" ? undefined : JSON.stringify({ name: "hijack" }),
      });
      assert.equal(res.status, 404, `userB ${method} ${urlPath} must return 404`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test.after(() => {
  void crypto;
  try { rawSqlite.close(); } catch { /* ignore */ }
  try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
});
