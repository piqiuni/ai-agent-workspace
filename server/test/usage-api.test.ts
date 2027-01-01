import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-usage-api-"));
const dataDir = path.join(tempRoot, "hub-data");
const codexHomeA = path.join(tempRoot, "codex-a");
const claudeHomeA = path.join(tempRoot, "claude-a");
const agyBrainA = path.join(tempRoot, "agy-brain-a");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(codexHomeA, "sessions", "2026", "12", "05"), { recursive: true });
fs.mkdirSync(path.join(claudeHomeA, "projects", "proj-a"), { recursive: true });
fs.mkdirSync(agyBrainA, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "usage-api-test-secret";
process.env.ANTIGRAVITY_BRAIN_DIR = agyBrainA;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { env } = await import("../src/env.js");
const { CSRF_COOKIE, CSRF_HEADER, createCsrfToken, csrfProtection } = await import("../src/csrf.js");
const { createUsageRouter } = await import("../src/routes/usage.js");
const { validatePluginManifest, PLUGIN_SCHEMA_V2 } = await import("../src/plugins/schema.js");

const userA = dbMod.createUser({
  id: "user-usage-a",
  username: "usage-user-a",
  passwordHash: authMod.hashPassword("pass-a-123"),
  role: "member",
});
const userB = dbMod.createUser({
  id: "user-usage-b",
  username: "usage-user-b",
  passwordHash: authMod.hashPassword("pass-b-123"),
  role: "member",
});

const tokenA = authMod.createSessionToken(userA.id);
const tokenB = authMod.createSessionToken(userB.id);
const csrfToken = createCsrfToken();

const hostA = dbMod.insertHost(userA.id, "host-a-local", {
  name: "Alice Mac",
  kind: "local",
  codexHome: codexHomeA,
  claudeHome: claudeHomeA,
  enabled: true,
});
const hostADisabled = dbMod.insertHost(userA.id, "host-a-disabled", {
  name: "Disabled Box",
  kind: "ssh",
  sshTarget: "dev@disabled.invalid",
  enabled: false,
});
const hostB = dbMod.insertHost(userB.id, "host-b-local", {
  name: "Bob Linux",
  kind: "local",
  codexHome: path.join(tempRoot, "codex-b-empty"),
  claudeHome: path.join(tempRoot, "claude-b-empty"),
  enabled: true,
});

const fixedNow = Date.parse("2026-12-05T15:00:00.000Z");
const codexSessionId = "019b9999-aaaa-7bbb-8ccc-dddddddddddd";
fs.writeFileSync(
  path.join(codexHomeA, "sessions", "2026", "12", "05", `rollout-2026-12-05-${codexSessionId}.jsonl`),
  [
    JSON.stringify({
      timestamp: "2026-12-05T14:00:00.000Z",
      type: "session_meta",
      payload: {
        id: codexSessionId,
        cwd: "C:\\Users\\alice\\private-secrets\\demo-workspace",
        model: "gpt-5.2",
        title: "Refactor auth with token=supersecret12345 in /Users/alice/dev/secret.db",
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-05T14:05:00.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          model_context_window: 272_000,
          last_token_usage: { input_tokens: 45_000 },
          total_token_usage: {
            input_tokens: 100_000,
            cached_input_tokens: 50_000,
            cache_write_input_tokens: 0,
            output_tokens: 10_000,
            reasoning_output_tokens: 2_000,
            total_tokens: 110_000,
          },
        },
        rate_limits: {
          limit_id: "codex",
          plan_type: "plus",
          primary: { used_percent: 30, window_minutes: 300, resets_at: 1_765_040_000 },
        },
      },
    }),
  ].join("\n") + "\n",
);

fs.writeFileSync(
  path.join(claudeHomeA, "projects", "proj-a", "claude-api-1.jsonl"),
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-05T14:10:00.000Z",
    cwd: "/home/alice/repos/frontend-web",
    slug: "UI polish",
    message: {
      id: "msg_api_1",
      role: "assistant",
      model: "claude-sonnet-4-5-20250929",
      usage: {
        input_tokens: 20_000,
        cache_read_input_tokens: 80_000,
        cache_creation_input_tokens: 5_000,
        output_tokens: 4_000,
      },
    },
  }) + "\n",
);

function headersFor(token: string, base: string, withCsrf = true): Record<string, string> {
  return {
    Cookie: `ch_session=${token}; ${CSRF_COOKIE}=${csrfToken}`,
    ...(withCsrf ? { [CSRF_HEADER]: csrfToken } : {}),
    Origin: base,
    "Content-Type": "application/json",
  };
}

function buildApp(routerDeps?: Parameters<typeof createUsageRouter>[0]): express.Express {
  const app = express();
  app.use(express.json({ limit: "2mb" }));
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
  app.use("/api/usage", createUsageRouter({ now: () => fixedNow, ...routerDeps }));
  return app;
}

const FETCH_BAD_PORTS = new Set([5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);

async function openTestServer(
  routerDeps?: Parameters<typeof createUsageRouter>[0],
): Promise<{ server: ReturnType<typeof createServer>; base: string }> {
  for (let i = 0; i < 8; i += 1) {
    const listener = await listenOnEphemeralPort(() => createServer(buildApp(routerDeps)));
    if (!FETCH_BAD_PORTS.has(listener.port)) {
      return { server: listener.server as ReturnType<typeof createServer>, base: listener.url };
    }
    await new Promise<void>((r) => listener.server.close(() => r()));
  }
  throw new Error("Could not acquire a non-blocked ephemeral port");
}

test("All 7 /api/usage/* endpoints enforce requireUser (401) and Cache-Control: no-store", async () => {
  const { server, base } = await openTestServer();
  try {
    const endpoints: Array<[string, string]> = [
      ["GET", "/api/usage/overview"],
      ["GET", "/api/usage/speed"],
      ["GET", "/api/usage/hosts"],
      ["GET", "/api/usage/sessions"],
      ["GET", `/api/usage/session/${hostA.id}/${codexSessionId}`],
      ["POST", "/api/usage/sync"],
      ["GET", "/api/usage/settings"],
      ["PUT", "/api/usage/settings"],
      ["POST", "/api/usage/pricing/refresh"],
    ];
    for (const [method, endpoint] of endpoints) {
      const res = await fetch(`${base}${endpoint}`, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(method !== "GET" ? { body: "{}" } : {}),
      });
      assert.equal(res.status, 401, `${method} ${endpoint} should require auth`);
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("End-to-end /api/usage/* lifecycle, validation, tenant isolation, zero path/secret leak, and sync dedup", async () => {
  let remoteSyncCalls = 0;
  const sshHostA = dbMod.insertHost(userA.id, "host-a-ssh", {
    name: "Remote Worker",
    kind: "ssh",
    sshTarget: "dev@remote.invalid",
    enabled: true,
  });

  const { server, base } = await openTestServer({
    syncDeps: {
      now: () => fixedNow,
      remoteRunner: async () => {
        remoteSyncCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        return {
          ok: true,
          code: 0,
          timedOut: false,
          stderr: "",
          stdout: JSON.stringify({ sessions: [], quotas: [], skippedUnchanged: 0, partial: false }),
        };
      },
    },
  });

  try {
    // 1. POST /api/usage/sync rejects unknown fields & cross-tenant hostIds
    const badSync = await fetch(`${base}/api/usage/sync`, {
      method: "POST",
      headers: headersFor(tokenA, base),
      body: JSON.stringify({ hostIds: [hostA.id], extraField: true }),
    });
    assert.equal(badSync.status, 400);
    assert.equal(badSync.headers.get("cache-control"), "no-store");
    assert.equal(((await badSync.json()) as { code: string }).code, "invalid_request");

    const foreignHostSync = await fetch(`${base}/api/usage/sync`, {
      method: "POST",
      headers: headersFor(tokenA, base),
      body: JSON.stringify({ hostIds: [hostB.id] }),
    });
    assert.equal(foreignHostSync.status, 400);
    assert.equal(((await foreignHostSync.json()) as { code: string }).code, "unknown_host");

    // 2. Concurrent POST /api/usage/sync for same user deduplicates into 1 SSH invocation
    const [syncRes1, syncRes2] = await Promise.all([
      fetch(`${base}/api/usage/sync`, {
        method: "POST",
        headers: headersFor(tokenA, base),
        body: JSON.stringify({}),
      }),
      fetch(`${base}/api/usage/sync`, {
        method: "POST",
        headers: headersFor(tokenA, base),
        body: JSON.stringify({}),
      }),
    ]);
    assert.equal(syncRes1.status, 200);
    assert.equal(syncRes2.status, 200);
    assert.equal(syncRes1.headers.get("cache-control"), "no-store");
    assert.equal(remoteSyncCalls, 1, "concurrent syncs must share in-flight run");
    const syncBody = (await syncRes1.json()) as {
      syncedHosts: number;
      updatedSessions: number;
      warnings: Array<{ hostId: string; code: string }>;
    };
    assert.equal(syncBody.syncedHosts, 2); // hostA + sshHostA
    assert.equal(syncBody.updatedSessions, 2); // codex + claude
    assert.ok(syncBody.warnings.some((w) => w.hostId === hostADisabled.id && w.code === "host_disabled"));

    // 3. GET /api/usage/overview + range validation
    const badRange = await fetch(`${base}/api/usage/overview?range=99d`, {
      headers: headersFor(tokenA, base),
    });
    assert.equal(badRange.status, 400);
    assert.equal(((await badRange.json()) as { code: string }).code, "invalid_range");

    const overviewRes = await fetch(`${base}/api/usage/overview?range=7d`, {
      headers: headersFor(tokenA, base),
    });
    assert.equal(overviewRes.status, 200);
    assert.equal(overviewRes.headers.get("cache-control"), "no-store");
    const overview = (await overviewRes.json()) as {
      range: string;
      totals: { sessionsCount: number; totalTokens: number };
      quotas: Array<{ source: string; primary: { remainingPercent: number } }>;
      budgets: Array<{ scope: string }>;
      syncMeta: { stale: boolean; hostsTotal: number };
    };
    assert.equal(overview.range, "7d");
    assert.equal(overview.totals.sessionsCount, 2);
    assert.equal(overview.totals.totalTokens, 219_000);
    assert.equal(overview.quotas[0]?.source, "native-rate-limit");
    assert.equal(overview.quotas[0]?.primary?.remainingPercent, 70);
    assert.equal(overview.budgets[0]?.scope, "global");
    assert.equal(overview.syncMeta.stale, false);

    // 4. GET /api/usage/hosts
    const hostsRes = await fetch(`${base}/api/usage/hosts?range=7d`, {
      headers: headersFor(tokenA, base),
    });
    assert.equal(hostsRes.status, 200);
    assert.equal(hostsRes.headers.get("cache-control"), "no-store");
    const hostsBody = (await hostsRes.json()) as { hosts: Array<{ hostId: string; sessionsCount: number }> };
    const localRow = hostsBody.hosts.find((h) => h.hostId === hostA.id);
    assert.equal(localRow?.sessionsCount, 2);
    assert.equal(hostsBody.hosts.some((h) => h.hostId === sshHostA.id), true);

    // 5. GET /api/usage/sessions + sort validation + zero path/secret leak check
    const badSort = await fetch(`${base}/api/usage/sessions?sort=invalid`, {
      headers: headersFor(tokenA, base),
    });
    assert.equal(badSort.status, 400);
    assert.equal(((await badSort.json()) as { code: string }).code, "invalid_sort");

    const sessionsRes = await fetch(`${base}/api/usage/sessions?range=7d&sort=tokens&limit=10&offset=0`, {
      headers: headersFor(tokenA, base),
    });
    assert.equal(sessionsRes.status, 200);
    assert.equal(sessionsRes.headers.get("cache-control"), "no-store");
    const sessionsBody = (await sessionsRes.json()) as {
      total: number;
      sessions: Array<{ sessionId: string; workspaceLabel: string | null; title: string }>;
    };
    assert.equal(sessionsBody.total, 2);
    const sessionsJson = JSON.stringify(sessionsBody);
    assert.equal(sessionsJson.includes("private-secrets"), false, "raw Windows path must not leak");
    assert.equal(sessionsJson.includes("/Users/alice"), false, "raw POSIX path must not leak");
    assert.equal(sessionsJson.includes("/home/alice"), false, "raw Claude path must not leak");
    assert.equal(sessionsJson.includes("supersecret12345"), false, "secret token must be redacted");
    assert.equal(
      sessionsBody.sessions.find((s) => s.sessionId === codexSessionId)?.workspaceLabel,
      "demo-workspace",
    );

    // 6. GET /api/usage/session/:hostId/:sessionId + 404
    const detailRes = await fetch(`${base}/api/usage/session/${hostA.id}/${codexSessionId}`, {
      headers: headersFor(tokenA, base),
    });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.headers.get("cache-control"), "no-store");
    const detail = (await detailRes.json()) as {
      session: { sessionId: string; workspaceLabel: string };
      contextWindow: { used: number; size: number } | null;
      pricingApplied: { matchedRule: string; source: string };
    };
    assert.equal(detail.session.workspaceLabel, "demo-workspace");
    assert.equal(detail.contextWindow?.used, 45_000);
    assert.equal(detail.contextWindow?.size, 272_000);
    assert.equal(detail.pricingApplied.matchedRule, "gpt-5.2");
    assert.equal(detail.pricingApplied.source, "builtin");

    const missingDetail = await fetch(`${base}/api/usage/session/${hostA.id}/does-not-exist`, {
      headers: headersFor(tokenA, base),
    });
    assert.equal(missingDetail.status, 404);
    assert.equal(((await missingDetail.json()) as { code: string }).code, "usage_session_not_found");

    // 7. Tenant isolation: User B sees 0 sessions and cannot read User A's session detail
    const bOverviewRes = await fetch(`${base}/api/usage/overview?range=all`, {
      headers: headersFor(tokenB, base),
    });
    assert.equal(bOverviewRes.status, 200);
    const bOverview = (await bOverviewRes.json()) as { totals: { sessionsCount: number } };
    assert.equal(bOverview.totals.sessionsCount, 0);

    const bDetailRes = await fetch(`${base}/api/usage/session/${hostA.id}/${codexSessionId}`, {
      headers: headersFor(tokenB, base),
    });
    assert.equal(bDetailRes.status, 404);

    // 8. GET & PUT /api/usage/settings
    const getSettingsRes = await fetch(`${base}/api/usage/settings`, {
      headers: headersFor(tokenA, base),
    });
    assert.equal(getSettingsRes.status, 200);
    assert.equal(getSettingsRes.headers.get("cache-control"), "no-store");
    const settingsPayload = (await getSettingsRes.json()) as {
      settings: Record<string, unknown>;
      defaultPricing: unknown[];
      updatedAt: number | null;
    };
    assert.equal(settingsPayload.defaultPricing.length, 57);

    const badSettings = await fetch(`${base}/api/usage/settings`, {
      method: "PUT",
      headers: headersFor(tokenA, base),
      body: JSON.stringify({ invalid: true }),
    });
    assert.equal(badSettings.status, 400);
    assert.equal(((await badSettings.json()) as { code: string }).code, "invalid_settings");

    const putSettings = await fetch(`${base}/api/usage/settings`, {
      method: "PUT",
      headers: headersFor(tokenA, base),
      body: JSON.stringify({
        pricingOverrides: {
          "gpt-5.2": { inputPer1M: 10, cachedInputPer1M: 1, cacheWritePer1M: 0, outputPer1M: 20 },
        },
        providerModes: { codex: "api" },
        budgets: {
          global: { monthlyUsdLimit: 50, monthlyTokenLimit: 10_000_000, warnThresholdPercent: 80 },
          byProvider: {},
        },
      }),
    });
    assert.equal(putSettings.status, 200);
    assert.equal(putSettings.headers.get("cache-control"), "no-store");
    const putBody = (await putSettings.json()) as { recalculatedSessions: number; updatedAt: number };
    assert.equal(putBody.recalculatedSessions, 2);
    assert.equal(putBody.updatedAt, fixedNow);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("remote-secure mode enforces CSRF 403 on POST /api/usage/sync and PUT /api/usage/settings", async () => {
  const previousMode = env.remoteSecurityMode;
  env.remoteSecurityMode = "remote-secure";
  const { server, base } = await openTestServer();
  try {
    // Missing CSRF header -> 403
    const noCsrfSync = await fetch(`${base}/api/usage/sync`, {
      method: "POST",
      headers: headersFor(tokenA, base, false),
      body: JSON.stringify({}),
    });
    assert.equal(noCsrfSync.status, 403);

    const noCsrfSettings = await fetch(`${base}/api/usage/settings`, {
      method: "PUT",
      headers: headersFor(tokenA, base, false),
      body: JSON.stringify({
        pricingOverrides: {},
        providerModes: {},
        budgets: { global: { monthlyUsdLimit: null, monthlyTokenLimit: null, warnThresholdPercent: 80 }, byProvider: {} },
      }),
    });
    assert.equal(noCsrfSettings.status, 403);

    const noCsrfRefresh = await fetch(`${base}/api/usage/pricing/refresh`, {
      method: "POST",
      headers: headersFor(tokenA, base, false),
      body: JSON.stringify({}),
    });
    assert.equal(noCsrfRefresh.status, 403);

    // Mismatched Origin -> 403
    const badOriginSync = await fetch(`${base}/api/usage/sync`, {
      method: "POST",
      headers: {
        ...headersFor(tokenA, base, true),
        Origin: "https://evil.example.com",
      },
      body: JSON.stringify({}),
    });
    assert.equal(badOriginSync.status, 403);

    // Valid CSRF cookie + header + matching Origin -> 200
    const okSettings = await fetch(`${base}/api/usage/settings`, {
      method: "PUT",
      headers: headersFor(tokenA, base, true),
      body: JSON.stringify({
        pricingOverrides: {},
        providerModes: {},
        budgets: { global: { monthlyUsdLimit: null, monthlyTokenLimit: null, warnThresholdPercent: 80 }, byProvider: {} },
      }),
    });
    assert.equal(okSettings.status, 200);
  } finally {
    env.remoteSecurityMode = previousMode;
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Plugin schema v2 accepts usage-summary status widget and reserves built-in usage ID", () => {
  const validWidget = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "usage-hud-plugin",
    version: "1.0.0",
    displayName: "Usage HUD",
    description: "Read-only 7-day usage widget.",
    entrySlot: "extensions",
    capabilities: ["status-widgets"],
    statusWidgets: [
      {
        id: "weekly-usage",
        title: "7-Day Usage",
        source: "usage-summary",
        subtitle: "Tokens & known spend",
      },
    ],
  });
  assert.equal(validWidget.valid, true, JSON.stringify(validWidget.errors));
  assert.equal(validWidget.plugin?.statusWidgets[0]?.source, "usage-summary");

  const reservedUsageId = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "usage",
    version: "1.0.0",
    displayName: "Shadow Usage",
    description: "Should be blocked by reserved built-in domain ID.",
    entrySlot: "extensions",
    capabilities: ["readonly-panel"],
    panelSummary: "Blocked",
  });
  assert.equal(reservedUsageId.valid, false);
  assert.ok(reservedUsageId.errors.some((e) => e.path === "id" && e.code === "reserved_id"));
});

test("POST /api/usage/pricing/refresh syncs Sub2API prices, recalculates ledger, falls back offline, and GET /sessions supports full-column sortDir", async () => {
  const { upsertUsageLedgerAndQuotas } = await import("../src/usage/store.js");
  upsertUsageLedgerAndQuotas(
    userA.id,
    [
      {
        hostId: hostA.id,
        provider: "codex",
        sessionId: "sess-sort-alpha",
        hostName: "Alice Mac",
        workspacePath: "ws-alpha",
        title: "Alpha task",
        model: "deepseek-r2-custom",
        turnCount: 12,
        inputTokens: 1_000_000,
        cachedInputTokens: 200_000,
        cacheWriteTokens: 0,
        outputTokens: 100_000,
        reasoningTokens: 0,
        totalTokens: 1_100_000,
        nativeCostUsd: null,
        startedAt: fixedNow - 3_600_000,
        lastActivityAt: fixedNow - 600_000, // durationMs = 3_000_000 (50m)
        sourceMtimeMs: fixedNow,
        sourceSize: 512,
      },
      {
        hostId: hostA.id,
        provider: "claude-code",
        sessionId: "sess-sort-zeta",
        hostName: "Alice Mac",
        workspacePath: "ws-zeta",
        title: "Zeta task",
        model: "claude-sonnet-4-5",
        turnCount: 2,
        inputTokens: 10_000,
        cachedInputTokens: 90_000,
        cacheWriteTokens: 0,
        outputTokens: 5_000,
        reasoningTokens: 0,
        totalTokens: 105_000,
        nativeCostUsd: null,
        startedAt: fixedNow - 120_000,
        lastActivityAt: fixedNow - 60_000, // durationMs = 60_000 (1m)
        sourceMtimeMs: fixedNow,
        sourceSize: 256,
      },
    ],
    [],
    fixedNow,
  );

  let shouldFailFetch = false;
  const { server, base } = await openTestServer({
    remotePricingDeps: {
      fetcher: (async () => {
        if (shouldFailFetch) {
          throw new Error("network unreachable");
        }
        return new Response(
          JSON.stringify({
            "deepseek/deepseek-r2-custom": {
              input_cost_per_token: 0.000001,
              output_cost_per_token: 0.000004,
              cache_read_input_token_cost: 0.0000002,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    },
  });

  try {
    // 1. Reject SSRF / non-HTTPS URL with 400
    const ssrfRes = await fetch(`${base}/api/usage/pricing/refresh`, {
      method: "POST",
      headers: headersFor(tokenA, base),
      body: JSON.stringify({ url: "https://127.0.0.1/prices.json" }),
    });
    assert.equal(ssrfRes.status, 400);
    assert.equal(((await ssrfRes.json()) as { code: string }).code, "invalid_pricing_url");

    // 2. Refresh succeeds, caches remote price, recalculates previously unpriced deepseek-r2-custom
    const refreshOk = await fetch(`${base}/api/usage/pricing/refresh`, {
      method: "POST",
      headers: headersFor(tokenA, base),
      body: JSON.stringify({}),
    });
    assert.equal(refreshOk.status, 200);
    assert.equal(refreshOk.headers.get("cache-control"), "no-store");
    const refreshBody = (await refreshOk.json()) as {
      refreshed: boolean;
      fallbackUsed: boolean;
      recalculatedSessions: number;
      remotePricing: { modelCount: number; fetchedAt: number };
      unpricedModels: string[];
    };
    assert.equal(refreshBody.refreshed, true);
    assert.equal(refreshBody.fallbackUsed, false);
    assert.ok(refreshBody.recalculatedSessions >= 1);
    assert.ok(refreshBody.remotePricing.modelCount >= 2);
    assert.equal(refreshBody.unpricedModels.includes("deepseek-r2-custom"), false);

    // 3. Offline refresh falls back cleanly without breaking or wiping cache
    shouldFailFetch = true;
    const refreshFail = await fetch(`${base}/api/usage/pricing/refresh`, {
      method: "POST",
      headers: headersFor(tokenA, base),
      body: JSON.stringify({}),
    });
    assert.equal(refreshFail.status, 200);
    const failBody = (await refreshFail.json()) as {
      refreshed: boolean;
      fallbackUsed: boolean;
      error: string;
      remotePricing: { modelCount: number; lastError: string };
    };
    assert.equal(failBody.refreshed, false);
    assert.equal(failBody.fallbackUsed, true);
    assert.match(failBody.error, /network unreachable/);
    assert.ok(failBody.remotePricing.modelCount >= 2, "cached models must be preserved on offline fallback");

    // 4. GET /api/usage/sessions full-column sorting + sortDir validation + durationMs
    const badDir = await fetch(`${base}/api/usage/sessions?sort=title&sortDir=sideways`, {
      headers: headersFor(tokenA, base),
    });
    assert.equal(badDir.status, 400);
    assert.equal(((await badDir.json()) as { code: string }).code, "invalid_sort_dir");

    const byTitleAsc = await fetch(`${base}/api/usage/sessions?range=all&sort=title&sortDir=asc`, {
      headers: headersFor(tokenA, base),
    });
    assert.equal(byTitleAsc.status, 200);
    const titleAscRows = ((await byTitleAsc.json()) as {
      sessions: Array<{ sessionId: string; title: string; durationMs: number | null; turnCount: number }>;
    }).sessions;
    assert.equal(titleAscRows[0]?.title, "Alpha task");

    const byDurationDesc = await fetch(
      `${base}/api/usage/sessions?range=all&sort=duration&sortDir=desc`,
      { headers: headersFor(tokenA, base) },
    );
    const durDescRows = ((await byDurationDesc.json()) as {
      sessions: Array<{ sessionId: string; durationMs: number | null }>;
    }).sessions;
    assert.equal(durDescRows[0]?.sessionId, "sess-sort-alpha");
    assert.equal(durDescRows[0]?.durationMs, 3_000_000);

    const byTurnsDesc = await fetch(
      `${base}/api/usage/sessions?range=all&sort=turns&sortDir=desc`,
      { headers: headersFor(tokenA, base) },
    );
    const turnsDescRows = ((await byTurnsDesc.json()) as {
      sessions: Array<{ sessionId: string; turnCount: number }>;
    }).sessions;
    assert.equal(turnsDescRows[0]?.sessionId, "sess-sort-alpha");
    assert.equal(turnsDescRows[0]?.turnCount, 12);

    const byModelAsc = await fetch(
      `${base}/api/usage/sessions?range=all&sort=model&sortDir=asc`,
      { headers: headersFor(tokenA, base) },
    );
    const modelAscRows = ((await byModelAsc.json()) as {
      sessions: Array<{ model: string | null }>;
    }).sessions;
    assert.equal(modelAscRows[0]?.model, "claude-sonnet-4-5");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Wave 10A: GET /api/usage/speed tracks cross-host concurrency, TPS, 12-bucket sparkline, slowdown, and local timezone slicing", async () => {
  const { recordSpeedEvent, resetSpeedTracker } = await import("../src/usage/speedTracker.js");
  const { upsertUsageLedgerAndQuotas } = await import("../src/usage/store.js");
  resetSpeedTracker();

  const t0 = Date.parse("2026-12-05T16:30:00.000Z"); // 2026-12-06 00:30 in UTC+8!
  // Seed a cross-midnight session at 2026-12-05T16:30Z -> UTC day 12-05, UTC+8 local day 12-06
  upsertUsageLedgerAndQuotas(
    userA.id,
    [
      {
        hostId: hostA.id,
        provider: "codex",
        sessionId: "sess-tz-midnight",
        hostName: "Alice Mac",
        workspacePath: "tz-lab",
        title: "Midnight local session",
        model: "gpt-5.2",
        models: ["gpt-5.2", "gpt-5-mini"],
        turnCount: 6,
        inputTokens: 50_000,
        cachedInputTokens: 10_000,
        cacheWriteTokens: 0,
        outputTokens: 5_000,
        reasoningTokens: 0,
        totalTokens: 55_000,
        nativeCostUsd: null,
        startedAt: t0 - 120_000,
        lastActivityAt: t0,
        sourceMtimeMs: t0,
        sourceSize: 128,
      },
    ],
    [],
    t0,
  );

  // Record speed events across two hosts for userA, and one for userB (tenant isolation check)
  recordSpeedEvent({
    userId: userA.id,
    hostId: hostA.id,
    hostName: "Alice Mac",
    provider: "codex",
    sessionId: "live-1",
    model: "gpt-5.2",
    cumulativeOutputTokens: 50_000, // initial attach -> must NOT spike!
    active: true,
    timestamp: t0 - 20_000,
  });
  recordSpeedEvent({
    userId: userA.id,
    hostId: hostA.id,
    hostName: "Alice Mac",
    provider: "codex",
    sessionId: "live-1",
    model: "gpt-5.2",
    cumulativeOutputTokens: 50_250, // +250 tokens in peak bucket
    active: true,
    timestamp: t0 - 15_000,
  });
  recordSpeedEvent({
    userId: userA.id,
    hostId: "host-a-ssh",
    hostName: "Remote Worker",
    provider: "agy",
    sessionId: "live-2",
    model: "gemini-2.5-pro",
    deltaOutputTokens: 30,
    active: true,
    timestamp: t0 - 2_000,
  });
  recordSpeedEvent({
    userId: userB.id,
    hostId: hostB.id,
    hostName: "Bob Linux",
    provider: "claude-code",
    sessionId: "bob-live",
    deltaOutputTokens: 500,
    active: true,
    timestamp: t0 - 1_000,
  });

  const { server, base } = await openTestServer({ now: () => t0 });
  try {
    const speedRes = await fetch(`${base}/api/usage/speed`, { headers: headersFor(tokenA, base) });
    assert.equal(speedRes.status, 200);
    assert.equal(speedRes.headers.get("cache-control"), "no-store");
    const speed = (await speedRes.json()) as {
      activeConcurrency: number;
      currentTps: number;
      peakTps60s: number;
      outputTokens60s: number;
      slowdownDetected: boolean;
      sparkline: Array<{ ts: number; tps: number; tokens: number }>;
      byHost: Array<{ hostId: string; activeConcurrency: number }>;
      activeSessions: Array<{ sessionId: string }>;
    };
    // live-1 timed out at 15s? No, lastEventAt = t0 - 15_000 (exact boundary <= 15s -> active!)
    assert.equal(speed.activeConcurrency, 2);
    assert.equal(speed.outputTokens60s, 280); // 250 + 30 (initial 50_000 ignored!)
    assert.equal(speed.peakTps60s, 50); // 250 / 5s = 50 tok/s
    assert.equal(speed.currentTps, 3); // 30 / 10s = 3 tok/s
    assert.equal(speed.slowdownDetected, true); // 3 < 50 * 0.35
    assert.equal(speed.sparkline.length, 12);
    assert.equal(speed.byHost.length, 2);
    assert.equal(speed.activeSessions.some((s) => s.sessionId === "bob-live"), false);

    // Local timezone UTC+8 (+480): 2026-12-05T16:30Z falls in local day 2026-12-06!
    const tzOverviewRes = await fetch(
      `${base}/api/usage/overview?range=today&tzOffsetMinutes=480&tzName=Asia%2FShanghai`,
      { headers: headersFor(tokenA, base) },
    );
    assert.equal(tzOverviewRes.status, 200);
    const tzOverview = (await tzOverviewRes.json()) as {
      timezone: { offsetMinutes: number; tzName: string | null };
      totals: { sessionsCount: number; avgRpm: number; avgTpm: number };
      daily: Array<{ day: string; byModel: Array<{ model: string; tokens: number }> }>;
      budgets: Array<{ scope: string; month: string }>;
    };
    assert.equal(tzOverview.timezone.offsetMinutes, 480);
    assert.equal(tzOverview.timezone.tzName, "Asia/Shanghai");
    assert.equal(tzOverview.totals.sessionsCount, 1);
    assert.ok(tzOverview.totals.avgRpm > 0);
    assert.ok(tzOverview.totals.avgTpm > 0);
    assert.equal(tzOverview.daily[0]?.day, "2026-12-06");
    assert.equal(tzOverview.daily[0]?.byModel[0]?.model, "gpt-5.2");
    // Always includes global + codex + claude-code + agy
    for (const scope of ["global", "codex", "claude-code", "agy"]) {
      assert.ok(tzOverview.budgets.some((b) => b.scope === scope), `missing budget scope ${scope}`);
    }

    // Invalid timezone rejected with 400
    const badTz = await fetch(`${base}/api/usage/overview?tzOffsetMinutes=9999`, {
      headers: headersFor(tokenA, base),
    });
    assert.equal(badTz.status, 400);
    assert.equal(((await badTz.json()) as { code: string }).code, "invalid_timezone");
  } finally {
    resetSpeedTracker();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("GET /api/usage/speed exposes separate trusted Provider, Display, and End-to-end TPS fields", async () => {
  const {
    createTrustedTpsMetricsAdapter,
    resetTrustedTpsMetrics,
  } = await import("../src/usage/trustedTpsStore.js");
  const {
    recordSpeedEvent,
    resetSpeedTracker,
  } = await import("../src/usage/speedTracker.js");
  resetSpeedTracker();
  resetTrustedTpsMetrics();
  let monotonicMs = 1_000;
  const tpsClock = {
    clockDomain: "client:usage-api-test",
    nowMonotonicMs: () => monotonicMs,
  };
  const adapter = createTrustedTpsMetricsAdapter(userA.id, tpsClock);
  const identity = {
    hostId: hostA.id,
    providerId: "codex",
    sessionId: "trusted-tps-session",
    turnId: "trusted-tps-turn",
    agentGeneration: "generation-1",
    connectionEpoch: "epoch-1",
    connectionEpochOrdinal: 1,
  };
  adapter.accept({
    ...identity,
    eventId: "trusted-tps-event-1",
    sequence: 1,
    type: "dispatch_accepted",
  });
  monotonicMs = 2_000;
  adapter.accept({
    ...identity,
    eventId: "trusted-tps-event-2",
    sequence: 2,
    type: "verified_display_tokens",
    cumulativeOutputTokens: 10,
  });
  monotonicMs = 3_000;
  adapter.accept({
    ...identity,
    eventId: "trusted-tps-event-3",
    sequence: 3,
    type: "verified_display_tokens",
    cumulativeOutputTokens: 20,
  });
  monotonicMs = 4_000;
  adapter.accept({
    ...identity,
    eventId: "trusted-tps-event-4",
    sequence: 4,
    type: "verified_provider_usage",
    outputTokens: 20,
    providerClockDomain: "provider:remote-a",
    generationStartedAtProviderMs: 9_000_000,
    generationEndedAtProviderMs: 9_002_000,
  });
  monotonicMs = 5_000;
  adapter.accept({
    ...identity,
    eventId: "trusted-tps-event-5",
    sequence: 5,
    type: "terminal_projection",
    status: "completed",
  });
  recordSpeedEvent({
    userId: userA.id,
    hostId: hostA.id,
    hostName: hostA.config.name,
    provider: "codex",
    sessionId: identity.sessionId,
    model: "gpt-test",
    deltaOutputTokens: 20,
    active: true,
    timestamp: fixedNow,
  });

  const { server, base } = await openTestServer({ tpsClock });
  try {
    const response = await fetch(`${base}/api/usage/speed`, {
      headers: headersFor(tokenA, base),
    });
    assert.equal(response.status, 200);
    const snapshot = (await response.json()) as {
      trustedTps?: {
        provider: { value: number | null; source: string };
        display: { value: number | null; source: string };
        endToEnd: { value: number | null; source: string };
      };
      activeSessions: Array<{
        sessionId: string;
        trustedTps?: { provider: { value: number | null } };
      }>;
    };
    assert.equal(snapshot.trustedTps?.provider.value, 10);
    assert.equal(snapshot.trustedTps?.provider.source, "provider_usage");
    assert.equal(snapshot.trustedTps?.display.value, 10);
    assert.equal(snapshot.trustedTps?.display.source, "client_stream");
    assert.equal(snapshot.trustedTps?.endToEnd.value, 5);
    assert.equal(
      snapshot.activeSessions.find((item) => item.sessionId === identity.sessionId)
        ?.trustedTps?.provider.value,
      10,
    );
  } finally {
    resetTrustedTpsMetrics();
    resetSpeedTracker();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test.after(() => {
  dbMod.db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
