import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-vault-backup-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "secret.key"), "SUPER_SECRET_MASTER_KEY_DO_NOT_EXPORT", "utf8");

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "vault-backup-test-secret-value";

const db = await import("../src/db.js");
const { db: rawSqlite } = await import("../src/db/core.js");
const { ensureSecretBundleSchema } = await import("../src/db/secretBundles.js");
const auth = await import("../src/auth.js");
const { env } = await import("../src/env.js");
const { CSRF_COOKIE, CSRF_HEADER, createCsrfToken, csrfProtection } = await import("../src/csrf.js");
const { PLUGIN_SCHEMA_V2 } = await import("../src/plugins/manifestDiscovery.js");
const { installLocalPlugin } = await import("../src/plugins/store.js");
const { saveUsageSettingsAndRecalculate, getUsageSettings } = await import("../src/usage/store.js");
const { computePayloadSha256 } = await import("../src/vault/integrity.js");
const { VAULT_MAX_BYTES, VAULT_SCHEMA_VERSION } = await import("../src/vault/types.js");
const { createVaultRouter } = await import("../src/routes/vault.js");

ensureSecretBundleSchema();

const userA = db.createUser({
  id: "vault-user-a",
  username: "vault-alice",
  passwordHash: auth.hashPassword("alice-password-123"),
  role: "admin",
});
const userB = db.createUser({
  id: "vault-user-b",
  username: "vault-bob",
  passwordHash: auth.hashPassword("bob-password-456"),
  role: "member",
});

const sessionA = auth.createSessionToken(userA.id);
const sessionB = auth.createSessionToken(userB.id);
const defaultCsrf = createCsrfToken();

function authedHeaders(base: string, sessionToken: string, csrf = defaultCsrf): Record<string, string> {
  return {
    Cookie: `ch_session=${sessionToken}; ${CSRF_COOKIE}=${csrf}`,
    [CSRF_HEADER]: csrf,
    Origin: base,
    "Content-Type": "application/json",
  };
}

function buildTestApp(targetDataDir: string): express.Express {
  const app = express();
  app.use(express.json({ limit: "4mb" }));
  app.use((req: Request, _res, next) => {
    const header = req.headers.cookie ?? "";
    const cookies: Record<string, string> = {};
    for (const part of header.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    (req as Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use(csrfProtection);
  app.use(
    "/api/vault",
    createVaultRouter({
      serviceOptions: { dataDir: targetDataDir, now: () => 1_760_000_000_000 },
    }),
  );
  return app;
}

function sampleV2Plugin(id: string, version = "1.0.0", extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: PLUGIN_SCHEMA_V2,
    id,
    version,
    displayName: `Plugin ${id}`,
    description: `Declarative manifest for ${id}`,
    entrySlot: "extensions",
    capabilities: ["readonly-panel"],
    panelSummary: "Read-only summary.",
    ...extra,
  };
}

test("POST /api/vault/export emits valid SHA-256 sovrel-vault-v1 bundle with zero credential leakage", async () => {
  const exportDir = path.join(tempRoot, "export-data");
  fs.mkdirSync(exportDir, { recursive: true });

  // Seed sensitive data in DB & filesystem that must NEVER appear in export.
  const hostA = db.insertHost(userA.id, "host-a-ssh", {
    name: "Prod SSH",
    kind: "ssh",
    sshTarget: "deploy@10.0.0.10",
    sshPort: 2222,
    sshKeyPath: "/home/alice/.ssh/id_ed25519_prod",
    sshKnownHostsPath: "/home/alice/.ssh/known_hosts_prod",
    codexSshTransport: "proxy",
    providers: ["codex", "claude-code"],
    enabled: true,
  });
  // Deliberately inject raw sensitive fields into host config JSON to test strict allowlist stripping.
  const poisonedConfig = {
    ...hostA.config,
    password: "LEAKED_DB_PASSWORD",
    apiKey: "sk-proj-LEAKEDAPIKEY1234567890",
    privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n-----END OPENSSH PRIVATE KEY-----",
    token: "LEAKED_RAW_TOKEN",
    cookie: "ch_session=LEAKED_COOKIE",
    secret: "LEAKED_SECRET",
  };
  rawSqlite
    .prepare("UPDATE hosts SET config = ? WHERE id = ?")
    .run(JSON.stringify(poisonedConfig), hostA.id);

  const now = Date.now();
  rawSqlite
    .prepare(
      `INSERT INTO devices (id, user_id, key_fingerprint, display_label, status, created_at)
       VALUES (?, ?, ?, ?, 'active', ?)`,
    )
    .run("dev-vault-1", userA.id, "fp-vault-1", "Alice Laptop", now);
  rawSqlite
    .prepare(
      `INSERT INTO secret_bundles
         (id, user_id, scope_type, scope_id, current_revision, current_key_epoch, created_by_device_id, created_at, updated_at)
       VALUES (?, ?, 'host', ?, 1, 1, ?, ?, ?)`,
    )
    .run("bundle-secret-1", userA.id, hostA.id, "dev-vault-1", now, now);
  rawSqlite
    .prepare(
      `INSERT INTO secret_bundle_revisions
         (bundle_id, revision, key_epoch, payload_alg, payload_nonce, ciphertext, payload_auth_tag,
          aad_sha256, ciphertext_sha256, recipients_digest, sender_device_id, sender_key_fingerprint,
          manifest_nonce, manifest_issued_at, manifest_transcript_hash, manifest_signature, created_at)
       VALUES (?, 1, 1, 'AES-256-GCM', 'nonce123', 'CIPHERTEXT_SECRET_PAYLOAD_SHOULD_NOT_EXPORT', 'tag123',
               'aad', 'cthash', 'rcpt', ?, 'fp-vault-1', 'mnonce', ?, 'mhash', 'msig', ?)`,
    )
    .run("bundle-secret-1", "dev-vault-1", now, now);
  db.insertAgent(
    userA.id,
    "agent-secret-1",
    "Secret Agent",
    "AGENT_TOKEN_HASH_MUST_NOT_EXPORT",
  );

  saveUsageSettingsAndRecalculate(userA.id, {
    pricingOverrides: {
      "gpt-5": { inputPer1M: 1.5, cachedInputPer1M: 0.15, cacheWritePer1M: 0, outputPer1M: 12 },
    },
    providerModes: { codex: "api", "claude-code": "subscription" },
    budgets: {
      global: { monthlyUsdLimit: 200, monthlyTokenLimit: 50_000_000, warnThresholdPercent: 85 },
      byProvider: {
        codex: { monthlyUsdLimit: 120, monthlyTokenLimit: null, warnThresholdPercent: 80 },
      },
    },
    remotePricingUrl: "https://pricing.example.com/models.json",
    modelAliases: { "my-fast-gpt": "gpt-5-mini" },
  });

  const projA = db.insertProject(userA.id, "proj-a-1", "Core Platform");
  db.insertWorkspace({
    id: "ws-a-1",
    userId: userA.id,
    projectId: projA.id,
    hostId: hostA.id,
    cwd: "/srv/core-platform",
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });

  installLocalPlugin({ manifest: sampleV2Plugin("ops-checklist", "1.0.0") }, { dataDir: exportDir });

  const { server, url: base } = await listenOnEphemeralPort(() =>
    createServer(buildTestApp(exportDir)),
  );
  try {
    const res = await fetch(`${base}/api/vault/export`, {
      method: "POST",
      headers: authedHeaders(base, sessionA),
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = (await res.json()) as {
      bundle: {
        schemaVersion: string;
        exportedAt: string;
        appVersion: string;
        sha256: string;
        payload: {
          hosts: Array<{ name: string; kind: string; config: Record<string, unknown> }>;
          usageSettings: {
            pricingOverrides: Record<string, unknown>;
            modelAliases: Record<string, string>;
          };
          plugins: Array<{ id: string }>;
          workspaces: Array<{ name: string; hostName: string; cwd: string }>;
        };
      };
      counts: {
        hosts: number;
        usageOverrides: number;
        modelAliases: number;
        plugins: number;
        workspaces: number;
      };
    };

    assert.equal(body.bundle.schemaVersion, VAULT_SCHEMA_VERSION);
    assert.match(body.bundle.sha256, /^[0-9a-f]{64}$/);
    assert.equal(body.bundle.sha256, computePayloadSha256(body.bundle.payload as never));
    assert.equal(body.counts.hosts, 1);
    assert.equal(body.counts.usageOverrides, 1);
    assert.equal(body.counts.modelAliases, 1);
    assert.equal(body.counts.plugins, 1);
    assert.equal(body.counts.workspaces, 1);

    assert.equal(body.bundle.payload.hosts[0]?.name, "Prod SSH");
    assert.equal(body.bundle.payload.hosts[0]?.config.sshTarget, "deploy@10.0.0.10");
    assert.equal(body.bundle.payload.hosts[0]?.config.sshPort, 2222);
    assert.equal(body.bundle.payload.hosts[0]?.config.sshKeyPath, undefined);
    assert.equal(body.bundle.payload.plugins[0]?.id, "ops-checklist");
    assert.equal(body.bundle.payload.workspaces[0]?.name, "Core Platform");

    // Hard security red line: zero credential or secret leakage anywhere in response JSON.
    const serialized = JSON.stringify(body);
    for (const forbidden of [
      "SUPER_SECRET_MASTER_KEY",
      "vault-backup-test-secret",
      "CIPHERTEXT_SECRET_PAYLOAD",
      "AGENT_TOKEN_HASH_MUST_NOT_EXPORT",
      "LEAKED_DB_PASSWORD",
      "LEAKEDAPIKEY",
      "BEGIN OPENSSH PRIVATE KEY",
      "LEAKED_RAW_TOKEN",
      "LEAKED_COOKIE",
      "LEAKED_SECRET",
      "id_ed25519_prod",
      "known_hosts_prod",
      "alice-password-123",
    ]) {
      assert.equal(serialized.includes(forbidden), false, `Export leaked sensitive string: ${forbidden}`);
    }
  } finally {
    server.close();
  }
});

test("preview and restore reject tampered SHA-256, sensitive keys, and payloads > 2 MiB", async () => {
  const secDir = path.join(tempRoot, "sec-data");
  fs.mkdirSync(secDir, { recursive: true });
  const { server, url: base } = await listenOnEphemeralPort(() =>
    createServer(buildTestApp(secDir)),
  );
  try {
    const expRes = await fetch(`${base}/api/vault/export`, {
      method: "POST",
      headers: authedHeaders(base, sessionA),
      body: JSON.stringify({}),
    });
    const { bundle } = (await expRes.json()) as { bundle: Record<string, unknown> };

    // 1. Tamper payload without recomputing sha256 -> 400 integrity_mismatch
    const tampered = structuredClone(bundle) as {
      sha256: string;
      payload: { hosts: Array<{ name: string }> };
    };
    tampered.payload.hosts[0]!.name = "Tampered Host";

    for (const endpoint of ["/api/vault/preview", "/api/vault/restore"]) {
      const res = await fetch(`${base}${endpoint}`, {
        method: "POST",
        headers: authedHeaders(base, sessionA),
        body: JSON.stringify(
          endpoint.endsWith("/restore") ? { bundle: tampered, sections: { hosts: true } } : { bundle: tampered },
        ),
      });
      assert.equal(res.status, 400);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(((await res.json()) as { code: string }).code, "integrity_mismatch");
    }

    // 2. Inject sensitive key even WITH recomputed valid sha256 -> 400 sensitive_data_rejected
    const withSecret = structuredClone(bundle) as {
      sha256: string;
      payload: { hosts: Array<{ config: Record<string, unknown> }> };
    };
    withSecret.payload.hosts[0]!.config.apiKey = "sk-test-should-never-pass";
    withSecret.sha256 = computePayloadSha256(withSecret.payload as never);

    const secretRes = await fetch(`${base}/api/vault/preview`, {
      method: "POST",
      headers: authedHeaders(base, sessionA),
      body: JSON.stringify({ bundle: withSecret }),
    });
    assert.equal(secretRes.status, 400);
    assert.equal(((await secretRes.json()) as { code: string }).code, "sensitive_data_rejected");

    // 3. Oversized payload (> 2 MiB) -> 413 payload_too_large
    const huge = structuredClone(bundle) as {
      payload: { plugins: Array<Record<string, unknown>> };
    };
    huge.payload.plugins = [
      sampleV2Plugin("huge-plugin", "1.0.0", { panelSummary: "A".repeat(VAULT_MAX_BYTES + 2048) }),
    ];
    const hugeRes = await fetch(`${base}/api/vault/preview`, {
      method: "POST",
      headers: authedHeaders(base, sessionA),
      body: JSON.stringify({ bundle: huge }),
    });
    assert.equal(hugeRes.status, 413);
    assert.equal(((await hugeRes.json()) as { code: string }).code, "payload_too_large");
  } finally {
    server.close();
  }
});

test("dry-run preview, selective restore, overwrite control, credential preservation, and tenant isolation", async () => {
  const restoreDir = path.join(tempRoot, "restore-data");
  fs.mkdirSync(restoreDir, { recursive: true });

  // Prepare User B with one pre-existing SSH host (with local sshKeyPath!) and one existing plugin.
  const bobExistingHost = db.insertHost(userB.id, "bob-existing-ssh", {
    name: "Prod SSH",
    kind: "ssh",
    sshTarget: "old-user@10.0.0.1",
    sshPort: 22,
    sshKeyPath: "/home/bob/.ssh/bob_private_key",
    sshKnownHostsPath: "/home/bob/.ssh/bob_known_hosts",
    enabled: true,
  });
  installLocalPlugin(
    { manifest: sampleV2Plugin("existing-plugin", "1.0.0") },
    { dataDir: restoreDir },
  );

  // Build a signed bundle targeting User B:
  // - 1 updated host ("Prod SSH"), 1 new host ("Staging WS")
  // - updated usageSettings
  // - 1 new plugin ("new-helper"), 1 updated plugin ("existing-plugin" v2.0.0), 1 invalid plugin (reserved id "sessions")
  // - 2 workspaces (1 on "Prod SSH", 1 on "Staging WS")
  const payload = {
    hosts: [
      {
        name: "Prod SSH",
        kind: "ssh" as const,
        config: { sshTarget: "deploy@10.0.0.99", sshPort: 2222, enabled: true },
      },
      {
        name: "Staging WS",
        kind: "ws" as const,
        config: { wsUrl: "wss://staging.example.com/ws", enabled: true },
      },
    ],
    usageSettings: {
      pricingOverrides: {
        "claude-sonnet-4": {
          inputPer1M: 3.1,
          cachedInputPer1M: 0.3,
          cacheWritePer1M: 3.75,
          outputPer1M: 15,
        },
      },
      providerModes: { codex: "subscription" as const },
      budgets: {
        global: { monthlyUsdLimit: 150, monthlyTokenLimit: null, warnThresholdPercent: 75 },
        byProvider: {},
      },
      remotePricingUrl: null,
      modelAliases: { "sonnet-alias": "claude-sonnet-4" },
    },
    plugins: [
      sampleV2Plugin("new-helper", "1.0.0"),
      sampleV2Plugin("existing-plugin", "2.0.0"),
      sampleV2Plugin("sessions", "1.0.0"), // reserved id -> invalid
    ],
    workspaces: [
      {
        name: "Prod App",
        hostName: "Prod SSH",
        cwd: "/srv/prod-app",
        kind: "checkout" as const,
        branch: "main",
        description: null,
      },
      {
        name: "Staging App",
        hostName: "Staging WS",
        cwd: "/srv/staging-app",
        kind: "worktree" as const,
        branch: "release",
        description: null,
      },
    ],
  };
  const bundle = {
    schemaVersion: VAULT_SCHEMA_VERSION,
    exportedAt: "2026-12-05T17:00:00.000Z",
    appVersion: "0.1.55",
    sha256: computePayloadSha256(payload),
    payload,
  };

  const { server, url: base } = await listenOnEphemeralPort(() =>
    createServer(buildTestApp(restoreDir)),
  );
  try {
    // 1. Dry-run preview for User B must report exact diffs and make ZERO mutations.
    const prevRes = await fetch(`${base}/api/vault/preview`, {
      method: "POST",
      headers: authedHeaders(base, sessionB),
      body: JSON.stringify({ bundle }),
    });
    assert.equal(prevRes.status, 200);
    const preview = (await prevRes.json()) as {
      valid: boolean;
      hosts: { add: string[]; update: string[]; unchanged: string[] };
      usageSettings: { hasChanges: boolean };
      plugins: { add: string[]; update: string[]; unchanged: string[]; invalid: Array<{ id: string | null }> };
      workspaces: { add: string[]; unchanged: string[] };
    };
    assert.equal(preview.valid, true);
    assert.deepEqual(preview.hosts, { add: ["Staging WS"], update: ["Prod SSH"], unchanged: [] });
    assert.equal(preview.usageSettings.hasChanges, true);
    assert.deepEqual(preview.plugins.add, ["new-helper"]);
    assert.deepEqual(preview.plugins.update, ["existing-plugin"]);
    assert.equal(preview.plugins.invalid.length, 1);
    assert.equal(preview.plugins.invalid[0]?.id, "sessions");
    assert.equal(preview.workspaces.add.length, 2);

    // Dry-run wrote nothing.
    assert.equal(db.listHosts(userB.id).length, 1);
    assert.equal(db.listWorkspaces(userB.id).length, 0);
    assert.equal(fs.existsSync(path.join(restoreDir, "plugins", "new-helper")), false);

    // 2. Selective restore (ONLY usageSettings) leaves hosts, plugins, workspaces untouched.
    const usageOnlyRes = await fetch(`${base}/api/vault/restore`, {
      method: "POST",
      headers: authedHeaders(base, sessionB),
      body: JSON.stringify({
        bundle,
        sections: { hosts: false, usageSettings: true, plugins: false, workspaces: false },
        overwriteExisting: false,
      }),
    });
    assert.equal(usageOnlyRes.status, 200);
    const usageReport = (await usageOnlyRes.json()) as {
      restored: { hosts: number; usageSettings: boolean; plugins: number; workspaces: number };
    };
    assert.equal(usageReport.restored.usageSettings, true);
    assert.equal(usageReport.restored.hosts, 0);
    assert.equal(usageReport.restored.plugins, 0);
    assert.equal(db.listHosts(userB.id).length, 1);
    assert.equal(getUsageSettings(userB.id).settings.budgets.global.monthlyUsdLimit, 150);

    // 3. Full restore with overwriteExisting: false adds missing items, skips existing conflicts.
    const noOverwriteRes = await fetch(`${base}/api/vault/restore`, {
      method: "POST",
      headers: authedHeaders(base, sessionB),
      body: JSON.stringify({
        bundle,
        sections: { hosts: true, usageSettings: true, plugins: true, workspaces: true },
        overwriteExisting: false,
      }),
    });
    assert.equal(noOverwriteRes.status, 200);
    const noOverwriteReport = (await noOverwriteRes.json()) as {
      restored: { hosts: number; usageSettings: boolean; plugins: number; workspaces: number };
      skipped: { hosts: number; usageSettings: boolean; plugins: number; workspaces: number };
      errors: Array<{ section: string; item: string; code: string }>;
    };
    assert.equal(noOverwriteReport.restored.hosts, 1); // Staging WS added
    assert.equal(noOverwriteReport.skipped.hosts, 1); // Prod SSH skipped
    assert.equal(noOverwriteReport.restored.workspaces, 2); // Both workspaces restored
    assert.equal(noOverwriteReport.restored.plugins, 1); // new-helper added
    assert.equal(noOverwriteReport.skipped.plugins, 1); // existing-plugin skipped
    assert.equal(noOverwriteReport.errors.length, 1); // reserved "sessions" rejected
    assert.equal(noOverwriteReport.errors[0]?.section, "plugins");
    assert.equal(noOverwriteReport.errors[0]?.item, "sessions");
    assert.equal(fs.existsSync(path.join(restoreDir, "plugins", "sessions")), false);
    assert.equal(fs.existsSync(path.join(restoreDir, "plugins", "new-helper", "plugin.json")), true);

    // Existing Prod SSH was NOT overwritten yet.
    assert.equal(db.getHost(userB.id, bobExistingHost.id)?.config.sshTarget, "old-user@10.0.0.1");

    // 4. Restore with overwriteExisting: true updates Prod SSH while PRESERVING local sshKeyPath!
    const overwriteRes = await fetch(`${base}/api/vault/restore`, {
      method: "POST",
      headers: authedHeaders(base, sessionB),
      body: JSON.stringify({
        bundle,
        sections: { hosts: true, usageSettings: false, plugins: true, workspaces: false },
        overwriteExisting: true,
      }),
    });
    assert.equal(overwriteRes.status, 200);
    const updatedBobHost = db.getHost(userB.id, bobExistingHost.id)!;
    assert.equal(updatedBobHost.config.sshTarget, "deploy@10.0.0.99");
    assert.equal(updatedBobHost.config.sshPort, 2222);
    assert.equal(updatedBobHost.config.sshKeyPath, "/home/bob/.ssh/bob_private_key");
    assert.equal(updatedBobHost.config.sshKnownHostsPath, "/home/bob/.ssh/bob_known_hosts");

    // Tenant isolation: User A's hosts/workspaces/usageSettings were NEVER touched by User B's restore.
    assert.equal(db.listHosts(userA.id).length, 1);
    assert.equal(db.listHosts(userA.id)[0]?.config.sshTarget, "deploy@10.0.0.10");
    assert.equal(getUsageSettings(userA.id).settings.budgets.global.monthlyUsdLimit, 200);
  } finally {
    server.close();
  }
});

test("remote-secure mode enforces requireUser (401) and CSRF (403) on all vault endpoints", async () => {
  const csrfDir = path.join(tempRoot, "csrf-vault-data");
  fs.mkdirSync(csrfDir, { recursive: true });
  const prevMode = env.remoteSecurityMode;
  env.remoteSecurityMode = "remote-secure";
  const csrfToken = createCsrfToken();

  const { server, url: base } = await listenOnEphemeralPort(() =>
    createServer(buildTestApp(csrfDir)),
  );
  try {
    for (const endpoint of ["/api/vault/export", "/api/vault/preview", "/api/vault/restore"]) {
      // Unauthenticated -> 401
      const unauth = await fetch(`${base}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(unauth.status, 401, `Expected 401 on ${endpoint}`);

      // Missing CSRF token -> 403 csrf_token_invalid
      const noCsrf = await fetch(`${base}${endpoint}`, {
        method: "POST",
        headers: {
          Cookie: `ch_session=${sessionA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      assert.equal(noCsrf.status, 403, `Expected 403 missing CSRF on ${endpoint}`);
      assert.equal(((await noCsrf.json()) as { code: string }).code, "csrf_token_invalid");

      // Cross-origin -> 403 csrf_origin_rejected
      const badOrigin = await fetch(`${base}${endpoint}`, {
        method: "POST",
        headers: {
          Cookie: `ch_session=${sessionA}; ${CSRF_COOKIE}=${csrfToken}`,
          [CSRF_HEADER]: csrfToken,
          Origin: "https://attacker.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      assert.equal(badOrigin.status, 403, `Expected 403 cross-origin on ${endpoint}`);
      assert.equal(((await badOrigin.json()) as { code: string }).code, "csrf_origin_rejected");
    }

    // Valid CSRF + same-origin succeeds on /api/vault/export
    const okRes = await fetch(`${base}/api/vault/export`, {
      method: "POST",
      headers: authedHeaders(base, sessionA, csrfToken),
      body: JSON.stringify({}),
    });
    assert.equal(okRes.status, 200);
  } finally {
    env.remoteSecurityMode = prevMode;
    server.close();
  }
});

test.after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* Windows SQLite file lock releases on process exit */
  }
});
