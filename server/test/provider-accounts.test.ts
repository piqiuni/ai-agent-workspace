import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "provider-accounts-test-"));
process.env.CODEX_HUB_DATA = tmpRoot;

const { createSessionToken, hashPassword } = await import("../src/auth.js");
const { createUser, findUserByName } = await import("../src/db/users.js");
const {
  deleteAgyAccount,
  listAgyAccounts,
  refreshAgyAccountQuotas,
  setAgyAccountTierOverride,
  snapshotCurrentAgyAccount,
  switchAgyAccount,
} = await import("../src/accounts/agyAccounts.js");
const {
  normalizeAgySubscriptionTier,
  parseAgyTierFromLoadCodeAssist,
  probeAgyAccountTier,
} = await import("../src/accounts/agyTierProbe.js");
const {
  addCodexApiKeyAccount,
  deleteCodexAccount,
  listCodexAccounts,
  renameCodexAccount,
  snapshotCurrentCodexAccount,
  switchCodexAccount,
} = await import("../src/accounts/codexAccounts.js");
const {
  evaluateAutoSwitchOnce,
  resetAutoSwitchRuntimeStateForTest,
  updateAutoSwitchConfig,
} = await import("../src/accounts/autoSwitchDaemon.js");
const { createProviderAccountsRouter } = await import("../src/routes/providerAccounts.js");

test.after(() => {
  resetAutoSwitchRuntimeStateForTest();
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore Windows SQLite cleanup delay */
  }
});

function seedAgyFixture(baseDir: string, options: {
  activeId?: string;
  geminiPctA?: number;
  geminiPctB?: number;
  authEmail?: string | null;
} = {}) {
  const toolsDir = path.join(baseDir, ".antigravity_tools");
  const accountsDir = path.join(toolsDir, "accounts");
  const authDir = path.join(baseDir, ".gemini", "antigravity-cli", "auth");
  const googleAccountsPath = path.join(baseDir, ".gemini", "google_accounts.json");
  fs.mkdirSync(accountsDir, { recursive: true });
  fs.mkdirSync(authDir, { recursive: true });

  const accA = {
    id: "acc-a",
    email: "alpha@example.com",
    name: "Alpha Account",
    disabled: false,
    token: {
      access_token: "ya29.secret-access-token-alpha",
      refresh_token: "1//secret-refresh-token-alpha",
      expires_in: 3600,
      expiry_timestamp: 1_800_000_000,
      token_type: "Bearer",
      email: "alpha@example.com",
      project_id: "proj-alpha",
      id_token: "eyJhbGciOiJub25lIn0.eyJlbWFpbCI6ImFscGhhQGV4YW1wbGUuY29tIn0.sig",
    },
    quota: {
      subscription_tier: "PRO",
      last_updated: 1_795_000_000,
      is_forbidden: false,
      quota_groups: [
        {
          display_name: "Gemini Models",
          buckets: [
            {
              bucket_id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: (options.geminiPctA ?? 90) / 100,
              reset_time: "2026-12-10T00:00:00Z",
              observed_at: 1_795_000_000_000,
            },
          ],
        },
        {
          display_name: "Claude and GPT models",
          buckets: [
            {
              bucket_id: "3p-5h",
              window: "5h",
              remaining_fraction: 0.95,
              reset_time: "",
              observed_at: 1_795_000_000_000,
            },
          ],
        },
      ],
    },
  };

  const accB = {
    id: "acc-b",
    email: "beta@example.com",
    name: "Beta Account",
    disabled: false,
    token: {
      access_token: "ya29.secret-access-token-beta",
      refresh_token: "1//secret-refresh-token-beta",
      expires_in: 3600,
      expiry_timestamp: 1_800_000_000,
      token_type: "Bearer",
      email: "beta@example.com",
      project_id: "proj-beta",
      id_token: "eyJhbGciOiJub25lIn0.eyJlbWFpbCI6ImJldGFAZXhhbXBsZS5jb20ifQ.sig",
    },
    quota: {
      subscription_tier: "ULTRA",
      last_updated: 1_795_000_000,
      is_forbidden: false,
      quota_groups: [
        {
          display_name: "Gemini Models",
          buckets: [
            {
              bucket_id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: (options.geminiPctB ?? 85) / 100,
              reset_time: "2026-12-11T00:00:00Z",
              observed_at: 1_795_000_000_000,
            },
          ],
        },
      ],
    },
  };

  fs.writeFileSync(path.join(accountsDir, "acc-a.json"), JSON.stringify(accA, null, 2));
  fs.writeFileSync(path.join(accountsDir, "acc-b.json"), JSON.stringify(accB, null, 2));
  fs.writeFileSync(
    path.join(toolsDir, "accounts.json"),
    JSON.stringify(
      {
        version: "2.0",
        current_account_id: options.activeId ?? "acc-a",
        accounts: [
          { id: "acc-a", email: accA.email, name: accA.name, disabled: false },
          { id: "acc-b", email: accB.email, name: accB.name, disabled: false },
        ],
      },
      null,
      2,
    ),
  );

  if (options.authEmail !== null) {
    const email = options.authEmail ?? "alpha@example.com";
    const tok = { access_token: "ya29.tok", id_token_email: email, email };
    fs.writeFileSync(path.join(authDir, "antigravity-oauth-token"), JSON.stringify(tok));
    fs.writeFileSync(path.join(authDir, "jetski-standalone-oauth-token"), JSON.stringify(tok));
  }
  fs.writeFileSync(googleAccountsPath, JSON.stringify({ active: "alpha@example.com", old: [] }));
  return { toolsDir, authDir, googleAccountsPath };
}

test("#193 AGY switch writes both session token files with id_token_email, updates index, and clears drift", async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "agy-switch-"));
  const paths = seedAgyFixture(dir, { activeId: "acc-a", authEmail: "drift@example.com" });

  const before = listAgyAccounts(paths);
  assert.equal(before.available, true);
  assert.equal(before.activeDrift, true, "mismatched external token must trigger activeDrift");

  let restartedCalls = 0;
  const switched = await switchAgyAccount("acc-b", {
    ...paths,
    restartRunning: true,
    restartRunningClient: async () => {
      restartedCalls += 1;
      return { restarted: true, resumedCount: 2 };
    },
  });

  assert.equal(restartedCalls, 1);
  assert.equal(switched.restarted, true);
  assert.equal(switched.resumedCount, 2);
  assert.equal(switched.overview.currentAccountId, "acc-b");
  assert.equal(switched.overview.activeDrift, false);

  const mainPayload = JSON.parse(
    fs.readFileSync(path.join(paths.authDir, "antigravity-oauth-token"), "utf8"),
  ) as Record<string, unknown>;
  const jetskiPayload = JSON.parse(
    fs.readFileSync(path.join(paths.authDir, "jetski-standalone-oauth-token"), "utf8"),
  ) as Record<string, unknown>;
  const mainTok = mainPayload.token as Record<string, unknown>;
  const jetskiTok = jetskiPayload.token as Record<string, unknown>;
  assert.equal(mainPayload.auth_method, "consumer");
  assert.equal(jetskiPayload.id_token_email, "beta@example.com");
  assert.equal(mainPayload.id_token_email, "beta@example.com");
  assert.equal(mainTok.access_token, "ya29.secret-access-token-beta");
  assert.equal(jetskiTok.access_token, "ya29.secret-access-token-beta");

  const googleAccounts = JSON.parse(fs.readFileSync(paths.googleAccountsPath, "utf8")) as {
    active: string;
  };
  assert.equal(googleAccounts.active, "beta@example.com");

  // Delete inactive account succeeds; active delete refuses with 409
  assert.throws(() => deleteAgyAccount("acc-b", paths), /cannot_delete_active|active/i);
  const afterDelete = deleteAgyAccount("acc-a", paths);
  assert.equal(afterDelete.accounts.length, 1);

  // Snapshot active session works cleanly
  const snap = snapshotCurrentAgyAccount("Snap Beta", paths);
  assert.equal(snap.accounts[0]?.email, "beta@example.com");
});

test("#193 AGY refresh updates every saved account without switching the active login", async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "agy-refresh-"));
  const paths = seedAgyFixture(dir, {
    activeId: "acc-a",
    authEmail: "beta@example.com",
    geminiPctA: 60,
    geminiPctB: 82,
  });

  const failed = await refreshAgyAccountQuotas({
    ...paths,
    probeQuota: async () => {
      throw new Error("cli timeout");
    },
    probeTier: async () => null,
  });
  assert.equal(failed.refreshed, false);
  assert.match(failed.warning ?? "", /alpha@example\.com|beta@example\.com/);
  assert.equal(failed.accounts.find((a) => a.id === "acc-b")?.minRemainingPercent, 82);

  const calls: Array<{ accountId?: string; homeOverride?: string }> = [];
  const bucket = (percent: number) => [
    {
      limitId: "agy-gemini",
      groupName: "Gemini Models",
      limitName: "Gemini Models",
      primary: null,
      secondary: null,
      sampledAt: 1_800_000_000_000,
      buckets: [
        {
          bucketId: "gemini-5h",
          label: "5h",
          windowMinutes: 300,
          usedPercent: 100 - percent,
          remainingPercent: percent,
          resetsAt: 1_800_000_000_000,
          isResetting: false,
          projectedExhaustedAt: null,
        },
      ],
    },
  ];
  const refreshed = await refreshAgyAccountQuotas({
    ...paths,
    probeQuota: async (options) => {
      calls.push({ accountId: options.accountId, homeOverride: options.homeOverride });
      return bucket(options.accountId === "acc-b" ? 42 : 75);
    },
    probeTier: async () => null,
  });
  assert.equal(refreshed.refreshed, true);
  assert.equal(refreshed.accounts.find((a) => a.id === "acc-a")?.minRemainingPercent, 75);
  assert.equal(refreshed.accounts.find((a) => a.id === "acc-b")?.minRemainingPercent, 42);
  assert.deepEqual(calls.map((call) => call.accountId), ["acc-a", "acc-b"]);
  assert.ok(calls[0]?.homeOverride, "index account must not borrow another login");
  assert.equal(calls[1]?.homeOverride, undefined);
});

test("#193 AGY reads the wrapped token from the current CLI root path", () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "agy-current-token-"));
  seedAgyFixture(dir, { activeId: "acc-a", authEmail: null });
  const cliHome = path.join(dir, ".gemini", "antigravity-cli");
  const account = JSON.parse(
    fs.readFileSync(path.join(dir, ".antigravity_tools", "accounts", "acc-a.json"), "utf8"),
  ) as { token: Record<string, unknown> };
  fs.mkdirSync(cliHome, { recursive: true });
  fs.writeFileSync(
    path.join(cliHome, "antigravity-oauth-token"),
    JSON.stringify({
      token: account.token,
      auth_method: "consumer",
      id_token_email: "alpha@example.com",
    }),
  );

  const overview = listAgyAccounts({ homeDir: dir });
  assert.equal(overview.authEmail, "alpha@example.com");
  assert.equal(overview.activeDrift, false);
  assert.equal(overview.accounts.find((entry) => entry.id === "acc-a")?.tokenSynced, true);
});

test("#193 AGY reads and writes the legacy auth token location as a fallback", async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "agy-legacy-token-"));
  const paths = seedAgyFixture(dir, { activeId: "acc-a", authEmail: null });
  const legacyToken = {
    access_token: "ya29.legacy-alpha",
    refresh_token: "1//legacy-alpha",
    id_token_email: "alpha@example.com",
  };
  fs.writeFileSync(
    path.join(paths.authDir, "antigravity-oauth-token"),
    JSON.stringify(legacyToken),
  );

  const overview = listAgyAccounts({ homeDir: dir });
  assert.equal(overview.authEmail, "alpha@example.com");
  assert.equal(overview.accounts.find((entry) => entry.id === "acc-a")?.tokenSynced, true);

  await switchAgyAccount("acc-b", { homeDir: dir });
  const currentPayload = JSON.parse(
    fs.readFileSync(
      path.join(dir, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      "utf8",
    ),
  ) as Record<string, unknown>;
  const legacyPayload = JSON.parse(
    fs.readFileSync(
      path.join(dir, ".gemini", "antigravity-cli", "auth", "antigravity-oauth-token"),
      "utf8",
    ),
  ) as Record<string, unknown>;
  assert.equal(currentPayload.id_token_email, "beta@example.com");
  assert.ok(currentPayload.token && typeof currentPayload.token === "object");
  assert.equal(legacyPayload.id_token_email, "beta@example.com");
  assert.equal(legacyPayload.access_token, "ya29.secret-access-token-beta");
});

test("#193 Codex account vault snapshots OAuth & API keys, auto-backups before switch, renames, and deletes", () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "codex-vault-"));
  const codexHome = path.join(dir, ".codex");
  const vaultDir = path.join(dir, "vault");
  fs.mkdirSync(codexHome, { recursive: true });

  const payloadJson = Buffer.from(
    JSON.stringify({
      email: "user@team.example.com",
      "https://api.openai.com/auth": {
        chatgpt_plan_type: "plus",
        chatgpt_account_id: "acct_12345",
      },
    }),
  ).toString("base64url");
  const oauthAuth = {
    auth_mode: "chatgpt",
    tokens: {
      id_token: `hdr.${payloadJson}.sig`,
      access_token: "ya.secret-codex-oauth-access-token",
      account_id: "acct_12345",
    },
  };
  fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify(oauthAuth));

  const snap1 = snapshotCurrentCodexAccount("Team Plus", { codexHome, vaultDir, now: 1_000 });
  assert.equal(snap1.accounts.length, 1);
  assert.equal(snap1.accounts[0]?.email, "user@team.example.com");
  assert.equal(snap1.accounts[0]?.planType, "plus");
  assert.equal(snap1.accounts[0]?.isActive, true);

  const afterKey = addCodexApiKeyAccount(
    { label: "Backup Key", apiKey: "sk-live-secret-codex-9999" },
    { codexHome, vaultDir, now: 2_000 },
  );
  assert.equal(afterKey.accounts.length, 2);
  const keyAcc = afterKey.accounts.find((a) => a.authMode === "api-key")!;
  assert.equal(keyAcc.maskedSecret, "sk-...9999");

  const switched = switchCodexAccount(keyAcc.id, { codexHome, vaultDir, now: 3_000 });
  assert.equal(switched.backedUpPrevious, true);
  assert.equal(switched.activeAccountId, keyAcc.id);
  assert.ok(
    fs.existsSync(path.join(vaultDir, "backups", "pre-switch-backup-3000.json")),
    "pre-switch auto-backup file must exist",
  );
  const diskAuth = JSON.parse(fs.readFileSync(path.join(codexHome, "auth.json"), "utf8")) as {
    OPENAI_API_KEY: string;
  };
  assert.equal(diskAuth.OPENAI_API_KEY, "sk-live-secret-codex-9999");

  const renamed = renameCodexAccount(snap1.accounts[0]!.id, "Renamed OAuth", { codexHome, vaultDir });
  assert.equal(renamed.accounts.find((a) => a.id === snap1.accounts[0]!.id)?.label, "Renamed OAuth");

  const afterDelete = deleteCodexAccount(snap1.accounts[0]!.id, { codexHome, vaultDir });
  assert.equal(afterDelete.accounts.length, 1);
  assert.equal(listCodexAccounts({ codexHome, vaultDir }).activeAccountId, keyAcc.id);
});

test("#193 autoSwitchDaemon evaluates threshold, selects best healthy candidate, triggers webhook, and never leaks secrets over HTTP", async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "autoswitch-"));
  const codexHome = path.join(dir, ".codex");
  const vaultDir = path.join(dir, "codex-vault");
  const configPath = path.join(dir, "autoswitch.json");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "sk-live-secret-codex-9999" }),
  );
  snapshotCurrentCodexAccount("HTTP Key", { codexHome, vaultDir, now: 1_000 });

  const paths = seedAgyFixture(dir, { activeId: "acc-a", geminiPctA: 12, geminiPctB: 88 });
  resetAutoSwitchRuntimeStateForTest();
  updateAutoSwitchConfig(
    {
      enabled: true,
      thresholdPercent: 20,
      watchGroups: ["gemini"],
      webhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=secret-hook",
    },
    { ...paths, configPath, now: 5_000 },
  );

  const webhooksSent: Array<{ url: string; payload: Record<string, unknown> }> = [];
  const checkRes = await evaluateAutoSwitchOnce({
    ...paths,
    configPath,
    now: 6_000,
    sendWebhook: async (url, payload) => {
      webhooksSent.push({ url, payload });
    },
  });
  assert.equal(checkRes.switched, true);
  assert.equal(checkRes.switchedToEmail, "beta@example.com");
  assert.equal(webhooksSent.length, 1);
  assert.equal(webhooksSent[0]?.payload.to, "beta@example.com");

  // Spin up Express HTTP router and strictly verify zero secrets leak!
  const uniq = crypto.randomUUID().slice(0, 8);
  const uname = `acct-admin-${uniq}`;
  const user =
    findUserByName(uname) ??
    createUser({
      id: `acct-user-${uniq}`,
      username: uname,
      passwordHash: hashPassword("secret"),
      role: "admin",
    });
  const sessionToken = createSessionToken(user.id);
  const app = express();
  app.use((req, _res, next) => {
    const raw = req.headers.cookie ?? "";
    const parsedCookies: Record<string, string> = {};
    for (const part of raw.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) parsedCookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = parsedCookies;
    next();
  });
  app.use(express.json());
  app.use(
    "/api/provider-accounts",
    createProviderAccountsRouter({
      agyOptions: paths,
      codexOptions: { codexHome, vaultDir },
      autoSwitchOptions: { ...paths, configPath },
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const addr = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/provider-accounts`, {
      headers: { Cookie: `ch_session=${sessionToken}` },
    });
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    const parsed = JSON.parse(bodyText) as {
      agy: { currentAccountId: string };
      codex: { accounts: Array<{ maskedSecret: string | null }> };
      autoSwitch: { config: { webhookConfigured: boolean } };
    };
    assert.equal(parsed.agy.currentAccountId, "acc-b");
    assert.equal(parsed.codex.accounts[0]?.maskedSecret, "sk-...9999");
    assert.equal(parsed.autoSwitch.config.webhookConfigured, true);

    assert.doesNotMatch(bodyText, /secret-access-token|secret-refresh-token|sk-live-secret|secret-hook/);
    assert.doesNotMatch(bodyText, /"webhookUrl"\s*:/);
    assert.doesNotMatch(bodyText, /"access_token"\s*:/);
    assert.doesNotMatch(bodyText, /"refresh_token"\s*:/);
  } finally {
    server.close();
  }
});

test("#587 AGY tier normalization, live loadCodeAssist probe, fail-open, manual override non-clobber/reset, and PATCH API", async () => {
  assert.equal(normalizeAgySubscriptionTier("g1-ultra-tier"), "Ultra 20x");
  assert.equal(normalizeAgySubscriptionTier("ultra-20x"), "Ultra 20x");
  assert.equal(normalizeAgySubscriptionTier("ultra"), "Ultra 20x");
  assert.equal(normalizeAgySubscriptionTier("ULTRA"), "Ultra 20x");
  assert.equal(normalizeAgySubscriptionTier("g1-pro-tier"), "PRO");
  assert.equal(normalizeAgySubscriptionTier("g1-plus-tier"), "Plus");
  assert.equal(normalizeAgySubscriptionTier("free-tier"), "Free");

  // paidTier takes precedence over stale/desynced free currentTier
  assert.deepEqual(
    parseAgyTierFromLoadCodeAssist({
      currentTier: { id: "free-tier", name: "Free" },
      paidTier: { id: "g1-ultra-tier", name: "Google AI Ultra" },
    }),
    { subscriptionTier: "Ultra 20x", rawTier: "g1-ultra-tier" },
  );
  assert.deepEqual(
    parseAgyTierFromLoadCodeAssist({ currentTier: { id: "g1-plus-tier" } }),
    { subscriptionTier: "Plus", rawTier: "g1-plus-tier" },
  );

  // Live probe sends Bearer header and fails open without throwing on HTTP/network errors
  let seenAuth = "";
  let seenRedirect = "";
  const probed = await probeAgyAccountTier({
    token: { token: { access_token: "ya29.fake-test-token" } },
    endpoint: "https://example.invalid/v1internal:loadCodeAssist",
    fetchImpl: (async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      seenAuth = headers.Authorization ?? "";
      seenRedirect = init?.redirect ?? "";
      return new Response(
        JSON.stringify({ paidTier: { id: "g1-ultra-tier" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  });
  assert.equal(seenAuth, "Bearer ya29.fake-test-token");
  assert.equal(seenRedirect, "error");
  assert.deepEqual(probed, { subscriptionTier: "Ultra 20x", rawTier: "g1-ultra-tier" });

  assert.equal(
    await probeAgyAccountTier({
      token: { access_token: "ya29.fake-test-token" },
      fetchImpl: (async () => new Response("unauthorized", { status: 401 })) as typeof fetch,
    }),
    null,
  );
  assert.equal(
    await probeAgyAccountTier({
      token: { access_token: "ya29.fake-test-token" },
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as typeof fetch,
    }),
    null,
  );

  const dir = fs.mkdtempSync(path.join(tmpRoot, "agy-tier-"));
  const paths = seedAgyFixture(dir, { activeId: "acc-a", authEmail: "alpha@example.com" });
  const accAPath = path.join(paths.toolsDir, "accounts", "acc-a.json");
  const accARaw = JSON.parse(fs.readFileSync(accAPath, "utf8")) as {
    quota: Record<string, unknown>;
  };
  accARaw.quota.raw_tier = "g1-pro-tier";
  fs.writeFileSync(accAPath, JSON.stringify(accARaw, null, 2));

  const quotaBucket = (pct: number) => [
    {
      limitId: "agy-gemini",
      groupName: "Gemini Models",
      limitName: "Gemini Models",
      primary: null,
      secondary: null,
      sampledAt: 1_800_000_000_000,
      buckets: [
        {
          bucketId: "gemini-5h",
          label: "5h",
          windowMinutes: 300,
          usedPercent: 100 - pct,
          remainingPercent: pct,
          resetsAt: 1_800_000_000_000,
          isResetting: false,
          projectedExhaustedAt: null,
        },
      ],
    },
  ];

  // Auto-refresh updates stale PRO -> Ultra 20x for acc-a and fails open for acc-b
  const afterProbe = await refreshAgyAccountQuotas({
    ...paths,
    probeQuota: async () => quotaBucket(77),
    probeTier: async ({ token }) => {
      const access = ((token as Record<string, unknown>).access_token as string) ?? "";
      if (access.includes("alpha")) return { subscriptionTier: "Ultra 20x", rawTier: "g1-ultra-tier" };
      throw new Error("transient failure");
    },
  });
  const accAAfter = afterProbe.accounts.find((a) => a.id === "acc-a");
  const accBAfter = afterProbe.accounts.find((a) => a.id === "acc-b");
  assert.equal(accAAfter?.subscriptionTier, "Ultra 20x");
  assert.equal(accAAfter?.subscriptionTierManual, false);
  assert.equal(accBAfter?.subscriptionTier, "Ultra 20x"); // normalized from cached "ULTRA"

  // Even when quota CLI fails, a live tier probe still updates non-overridden accounts while surfacing warning
  const afterQuotaFail = await refreshAgyAccountQuotas({
    ...paths,
    probeQuota: async () => {
      throw new Error("agy offline");
    },
    probeTier: async ({ token }) => {
      const access = ((token as Record<string, unknown>).access_token as string) ?? "";
      if (access.includes("alpha")) return { subscriptionTier: "Plus", rawTier: "g1-plus-tier" };
      return null;
    },
  });
  assert.equal(afterQuotaFail.refreshed, false);
  assert.match(afterQuotaFail.warning ?? "", /agy offline/);
  assert.equal(afterQuotaFail.accounts.find((a) => a.id === "acc-a")?.subscriptionTier, "Plus");

  // Manual override persists (0600 on POSIX) and is NEVER clobbered by subsequent auto-refresh
  const overridden = setAgyAccountTierOverride("acc-a", "g1-ultra-tier", paths);
  assert.equal(overridden.accounts.find((a) => a.id === "acc-a")?.subscriptionTier, "Ultra 20x");
  assert.equal(overridden.accounts.find((a) => a.id === "acc-a")?.subscriptionTierManual, true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(accAPath).mode & 0o777, 0o600);
  }

  const afterRefreshWithManual = await refreshAgyAccountQuotas({
    ...paths,
    probeQuota: async () => quotaBucket(66),
    probeTier: async () => ({ subscriptionTier: "PRO", rawTier: "g1-pro-tier" }),
  });
  const stillManual = afterRefreshWithManual.accounts.find((a) => a.id === "acc-a");
  assert.equal(stillManual?.subscriptionTier, "Ultra 20x");
  assert.equal(stillManual?.subscriptionTierManual, true);
  assert.equal(stillManual?.subscriptionTierAuto, "PRO");

  // Clearing override restores the latest auto-detected tier
  const resetAuto = setAgyAccountTierOverride("acc-a", null, paths);
  assert.equal(resetAuto.accounts.find((a) => a.id === "acc-a")?.subscriptionTier, "PRO");
  assert.equal(resetAuto.accounts.find((a) => a.id === "acc-a")?.subscriptionTierManual, false);

  // Authenticated PATCH /api/provider-accounts/agy/:id contract tests
  const uniq = crypto.randomUUID().slice(0, 8);
  const uname = `tier-admin-${uniq}`;
  const user =
    findUserByName(uname) ??
    createUser({
      id: `tier-user-${uniq}`,
      username: uname,
      passwordHash: hashPassword("secret"),
      role: "admin",
    });
  const sessionToken = createSessionToken(user.id);
  const app = express();
  app.use((req, _res, next) => {
    const raw = req.headers.cookie ?? "";
    const parsedCookies: Record<string, string> = {};
    for (const part of raw.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) parsedCookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = parsedCookies;
    next();
  });
  app.use(express.json());
  app.use("/api/provider-accounts", createProviderAccountsRouter({ agyOptions: paths }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api/provider-accounts/agy`;
  try {
    const unauth = await fetch(`${baseUrl}/acc-a`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subscriptionTier: "Ultra 20x" }),
    });
    assert.equal(unauth.status, 401);

    const missingField = await fetch(`${baseUrl}/acc-a`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        Cookie: `ch_session=${sessionToken}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(missingField.status, 400);

    const invalidType = await fetch(`${baseUrl}/acc-a`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        Cookie: `ch_session=${sessionToken}`,
      },
      body: JSON.stringify({ subscriptionTier: 123 }),
    });
    assert.equal(invalidType.status, 400);

    const missingAcc = await fetch(`${baseUrl}/does-not-exist`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        Cookie: `ch_session=${sessionToken}`,
      },
      body: JSON.stringify({ subscriptionTier: "Ultra 20x" }),
    });
    assert.equal(missingAcc.status, 404);

    const patchRes = await fetch(`${baseUrl}/acc-a`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        Cookie: `ch_session=${sessionToken}`,
      },
      body: JSON.stringify({ subscriptionTier: "ultra-20x" }),
    });
    assert.equal(patchRes.status, 200);
    const patchText = await patchRes.text();
    assert.doesNotMatch(patchText, /secret-access-token|secret-refresh-token/);
    const patchJson = JSON.parse(patchText) as {
      snapshot: {
        agy: {
          accounts: Array<{ id: string; subscriptionTier: string | null; subscriptionTierManual: boolean }>;
        };
      };
    };
    const updatedAcc = patchJson.snapshot.agy.accounts.find((a) => a.id === "acc-a");
    assert.equal(updatedAcc?.subscriptionTier, "Ultra 20x");
    assert.equal(updatedAcc?.subscriptionTierManual, true);

    const resetRes = await fetch(`${baseUrl}/acc-a`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        Cookie: `ch_session=${sessionToken}`,
      },
      body: JSON.stringify({ subscriptionTier: null }),
    });
    assert.equal(resetRes.status, 200);
    const resetJson = (await resetRes.json()) as typeof patchJson;
    const restoredAcc = resetJson.snapshot.agy.accounts.find((a) => a.id === "acc-a");
    assert.equal(restoredAcc?.subscriptionTier, "PRO");
    assert.equal(restoredAcc?.subscriptionTierManual, false);
  } finally {
    server.close();
  }
});
