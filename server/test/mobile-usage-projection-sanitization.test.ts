import assert from "node:assert/strict";
import test from "node:test";
import { projectMobileUsageOverview } from "../src/mobile/usage/projection.js";
import type { UsageOverviewResponse } from "../src/usage/types.js";

const NOW = 1_800_000_000_000;

function ownerOverview(): UsageOverviewResponse {
  return {
    range: "7d",
    generatedAt: NOW,
    timezone: { offsetMinutes: 0, tzName: null },
    totals: {
      sessionsCount: 1,
      turnCount: 1,
      inputTokens: 1_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100,
      reasoningTokens: 0,
      totalTokens: 1_100,
      cacheHitRate: 0.5,
      nativeCostUsd: 0,
      estimatedCostUsd: 0,
      totalKnownCostUsd: 0,
      unpricedTokens: 0,
      unpricedSessions: 0,
      avgRpm: 0,
      avgTpm: 0,
    },
    daily: [],
    byModel: [
      {
        model: "gpt-5.2",
        provider: "codex",
        sessionsCount: 1,
        totalTokens: 1_100,
        inputTokens: 1_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100,
        reasoningTokens: 0,
        cacheHitRate: 0.5,
        nativeCostUsd: 0,
        estimatedCostUsd: 0,
        totalKnownCostUsd: 0,
        costSource: "unpriced",
      },
    ],
    byProvider: [
      {
        provider: "codex",
        billingMode: "api",
        sessionsCount: 1,
        totalTokens: 1_100,
        cacheHitRate: 0.5,
        nativeCostUsd: 0,
        estimatedCostUsd: 0,
        totalKnownCostUsd: 0,
        unpricedTokens: 0,
        unpricedSessions: 0,
      },
    ],
    byCost: {
      nativeUsd: 0,
      estimatedApiUsd: 0,
      estimatedSubscriptionUsd: 0,
      totalKnownUsd: 0,
      unpricedTokens: 0,
      unpricedSessions: 0,
    },
    quotas: [
      {
        source: "native-rate-limit",
        hostId: "host-1",
        hostName: "Studio PC",
        provider: "codex",
        limitId: "codex",
        limitName: "Codex",
        planType: "plus",
        primary: { usedPercent: 30, remainingPercent: 70, windowMinutes: 300, resetsAt: NOW },
        secondary: null,
        credits: null,
        spendControlReached: false,
        sampledAt: NOW,
      },
    ],
    subscriptionWindows: [],
    budgets: [
      {
        source: "user-budget",
        scope: "global",
        month: "2026-01",
        monthUtc: "2026-01",
        billingMode: "api",
        monthlyUsdLimit: null,
        monthlyTokenLimit: null,
        warnThresholdPercent: 80,
        usedUsd: 0,
        remainingUsd: null,
        usdUsedPercent: null,
        usedTokens: 0,
        remainingTokens: null,
        tokenUsedPercent: null,
        status: "unconfigured",
      },
    ],
    syncMeta: {
      lastSyncedAt: null,
      hostsSynced: 1,
      hostsTotal: 1,
      stale: true,
      pricingFetchedAt: null,
      pricingStale: true,
    },
  };
}

const UNSAFE_VARIANTS = [
  // Round 3 reviewer probes
  "/Users?x",
  "/etc#passwd",
  "/workspace#frag",
  "/workspace:secret",
  "/workspace%2Falice",
  "%2Fworkspace%2Falice",
  "%2FUsers%2Falice%2Fsecret",
  "C:Users\\alice",
  "C:foo.txt",
  "about:blank",
  "about:config",
  "vbscript:msgbox",
  "chrome:settings",
  "intent:#Intent;end",
  "view-source:foo",
  "..\\foo\\bar",
  // Prior email/URL/path/identity/control probes
  "<alice@example.com>",
  "[alice@example.com]",
  "{alice@example.com}",
  "“alice@example.com”",
  "联系人：alice@example.com",
  "（alice@example.com）",
  "x/foo@example.com",
  "dir\\foo@example.com",
  "x/@alice",
  "<@alice>",
  "alice@example.com",
  "alice@prod-host",
  "@alice",
  "fullwidth＠example.com",
  "mailto:alice@example.com",
  "mailto:alice",
  "ftp://files.example.invalid/a",
  "file:///workspace/secret",
  "ssh://alice:secret@prod-host",
  "wss://user:pass@example.invalid/socket",
  "git+ssh://alice@example.invalid/repo",
  "/workspace/alice/secret",
  "/projects/acme/private",
  "/app/private",
  "~/models/private",
  "~alice/private",
  "~alice\\private",
  "\\Users\\alice\\secret",
  "\\workspace\\alice\\secret",
  "\\\\prod-host\\share\\secret",
  "//host/share",
  "\\\\?\\C:\\Users\\alice\\secret",
  "C:\\Users\\alice\\secret",
  "control\u0007char",
  "word\u2060joiner",
  "word\u200djoiner",
  "zero\u200bwidth",
  "bidi\u202eoverride",
  // Self-built variants
  "qwen2.5-coder:32b",
  "localhost",
  "LOCALHOST",
  "my-localhost-host",
  "127.0.0.1",
  "192.168.1.1",
  "host:8080",
  "[2001:db8::1]",
  "::1",
  "..",
  "../foo",
  "x/../y",
  "x/./y",
  "x//y",
  "/openai/gpt",
  "openai//gpt",
  "x/workspace/alice",
  "x/Users/alice",
  "x/etc/passwd",
  "x/home/alice",
  "%2e%2e/foo",
  "openai/workspace",
  "openai/projects/model",
  "openai/app",
  "a|b",
  "a<b",
  "a>b",
  "a{b}",
  "a\"b",
  "a`b",
  "a=b",
  "a;b",
  "a$b",
  "a^b",
  "a*b",
  "a!b",
  "a[b]",
  "line\u2028separator",
  "para\u2029separator",
  "c1\u0085control",
  "soft\u00adhyphen",
  "lrm\u200emark",
  "lri\u2066isolate",
  "word\u206fjoiner",
  "bom\ufeffmark",
  "tab\tchar",
  "newline\nchar",
];

test("mobile usage projection falls back on every disallowed allowlist/structural text variant", () => {
  for (const variant of UNSAFE_VARIANTS) {
    const raw = ownerOverview();
    raw.quotas[0]!.hostName = variant;
    raw.quotas[0]!.limitName = variant;
    raw.quotas[0]!.planType = variant;
    raw.quotas[0]!.hostId = variant;
    raw.quotas[0]!.limitId = variant;
    raw.byModel[0]!.model = variant;
    const projected = projectMobileUsageOverview(raw);
    const quota = projected.quotas[0]!;
    const model = projected.byModel[0]!;
    assert.match(quota.hostId, /^host-[0-9a-f]{12}$/, variant);
    assert.match(quota.limitId, /^limit-[0-9a-f]{12}$/, variant);
    assert.equal(quota.hostName, "Host", variant);
    assert.equal(quota.limitName, null, variant);
    assert.equal(quota.planType, null, variant);
    assert.equal(model.model, "unknown", variant);
    assert.equal(JSON.stringify(projected).includes(variant), false, variant);
  }
});

test("mobile usage projection preserves allowlisted display/model samples and normalizes NFKC", () => {
  const positives: Array<readonly [string, string]> = [
    ["gpt-5.2", "gpt-5.2"],
    ["claude-sonnet-4-5", "claude-sonnet-4-5"],
    ["Studio PC", "Studio PC"],
    ["中文模型名", "中文模型名"],
    ["openai/gpt-4.1", "openai/gpt-4.1"],
    ["meta-llama/Llama-3.3", "meta-llama/Llama-3.3"],
    ["Team/Plus", "Team/Plus"],
    ["gateway.example.com", "gateway.example.com"],
    ["O'Brien Labs", "O'Brien Labs"],
    ["A & B", "A & B"],
    ["Model (Beta)", "Model (Beta)"],
    ["Ｓｔｕｄｉｏ ＰＣ", "Studio PC"],
    ["ｇｐｔ－５．２", "gpt-5.2"],
  ];
  for (const [input, expected] of positives) {
    const raw = ownerOverview();
    raw.quotas[0]!.hostName = input;
    raw.quotas[0]!.limitName = input;
    raw.quotas[0]!.planType = input;
    raw.byModel[0]!.model = input;
    const projected = projectMobileUsageOverview(raw);
    assert.equal(projected.quotas[0]?.hostName, expected, input);
    assert.equal(projected.quotas[0]?.limitName, expected, input);
    assert.equal(projected.quotas[0]?.planType, expected, input);
    assert.equal(projected.byModel[0]?.model, expected, input);
  }
});
