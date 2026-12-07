import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { HostRow } from "../src/db/hosts.js";
import type { UsageLedgerRecord } from "../src/usage/types.js";
import {
  clearSubscriptionQuotaCache,
  collectLocalSubscriptionQuotaUpserts,
  computeProviderWindowUsage,
  enrichQuotasWithLocalSubscriptions,
  sniffAgyLocalQuotaMeta,
  sniffClaudeLocalQuotaMeta,
  sniffCodexRolloutRateLimits,
} from "../src/usage/subscriptionQuota.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeLocalHost(codexHome?: string): HostRow {
  return {
    id: "host-local",
    userId: "user-1",
    config: {
      id: "host-local",
      name: "Local Dev",
      kind: "local",
      enabled: true,
      codexHome,
    },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  } as unknown as HostRow;
}

test("sniffCodexRolloutRateLimits parses latest rollout token_count rate_limits and skips empty windows", () => {
  const dir = makeTempDir("codex-quota-");
  try {
    const sessDir = path.join(dir, "sessions", "2026", "12", "07");
    fs.mkdirSync(sessDir, { recursive: true });

    const olderFile = path.join(sessDir, "rollout-2026-12-07T10-00-00-aaa.jsonl");
    const newerFile = path.join(sessDir, "rollout-2026-12-07T11-00-00-bbb.jsonl");

    const resetPrimarySec = Math.floor(Date.UTC(2026, 11, 7, 15, 0, 0) / 1000);
    const resetSecondarySec = Math.floor(Date.UTC(2026, 11, 14, 0, 0, 0) / 1000);

    fs.writeFileSync(
      olderFile,
      [
        JSON.stringify({
          timestamp: "2026-12-07T10:15:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              plan_type: "plus",
              primary: { used_percent: 28, window_minutes: 300, resets_at: resetPrimarySec },
              secondary: { used_percent: 42, window_minutes: 10080, resets_at: resetSecondarySec },
            },
          },
        }),
      ].join("\n"),
      "utf8",
    );

    // Newer file has null windows (e.g., API-key run) — sniffer should fall back to olderFile with real windows
    fs.writeFileSync(
      newerFile,
      JSON.stringify({
        timestamp: "2026-12-07T11:15:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: null,
            secondary: null,
          },
        },
      }),
      "utf8",
    );

    const tOlder = new Date("2026-12-07T10:15:00Z");
    const tNewer = new Date("2026-12-07T11:15:00Z");
    fs.utimesSync(olderFile, tOlder, tOlder);
    fs.utimesSync(newerFile, tNewer, tNewer);

    const snap = sniffCodexRolloutRateLimits({ codexHome: dir });
    assert.ok(snap);
    assert.equal(snap.planType, "plus");
    assert.equal(snap.primary?.usedPercent, 28);
    assert.equal(snap.primary?.windowMinutes, 300);
    assert.equal(snap.primary?.resetsAt, resetPrimarySec * 1000);
    assert.equal(snap.secondary?.usedPercent, 42);
    assert.equal(snap.secondary?.windowMinutes, 10080);
    assert.equal(snap.secondary?.resetsAt, resetSecondarySec * 1000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sniffAgyLocalQuotaMeta, sniffClaudeLocalQuotaMeta, and enrichQuotasWithLocalSubscriptions combine quotas and 5h/7d windows", () => {
  const root = makeTempDir("sub-quota-");
  clearSubscriptionQuotaCache();
  try {
    const codexHome = path.join(root, "codex");
    const agyHome = path.join(root, "agy");
    const claudeHome = path.join(root, "claude");
    fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12"), { recursive: true });
    fs.mkdirSync(path.join(agyHome, "cache"), { recursive: true });
    fs.mkdirSync(claudeHome, { recursive: true });

    const now = Date.UTC(2026, 11, 7, 12, 0, 0);
    fs.writeFileSync(
      path.join(codexHome, "sessions", "2026", "12", "rollout-2026-12-07-001.jsonl"),
      JSON.stringify({
        timestamp: new Date(now - 60_000).toISOString(),
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: "pro",
            primary: { used_percent: 25, resets_at: Math.floor((now + 7200_000) / 1000) },
            secondary: { used_percent: 60, resets_at: Math.floor((now + 86400_000) / 1000) },
          },
        },
      }),
    );

    fs.writeFileSync(
      path.join(agyHome, "cache", "quota.json"),
      JSON.stringify({
        planType: "ultra",
        primary: { used_percent: 15, window_minutes: 300, resets_at: now + 3600_000 },
      }),
    );

    fs.writeFileSync(
      path.join(claudeHome, "settings.json"),
      JSON.stringify({ subscriptionType: "max" }),
    );

    const agyMeta = sniffAgyLocalQuotaMeta({ agyHome, now });
    assert.equal(agyMeta?.hasWindows, true);
    assert.equal(agyMeta?.snapshot.planType, "ultra");
    assert.equal(agyMeta?.snapshot.primary?.usedPercent, 15);

    const claudeMeta = sniffClaudeLocalQuotaMeta({ claudeHome, now });
    assert.equal(claudeMeta?.hasWindows, false);
    assert.equal(claudeMeta?.snapshot.planType, "max");

    const host = makeLocalHost(codexHome);
    const upserts = collectLocalSubscriptionQuotaUpserts(host, { codexHome, agyHome, claudeHome, now });
    assert.equal(upserts.length, 2); // codex + agy (both have real windows)

    const ledgerRows: UsageLedgerRecord[] = [
      {
        userId: "user-1",
        hostId: host.id,
        provider: "claude-code",
        sessionId: "claude:1",
        hostName: "Local Dev",
        workspacePath: "/repo",
        title: "Recent claude",
        model: "claude-sonnet-4-5",
        models: ["claude-sonnet-4-5"],
        parserVersion: 4,
        turnCount: 3,
        inputTokens: 80_000,
        cachedInputTokens: 20_000,
        cacheWriteTokens: 0,
        outputTokens: 10_000,
        reasoningTokens: 0,
        totalTokens: 90_000,
        nativeCostUsd: null,
        estimatedCostUsd: 0.4,
        costSource: "estimated",
        startedAt: now - 3600_000,
        lastActivityAt: now - 1800_000,
        sourceMtimeMs: now,
        sourceSize: 100,
        syncedAt: now,
      },
      {
        userId: "user-1",
        hostId: host.id,
        provider: "claude-code",
        sessionId: "claude:2",
        hostName: "Local Dev",
        workspacePath: "/repo",
        title: "Yesterday claude",
        model: "claude-sonnet-4-5",
        models: ["claude-sonnet-4-5"],
        parserVersion: 4,
        turnCount: 2,
        inputTokens: 100_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 20_000,
        reasoningTokens: 0,
        totalTokens: 120_000,
        nativeCostUsd: null,
        estimatedCostUsd: 0.5,
        costSource: "estimated",
        startedAt: now - 2 * 86_400_000,
        lastActivityAt: now - 2 * 86_400_000,
        sourceMtimeMs: now,
        sourceSize: 100,
        syncedAt: now,
      },
    ];

    const win = computeProviderWindowUsage(ledgerRows, "claude-code", now);
    assert.deepEqual(win, { tokens5h: 90_000, sessions5h: 1, tokens7d: 210_000, sessions7d: 2 });

    const enriched = enrichQuotasWithLocalSubscriptions({
      localHost: host,
      existingQuotas: [],
      ledgerRows,
      now,
      options: { codexHome, agyHome, claudeHome, now },
      bypassCache: true,
    });

    const codexQuota = enriched.quotas.find((q) => q.provider === "codex");
    assert.ok(codexQuota);
    assert.equal(codexQuota.primary?.remainingPercent, 75);
    assert.equal(codexQuota.secondary?.remainingPercent, 40);
    assert.equal(codexQuota.planType, "pro");
    assert.equal(codexQuota.detectionSource, "rollout-rate-limits");

    const claudeWindow = enriched.subscriptionWindows.find((w) => w.provider === "claude-code");
    assert.ok(claudeWindow);
    assert.equal(claudeWindow.planType, "max");
    assert.equal(claudeWindow.tokens5h, 90_000);
    assert.equal(claudeWindow.tokens7d, 210_000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    clearSubscriptionQuotaCache();
  }
});
