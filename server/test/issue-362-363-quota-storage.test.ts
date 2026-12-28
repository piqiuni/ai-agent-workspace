import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-362-363-"));
const dataDir = path.join(tmpRoot, "data");
const homeDir = path.join(tmpRoot, "home");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(homeDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-362-363-test-secret-0123456789abcdef";

const dbMod = await import("../src/db.js");
const {
  parseStorageRetentionPolicy,
  previewStoragePolicy,
  executeStoragePolicy,
} = await import("../src/storagePolicy.js");
const {
  listRelayQuotas,
  refreshRelayQuota,
  resetRelayQuotaStateForTests,
  updateRelayQuotaMonitor,
  deleteRelayQuotaMonitor,
} = await import("../src/usage/relayQuota.js");
const { defaultUsageUserSettings, validateUsageUserSettings } = await import(
  "../src/usage/pricing.js"
);
const { resolveLocalStoragePaths } = await import("../src/deviceStoragePaths.js");

const userId = "u-362-363";
dbMod.createUser({
  id: userId,
  username: "quota-storage",
  passwordHash: "not-used-in-this-fixture",
  role: "admin",
});

const host = {
  id: "h-362-363",
  userId,
  config: { name: "fixture", kind: "local" as const },
  createdAt: 1,
  updatedAt: 1,
};

test.after(() => {
  resetRelayQuotaStateForTests();
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* Windows may keep a transient lock */
  }
});

test("relay monitor stores an owner-only key, masks it, validates URLs, and parses Sub2API balances", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/bad") {
      res.statusCode = 200;
      res.end("not json");
      return;
    }
    if (req.url === "/shape") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ foo: 1 }));
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        data: {
          account: "primary",
          remaining: 42.5,
          used: 7.5,
          limit: 50,
          currency: "USD",
          reset_at: 1_800_000_000,
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const monitor = updateRelayQuotaMonitor(
      userId,
      {
        name: "Primary relay",
        adapter: "sub2api",
        baseUrl: `http://127.0.0.1:${port}/balance`,
        refreshIntervalSec: 60,
        enabled: true,
        apiKey: "sk-fixture-secret-1234",
      },
    );
    assert.match(monitor.id, /^relay-/);
    assert.equal(monitor.secretConfigured, true);
    assert.equal(monitor.maskedSecret, "••••1234");

    const listed = listRelayQuotas(userId);
    const serialized = JSON.stringify(listed);
    assert.equal(serialized.includes("sk-fixture-secret-1234"), false);
    assert.equal(listed.monitors[0]?.maskedSecret, "••••1234");

    const secretPath = path.join(
      dataDir,
      "relay-quota-secrets",
      (
        await import("node:crypto")
      )
        .createHash("sha256")
        .update(userId)
        .digest("hex")
        .slice(0, 32),
      `${monitor.id}.json`,
    );
    assert.equal(fs.existsSync(secretPath), true);
    const rawSecretFile = fs.readFileSync(secretPath, "utf8");
    assert.equal(rawSecretFile.includes("sk-fixture-secret-1234"), false);
    const parsedSecret = JSON.parse(rawSecretFile) as { version?: number; apiKeyEnc?: string };
    assert.equal(parsedSecret.version, 2);
    assert.match(String(parsedSecret.apiKeyEnc ?? ""), /^v1\./);

    const refreshed = await refreshRelayQuota(userId, monitor.id);
    assert.equal(refreshed.status, "ok");
    assert.equal(refreshed.account, "primary");
    assert.equal(refreshed.remaining, 42.5);
    assert.equal(refreshed.used, 7.5);
    assert.equal(refreshed.limit, 50);
    assert.equal(refreshed.currency, "USD");
    assert.equal(refreshed.resetAt, 1_800_000_000_000);

    const stale = listRelayQuotas(userId, Date.now() + 10 * 60_000);
    assert.equal(stale.snapshots[0]?.stale, true);

    const noKey = updateRelayQuotaMonitor(
      userId,
      {
        name: "No key relay",
        adapter: "sub2api",
        baseUrl: `http://127.0.0.1:${port}/balance`,
        refreshIntervalSec: 60,
        enabled: true,
      },
    );
    const noKeySnapshot = await refreshRelayQuota(userId, noKey.id);
    assert.equal(noKeySnapshot.status, "no_key");

    const bad = updateRelayQuotaMonitor(
      userId,
      {
        name: "Bad shape",
        adapter: "sub2api",
        baseUrl: `http://127.0.0.1:${port}/shape`,
        refreshIntervalSec: 60,
        enabled: true,
        apiKey: "sk-bad-shape-9999",
      },
    );
    const badSnapshot = await refreshRelayQuota(userId, bad.id);
    assert.equal(badSnapshot.status, "invalid_json");

    const invalid = updateRelayQuotaMonitor(
      userId,
      {
        name: "Invalid JSON",
        adapter: "sub2api",
        baseUrl: `http://127.0.0.1:${port}/bad`,
        refreshIntervalSec: 60,
        enabled: true,
        apiKey: "sk-invalid-json-9999",
      },
    );
    const invalidSnapshot = await refreshRelayQuota(userId, invalid.id);
    assert.equal(invalidSnapshot.status, "invalid_json");

    assert.throws(
      () =>
        updateRelayQuotaMonitor(userId, {
          name: "Insecure",
          adapter: "sub2api",
          baseUrl: "http://example.com/balance",
          refreshIntervalSec: 60,
          enabled: true,
        }),
      /https:\/\/ or loopback/i,
    );

    deleteRelayQuotaMonitor(userId, monitor.id);
    assert.equal(listRelayQuotas(userId).monitors.some((entry) => entry.id === monitor.id), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("speed panel user settings validate Host/metrics/position/cadence and preserve defaults", () => {
  const defaults = defaultUsageUserSettings();
  assert.equal(defaults.speedPanel.position, "both");
  assert.equal(defaults.speedPanel.metrics.quotaBurn, false);

  const accepted = validateUsageUserSettings({
    ...defaults,
    speedPanel: {
      enabled: true,
      position: "usage",
      hostIds: ["h-1", "h-1", "h-2"],
      metrics: {
        concurrency: true,
        tps: false,
        peakTps: true,
        tokenRate: false,
        quotaBurn: true,
      },
      refreshSec: 10,
    },
  });
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.settings.speedPanel.hostIds, ["h-1", "h-2"]);
  assert.equal(accepted.settings.speedPanel.metrics.quotaBurn, true);
  assert.equal(accepted.settings.speedPanel.refreshSec, 10);

  assert.equal(
    validateUsageUserSettings({
      ...defaults,
      speedPanel: { ...defaults.speedPanel, refreshSec: 4 },
    }).ok,
    false,
  );
  assert.equal(
    validateUsageUserSettings({
      ...defaults,
      speedPanel: { ...defaults.speedPanel, position: "sideways" },
    }).ok,
    false,
  );
});

test("storage path resolution uses the actual remote-style HOME layout and reports not_found honestly", () => {
  const home = path.join(tmpRoot, "layout-home");
  fs.mkdirSync(path.join(home, ".codex", "sessions"), { recursive: true });
  fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli", "brain"), { recursive: true });
  fs.mkdirSync(path.join(home, ".claude", "projects"), { recursive: true });
  const resolved = resolveLocalStoragePaths({ homeDir: home, dataDir });
  assert.equal(resolved.status.codex, "observed");
  assert.equal(resolved.status.agy, "observed");
  assert.match(resolved.roots.agy[0]!, /antigravity-cli/);
  assert.equal(resolved.status.paseo, "not_found");
});

test("Codex history policy previews retention, holds active/recent sessions, and archives only the confirmed plan", async () => {
  const home = path.join(tmpRoot, "policy-home");
  const sessions = path.join(home, ".codex", "sessions", "2026", "01");
  fs.mkdirSync(sessions, { recursive: true });
  const oldOne = path.join(
    sessions,
    "rollout-2026-01-01T00-00-00-11111111-1111-1111-1111-111111111111.jsonl",
  );
  const oldTwo = path.join(
    sessions,
    "rollout-2026-01-02T00-00-00-22222222-2222-2222-2222-222222222222.jsonl",
  );
  const fresh = path.join(
    sessions,
    "rollout-2026-12-17T00-00-00-33333333-3333-3333-3333-333333333333.jsonl",
  );
  for (const [file, bytes] of [
    [oldOne, 1200],
    [oldTwo, 800],
    [fresh, 400],
  ] as const) {
    fs.writeFileSync(file, Buffer.alloc(bytes, 65));
  }
  const now = Date.now();
  fs.utimesSync(oldOne, new Date(now - 60 * 86_400_000), new Date(now - 60 * 86_400_000));
  fs.utimesSync(oldTwo, new Date(now - 40 * 86_400_000), new Date(now - 40 * 86_400_000));
  fs.utimesSync(fresh, new Date(now), new Date(now));

  const preview = previewStoragePolicy(
    host,
    { agent: "codex", retainDays: 30, maxHistory: 1, action: "archive" },
    {
      now,
      overrides: { homeDir: home, dataDir },
      activeSessionIds: ["11111111-1111-1111-1111-111111111111"],
    },
  );
  assert.equal(preview.supported, true);
  assert.equal(preview.totalFiles, 3);
  assert.equal(preview.keepFiles, 1);
  assert.equal(preview.archiveFiles, 1);
  assert.equal(preview.excludedActive, 1);
  assert.equal(preview.excludedRecent, 0);
  assert.match(preview.files[0]!.sessionId!, /22222222/);

  const executed = executeStoragePolicy(
    host,
    { agent: "codex", retainDays: 30, maxHistory: 1, action: "archive" },
    {
      confirmed: true,
      now,
      overrides: { homeDir: home, dataDir },
      activeSessionIds: ["11111111-1111-1111-1111-111111111111"],
    },
  );
  assert.equal(executed.archivedFiles, 1);
  assert.equal(executed.archivedBytes, 800);
  assert.equal(fs.existsSync(oldOne), true);
  assert.equal(fs.existsSync(oldTwo), false);
  assert.equal(fs.existsSync(fresh), true);

  const archived = path.join(
    dataDir,
    "storage-archive",
    host.id,
    "codex",
  );
  const archivedFiles = fs.readdirSync(archived, { recursive: true }) as string[];
  assert.ok(
    archivedFiles.some((entry) =>
      entry.includes("22222222-2222-2222-2222-222222222222"),
    ),
  );

  assert.throws(
    () =>
      executeStoragePolicy(
        host,
        { agent: "codex", retainDays: 30, maxHistory: 1, action: "archive" },
        { confirmed: false, now, overrides: { homeDir: home, dataDir } },
      ),
    /confirmation/i,
  );
  assert.equal(
    parseStorageRetentionPolicy({
      agent: "agy",
      retainDays: 30,
      maxHistory: 10,
      action: "archive",
    }).agent,
    "agy",
  );
});

test("Claude history policy supports a second layout and SSH policy stays explicitly unsupported", () => {
  const home = path.join(tmpRoot, "claude-policy-home");
  const projects = path.join(home, ".claude", "projects", "repo");
  fs.mkdirSync(projects, { recursive: true });
  const old = path.join(projects, "claude-session-1.jsonl");
  fs.writeFileSync(old, Buffer.alloc(256, 66));
  const now = Date.now();
  fs.utimesSync(old, new Date(now - 90 * 86_400_000), new Date(now - 90 * 86_400_000));
  const preview = previewStoragePolicy(
    host,
    { agent: "claude", retainDays: 30, maxHistory: 0, action: "archive" },
    { now, overrides: { homeDir: home, dataDir } },
  );
  assert.equal(preview.supported, true);
  assert.equal(preview.archiveFiles, 1);
  assert.equal(preview.files[0]?.relativePath, "repo/claude-session-1.jsonl");

  const sshHost = {
    ...host,
    config: { name: "zgca", kind: "ssh" as const },
  };
  const sshPreview = previewStoragePolicy(
    sshHost,
    { agent: "agy", retainDays: 30, maxHistory: 10, action: "archive" },
  );
  assert.equal(sshPreview.supported, false);
  assert.equal(sshPreview.reason, "platform_unsupported");
});
