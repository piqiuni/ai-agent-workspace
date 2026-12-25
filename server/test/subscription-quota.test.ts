import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { HostRow } from "../src/db/hosts.js";
import type { UsageLedgerRecord } from "../src/usage/types.js";
import {
  agyGroupsToQuotaUpserts,
  clearSubscriptionQuotaCache,
  collectLocalSubscriptionQuotaUpserts,
  collectLocalSubscriptionQuotaUpsertsAsync,
  computeProviderWindowUsage,
  computeQuotaProjection,
  enrichQuotasWithLocalSubscriptions,
  parseAgyCliUsageJson,
  probeAgyCliSubscriptionQuota,
  sniffAgyLocalQuotaMeta,
  sniffClaudeLocalQuotaMeta,
  sniffCodexRolloutRateLimits,
} from "../src/usage/subscriptionQuota.js";
import { sniffCodexRolloutDetailsAsync } from "../src/usage/codexRolloutSniff.js";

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

test("parseAgyCliUsageJson and computeQuotaProjection accurately compute percentages, reset, and exhaustion", () => {
  const now = Date.UTC(2026, 11, 7, 16, 0, 0);
  const sampleJson = JSON.stringify({
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: 0.7143,
                reset_time: "2026-12-12T21:51:49Z",
              },
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: 0.842,
                reset_time: "2026-12-07T18:51:49Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                window: "weekly",
                remaining_fraction: 0.6875,
                reset_time: "2026-12-13T04:49:33Z",
              },
              {
                id: "3p-5h",
                window: "5h",
                remaining_fraction: 0.9774,
                reset_time: "2026-12-07T20:54:06Z",
              },
            ],
          },
          {
            name: "Resetting Group",
            buckets: [
              {
                id: "reset-5h",
                window: "5h",
                remaining_fraction: 0.1,
                reset_time: "2026-12-07T15:59:00Z",
              },
            ],
          },
        ],
      },
    },
  });

  const groups = parseAgyCliUsageJson(sampleJson, now);
  assert.equal(groups.length, 3);

  const gemini = groups[0]!;
  assert.equal(gemini.limitId, "agy-gemini");
  assert.equal(gemini.groupName, "Gemini");
  assert.equal(gemini.buckets.length, 2);
  assert.equal(gemini.buckets[0]?.label, "Weekly");
  assert.equal(gemini.buckets[0]?.usedPercent, 29);
  assert.equal(gemini.buckets[0]?.remainingPercent, 71);
  assert.equal(gemini.buckets[0]?.isResetting, false);
  assert.ok(
    gemini.buckets[0]?.projectedExhaustedAt !== null &&
      gemini.buckets[0]?.projectedExhaustedAt !== undefined &&
      gemini.buckets[0]!.projectedExhaustedAt < gemini.buckets[0]!.resetsAt!,
  );

  // Low usage in 5h (2% used <= 5% threshold) does not emit premature exhaustion prediction
  const claude5h = groups[1]!.buckets[1]!;
  assert.equal(claude5h.label, "5h");
  assert.equal(claude5h.usedPercent, 2);
  assert.equal(claude5h.projectedExhaustedAt, null);

  // Already past reset_time marks isResetting = true and clears projectedExhaustedAt
  const expired = groups[2]!.buckets[0]!;
  assert.equal(expired.isResetting, true);
  assert.equal(expired.projectedExhaustedAt, null);

  // Projection boundary check: elapsed <= 5% never emits projection
  const earlyElapsed = computeQuotaProjection({
    usedFraction: 0.4,
    remainingFraction: 0.6,
    windowMs: 5 * 3600_000,
    resetsAt: now + Math.round(4.9 * 3600_000),
    now,
  });
  assert.equal(earlyElapsed.projectedExhaustedAt, null);
});

test("probeAgyCliSubscriptionQuota uses 60s TTL cache, single-flight dedup, and safe fallback on errors", async () => {
  clearSubscriptionQuotaCache();
  try {
    let calls = 0;
    const payload = JSON.stringify({
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.5,
                  reset_time: "2026-12-07T18:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });
    const slowRunner = async (_bin: string, args: string[], timeoutMs: number) => {
      calls += 1;
      assert.deepEqual(args, ["usage", "--json"]);
      assert.equal(timeoutMs, 8000);
      await new Promise((r) => setTimeout(r, 25));
      return payload;
    };

    const t0 = Date.UTC(2026, 11, 7, 16, 0, 0);
    // Two concurrent probes coalesce into a single runner call
    const [a, b] = await Promise.all([
      probeAgyCliSubscriptionQuota({ binaryOverride: "fake-agy", now: t0, runner: slowRunner }),
      probeAgyCliSubscriptionQuota({ binaryOverride: "fake-agy", now: t0, runner: slowRunner }),
    ]);
    assert.equal(calls, 1);
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);

    // Subsequent call within 60s hits cache
    const cached = await probeAgyCliSubscriptionQuota({
      binaryOverride: "fake-agy",
      now: t0 + 30_000,
      runner: slowRunner,
    });
    assert.equal(calls, 1);
    assert.equal(cached[0]?.buckets[0]?.usedPercent, 50);

    // bypassCache skips cache
    await probeAgyCliSubscriptionQuota({
      binaryOverride: "fake-agy",
      now: t0 + 30_000,
      bypassCache: true,
      runner: slowRunner,
    });
    assert.equal(calls, 2);

    // Failing binary / invalid output returns [] safely without throwing
    clearSubscriptionQuotaCache();
    const failed = await probeAgyCliSubscriptionQuota({
      binaryOverride: "broken-agy",
      now: t0,
      runner: async () => {
        const err = new Error("spawn ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
    });
    assert.deepEqual(failed, []);
  } finally {
    clearSubscriptionQuotaCache();
  }
});

test("Codex null rate_limits marks noQuotaReason=api-key-direct and AGY CLI groups sort codex -> claude-code -> agy", () => {
  const root = makeTempDir("sub-api-key-");
  try {
    const codexHome = path.join(root, "codex");
    const sessDir = path.join(codexHome, "sessions", "2026", "12", "07");
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessDir, "rollout-direct.jsonl"),
      JSON.stringify({
        timestamp: "2026-12-07T15:30:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: null,
        },
      }),
    );

    const host = makeLocalHost(codexHome);
    const now = Date.UTC(2026, 11, 7, 16, 0, 0);
    const agyGroups = parseAgyCliUsageJson(
      JSON.stringify({
        command: {
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-weekly",
                    window: "weekly",
                    remaining_fraction: 0.72,
                    reset_time: "2026-12-12T21:51:49Z",
                  },
                ],
              },
            ],
          },
        },
      }),
      now,
    );
    const agyUpserts = agyGroupsToQuotaUpserts(host.id, agyGroups);
    assert.equal(agyUpserts.length, 1);

    const enriched = enrichQuotasWithLocalSubscriptions({
      localHost: host,
      existingQuotas: [],
      ledgerRows: [],
      now,
      options: { codexHome, agyHome: path.join(root, "empty-agy"), claudeHome: path.join(root, "empty-claude"), now },
      bypassCache: true,
      agyCliGroups: agyGroups,
    });

    const codexWin = enriched.subscriptionWindows.find((w) => w.provider === "codex");
    assert.ok(codexWin);
    assert.equal(codexWin.noQuotaReason, "api-key-direct");
    assert.equal(codexWin.primary, null);
    assert.equal(codexWin.secondary, null);

    const agyQuota = enriched.quotas.find((q) => q.provider === "agy");
    assert.ok(agyQuota);
    assert.equal(agyQuota.detectionSource, "agy-cli");
    assert.equal(agyQuota.limitId, "agy-gemini");
    assert.equal(agyQuota.buckets?.[0]?.usedPercent, 28);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    clearSubscriptionQuotaCache();
  }
});

test("async rollout sniff keeps the event loop responsive on a large directory and surfaces timeouts", async () => {
  const root = makeTempDir("codex-quota-large-");
  try {
    const sessDir = path.join(root, "sessions", "2026", "12", "21");
    fs.mkdirSync(sessDir, { recursive: true });
    const old = new Date("2026-12-21T00:00:00.000Z");
    for (let index = 0; index < 600; index += 1) {
      const file = path.join(sessDir, `rollout-2026-12-21-${String(index).padStart(4, "0")}.jsonl`);
      fs.writeFileSync(
        file,
        JSON.stringify({
          timestamp: "2026-12-21T00:00:00.000Z",
          payload: { rate_limits: null },
        }),
      );
      fs.utimesSync(file, old, old);
    }
    const newest = path.join(sessDir, "rollout-2026-12-21-newest.jsonl");
    const reset = Math.floor(Date.UTC(2026, 11, 21, 12, 0, 0) / 1000);
    fs.writeFileSync(
      newest,
      JSON.stringify({
        timestamp: "2026-12-21T08:00:00.000Z",
        payload: {
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 37, window_minutes: 300, resets_at: reset },
          },
        },
      }),
    );
    const latest = new Date("2026-12-21T09:00:00.000Z");
    fs.utimesSync(newest, latest, latest);

    let heartbeats = 0;
    const heartbeat = setInterval(() => {
      heartbeats += 1;
    }, 2);
    const details = await sniffCodexRolloutDetailsAsync({
      codexHome: root,
      maxFiles: 25,
      timeoutMs: 5_000,
      yieldEvery: 16,
    });
    clearInterval(heartbeat);

    assert.equal(details.timedOut, false);
    assert.equal(details.snapshot?.primary?.usedPercent, 37);
    assert.ok(details.entriesScanned >= 600);
    assert.ok(heartbeats > 0, "the event loop should tick while the large directory is scanned");

    const timedOut = await sniffCodexRolloutDetailsAsync({
      codexHome: root,
      maxFiles: 25,
      timeoutMs: 1,
      yieldEvery: 1,
    });
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.snapshot, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    clearSubscriptionQuotaCache();
  }
});

test("local quota sniff uses cache hits, cold start, and stale-while-revalidate refresh", async () => {
  const root = makeTempDir("codex-quota-cache-");
  const host = makeLocalHost(root);
  clearSubscriptionQuotaCache();
  try {
    const sessDir = path.join(root, "sessions", "2026", "12", "21");
    fs.mkdirSync(sessDir, { recursive: true });
    const file = path.join(sessDir, "rollout-2026-12-21-cache.jsonl");
    const reset = Math.floor(Date.UTC(2026, 11, 21, 12, 0, 0) / 1000);
    const writeSample = (usedPercent: number) =>
      fs.writeFileSync(
        file,
        JSON.stringify({
          timestamp: "2026-12-21T08:00:00.000Z",
          payload: {
            rate_limits: {
              limit_id: "codex",
              primary: { used_percent: usedPercent, window_minutes: 300, resets_at: reset },
            },
          },
        }),
      );
    writeSample(25);
    const t0 = Date.UTC(2026, 11, 21, 9, 0, 0);
    const first = await collectLocalSubscriptionQuotaUpsertsAsync(host, {
      codexHome: root,
      agyHome: path.join(root, "none-agy"),
      claudeHome: path.join(root, "none-claude"),
      now: t0,
      waitMs: 2_000,
    });
    assert.equal(first.find((item) => item.provider === "codex")?.snapshot.primary?.usedPercent, 25);

    writeSample(75);
    const later = new Date("2026-12-21T10:00:00.000Z");
    fs.utimesSync(file, later, later);
    const hit = await collectLocalSubscriptionQuotaUpsertsAsync(host, {
      codexHome: root,
      agyHome: path.join(root, "none-agy"),
      claudeHome: path.join(root, "none-claude"),
      now: t0 + 1_000,
    });
    assert.equal(hit.find((item) => item.provider === "codex")?.snapshot.primary?.usedPercent, 25);

    const stale = await collectLocalSubscriptionQuotaUpsertsAsync(host, {
      codexHome: root,
      agyHome: path.join(root, "none-agy"),
      claudeHome: path.join(root, "none-claude"),
      now: t0 + 31_000,
      allowStale: true,
    });
    assert.equal(stale.find((item) => item.provider === "codex")?.snapshot.primary?.usedPercent, 25);

    let refreshed = 25;
    for (let attempt = 0; attempt < 50 && refreshed !== 75; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const current = await collectLocalSubscriptionQuotaUpsertsAsync(host, {
        codexHome: root,
        agyHome: path.join(root, "none-agy"),
        claudeHome: path.join(root, "none-claude"),
        now: t0 + 31_100,
        allowStale: true,
      });
      refreshed = current.find((item) => item.provider === "codex")?.snapshot.primary?.usedPercent ?? 0;
    }
    assert.equal(refreshed, 75);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    clearSubscriptionQuotaCache();
  }
});

test("AGY CLI stale-while-revalidate returns immediately even when a fixture ignores its timeout", async () => {
  clearSubscriptionQuotaCache();
  try {
    const payload = JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.4,
                  reset_time: "2026-12-21T18:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });
    let release!: (value: string) => void;
    let calls = 0;
    const runner = () => {
      calls += 1;
      return new Promise<string>((resolve) => {
        release = resolve;
      });
    };
    const t0 = Date.UTC(2026, 11, 21, 16, 0, 0);
    const started = Date.now();
    const immediate = await probeAgyCliSubscriptionQuota({
      binaryOverride: "fake-slow-agy",
      now: t0,
      runner,
      staleWhileRevalidate: true,
      waitMs: 20,
    });
    assert.deepEqual(immediate, []);
    assert.ok(Date.now() - started < 250, "a pending CLI probe must not block its caller");

    release(payload);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const cached = await probeAgyCliSubscriptionQuota({
      binaryOverride: "fake-slow-agy",
      now: t0 + 1_000,
      runner,
    });
    assert.equal(calls, 1);
    assert.equal(cached[0]?.buckets[0]?.usedPercent, 60);
  } finally {
    clearSubscriptionQuotaCache();
  }
});

test("#587 probeAgyCliSubscriptionQuota passes --no-server when homeOverride is set", async () => {
  clearSubscriptionQuotaCache();
  try {
    const invocations: Array<{ args: string[]; home?: string }> = [];
    const payload = JSON.stringify({
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.8,
                  reset_time: "2026-12-25T18:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });
    const runner = async (_bin: string, args: string[], _timeoutMs: number, env?: NodeJS.ProcessEnv) => {
      invocations.push({ args, home: env?.HOME });
      return payload;
    };

    const t0 = Date.UTC(2026, 11, 25, 15, 0, 0);
    await probeAgyCliSubscriptionQuota({
      binaryOverride: "fake-agy",
      now: t0,
      bypassCache: true,
      runner,
    });
    await probeAgyCliSubscriptionQuota({
      binaryOverride: "fake-agy",
      homeOverride: "/tmp/isolated-agy-home",
      now: t0,
      bypassCache: true,
      runner,
    });

    assert.deepEqual(invocations[0]?.args, ["usage", "--json"]);
    assert.deepEqual(invocations[1]?.args, ["--no-server", "usage", "--json"]);
    assert.equal(invocations[1]?.home, "/tmp/isolated-agy-home");
  } finally {
    clearSubscriptionQuotaCache();
  }
});
