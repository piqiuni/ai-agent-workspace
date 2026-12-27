import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-usage-collectors-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "usage-collectors-test-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { initializeSchema } = await import("../src/db/schema.js");
const { scanRollout, parseCodexRateLimits } = await import("../src/rollout.js");
const { parseClaudeTranscript } = await import("../src/claude/transcript.js");
const { extractClaudeUsageFromText } = await import("../src/claude/usage.js");
const {
  collectAcpUsageForHost,
  collectDelegationUsage,
  collectLocalAgyUsage,
  collectLocalClaudeUsage,
  collectLocalCodexUsage,
  findLocalAgyLiveDetail,
  PARSER_VERSION,
  resolveLocalAgyBrainDir,
} = await import("../src/usage/collectorLocal.js");
const {
  collectRemoteSshUsage,
  REMOTE_USAGE_SYNC_SCRIPT,
} = await import("../src/usage/collectorRemote.js");
const {
  getHostSessionCursors,
  listLedgerRowsForUser,
  listQuotaSnapshotsForUser,
  upsertUsageLedgerAndQuotas,
} = await import("../src/usage/store.js");

const user = dbMod.createUser({
  id: "user-collectors",
  username: "collectors-user",
  passwordHash: authMod.hashPassword("secret-pass-123"),
  role: "member",
});

test("4 usage tables exist and initializeSchema is idempotent", () => {
  initializeSchema(dbMod.db);
  initializeSchema(dbMod.db);
  const rows = dbMod.db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
         'session_usage_ledger',
         'usage_daily_buckets',
         'provider_quota_snapshots',
         'usage_user_settings'
       ) ORDER BY name`,
    )
    .all() as Array<{ name: string }>;
  assert.deepEqual(
    rows.map((r) => r.name),
    [
      "provider_quota_snapshots",
      "session_usage_ledger",
      "usage_daily_buckets",
      "usage_user_settings",
    ],
  );
});

test("Codex rollout extracts 6 token breakdown fields, model, and rate_limits including without info", () => {
  const rolloutText = [
    JSON.stringify({
      timestamp: "2026-12-05T08:00:00.000Z",
      type: "session_meta",
      payload: { id: "codex-sess-1", cwd: "/Users/alice/dev/repo", model: "gpt-5-codex" },
    }),
    JSON.stringify({
      timestamp: "2026-12-05T08:00:05.000Z",
      type: "turn_context",
      payload: { model: "gpt-5.2" },
    }),
    JSON.stringify({
      timestamp: "2026-12-05T08:01:00.000Z",
      type: "event_msg",
      ordinal: 3,
      payload: {
        type: "token_count",
        info: {
          model_context_window: 272_000,
          last_token_usage: { input_tokens: 12_000 },
          total_token_usage: {
            input_tokens: 50_000,
            cached_input_tokens: 30_000,
            cache_write_input_tokens: 0,
            output_tokens: 4_000,
            reasoning_output_tokens: 1_500,
            total_tokens: 54_000,
          },
        },
        rate_limits: {
          limit_id: "codex",
          limit_name: "Codex Primary",
          plan_type: "pro",
          primary: { used_percent: 42.5, window_minutes: 300, resets_at: 1_765_000_000 },
          secondary: { used_percent: 18, window_minutes: 10080, resets_at: 1_765_500_000_000 },
          credits: { has_credits: true, unlimited: false, balance: "19.75" },
          spend_control_reached: false,
        },
      },
    }),
  ].join("\n");

  const snap = scanRollout(rolloutText, "host-1", "/repo");
  assert.ok(snap.usage);
  assert.equal(snap.usage.used, 12_000);
  assert.equal(snap.usage.size, 272_000);
  assert.equal(snap.usage.inputTokens, 50_000);
  assert.equal(snap.usage.cachedInputTokens, 30_000);
  assert.equal(snap.usage.cacheWriteTokens, 0);
  assert.equal(snap.usage.outputTokens, 4_000);
  assert.equal(snap.usage.reasoningTokens, 1_500);
  assert.equal(snap.usage.totalTokens, 54_000);
  assert.equal(snap.usage.model, "gpt-5.2");
  assert.ok(snap.usage.rateLimits);
  assert.equal(snap.usage.rateLimits.planType, "pro");
  assert.equal(snap.usage.rateLimits.primary?.usedPercent, 42.5);
  assert.equal(snap.usage.rateLimits.primary?.resetsAt, 1_765_000_000_000);
  assert.equal(snap.usage.rateLimits.secondary?.resetsAt, 1_765_500_000_000);
  assert.equal(snap.usage.rateLimits.credits?.balance, 19.75);
  assert.equal(snap.usage.rateLimits.spendControlReached, false);

  // rate_limits without info must still be extracted
  const rateLimitOnlyText = JSON.stringify({
    timestamp: "2026-12-05T08:05:00.000Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: {
        limit_id: "codex-plus",
        plan_type: "plus",
        primary: { used_percent: 88, window_minutes: 300, resets_at: 1_765_010_000 },
      },
    },
  });
  const rlOnly = scanRollout(rateLimitOnlyText, "host-1", null);
  assert.ok(rlOnly.usage?.rateLimits);
  assert.equal(rlOnly.usage.rateLimits.limitId, "codex-plus");
  assert.equal(rlOnly.usage.rateLimits.primary?.usedPercent, 88);
  assert.equal(parseCodexRateLimits({}, null), null);
});

test("Claude transcript deduplicates streaming chunks by message.id and attaches SessionUsage", () => {
  const jsonl = [
    JSON.stringify({
      type: "user",
      uuid: "u-1",
      timestamp: "2026-12-05T09:00:00.000Z",
      cwd: "C:\\Users\\alice\\work\\secret-project",
      slug: "Claude Usage Test",
      message: { role: "user", content: [{ type: "text", text: "Hello Claude" }] },
    }),
    // Streaming chunk 1 of msg_01 (intermediate usage)
    JSON.stringify({
      type: "assistant",
      uuid: "a-1a",
      requestId: "req-1",
      timestamp: "2026-12-05T09:00:02.000Z",
      message: {
        id: "msg_01",
        role: "assistant",
        model: "claude-sonnet-4-5-20250929",
        content: [{ type: "text", text: "Working..." }],
        usage: {
          input_tokens: 1_000,
          cache_creation_input_tokens: 500,
          cache_read_input_tokens: 2_000,
          output_tokens: 50,
        },
      },
    }),
    // Streaming chunk 2 of msg_01 (final usage supersedes chunk 1!)
    JSON.stringify({
      type: "assistant",
      uuid: "a-1b",
      requestId: "req-1",
      timestamp: "2026-12-05T09:00:05.000Z",
      message: {
        id: "msg_01",
        role: "assistant",
        model: "claude-sonnet-4-5-20250929",
        content: [{ type: "text", text: "Done!" }],
        usage: {
          input_tokens: 1_000,
          cache_creation_input_tokens: 500,
          cache_read_input_tokens: 2_000,
          output_tokens: 300,
        },
      },
    }),
    // Second message deduplicated by requestId fallback
    JSON.stringify({
      type: "assistant",
      uuid: "a-2",
      requestId: "req-2",
      timestamp: "2026-12-05T09:01:00.000Z",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5-20250929",
        content: [{ type: "text", text: "Second answer" }],
        usage: {
          input_tokens: 400,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 3_000,
          output_tokens: 200,
        },
      },
    }),
  ].join("\n");

  const extracted = extractClaudeUsageFromText(jsonl);
  assert.equal(extracted.inputTokens, 1_400);
  assert.equal(extracted.cacheWriteTokens, 500);
  assert.equal(extracted.cachedInputTokens, 5_000);
  assert.equal(extracted.outputTokens, 500);
  assert.equal(extracted.reasoningTokens, 0);
  assert.equal(extracted.totalTokens, 7_400);
  assert.equal(extracted.model, "claude-sonnet-4-5-20250929");

  const parsed = parseClaudeTranscript(jsonl, "sess-claude-1", Date.now(), 20);
  assert.ok(parsed.usage);
  assert.equal(parsed.usage.totalTokens, 7_400);
  assert.equal(parsed.usage.inputTokens, 1_400);
  assert.equal(parsed.usage.cachedInputTokens, 5_000);
  assert.equal(parsed.usage.cacheWriteTokens, 500);
  assert.equal(parsed.usage.outputTokens, 500);
  assert.equal(parsed.usage.model, "claude-sonnet-4-5-20250929");
  assert.equal(parsed.session.model, "claude-sonnet-4-5-20250929");
});

test("Local Codex & Claude collectors skip unchanged files by mtime/size and re-scan on modification", () => {
  const codexHome = path.join(tempRoot, "codex-home");
  const claudeHome = path.join(tempRoot, "claude-home");
  const codexDayDir = path.join(codexHome, "sessions", "2026", "12", "05");
  const claudeProjDir = path.join(claudeHome, "projects", "demo-proj");
  fs.mkdirSync(codexDayDir, { recursive: true });
  fs.mkdirSync(claudeProjDir, { recursive: true });

  const sessionUuid = "019b1111-2222-7333-8444-555566667777";
  const codexFile = path.join(codexDayDir, `rollout-2026-12-05T08-00-00-${sessionUuid}.jsonl`);
  fs.writeFileSync(
    codexFile,
    [
      JSON.stringify({
        timestamp: "2026-12-05T08:00:00.000Z",
        type: "session_meta",
        payload: { id: sessionUuid, cwd: "/Users/alice/projects/alpha-app", model: "gpt-5" },
      }),
      JSON.stringify({
        timestamp: "2026-12-05T08:01:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 4_000,
              output_tokens: 1_000,
              reasoning_output_tokens: 200,
              total_tokens: 11_000,
            },
          },
          rate_limits: {
            limit_id: "codex",
            plan_type: "plus",
            primary: { used_percent: 25, window_minutes: 300, resets_at: 1_765_020_000 },
          },
        },
      }),
    ].join("\n") + "\n",
  );

  const claudeFile = path.join(claudeProjDir, "claude-local-1.jsonl");
  fs.writeFileSync(
    claudeFile,
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-05T08:02:00.000Z",
      cwd: "C:\\Users\\alice\\projects\\beta-app",
      message: {
        id: "msg_local_1",
        role: "assistant",
        model: "claude-sonnet-4-5",
        usage: {
          input_tokens: 2_000,
          cache_read_input_tokens: 8_000,
          cache_creation_input_tokens: 1_000,
          output_tokens: 500,
        },
      },
    }) + "\n",
  );

  const host = dbMod.insertHost(user.id, "host-local-scan", {
    name: "Local Dev",
    kind: "local",
    codexHome,
    claudeHome,
    enabled: true,
  });

  // Pass 1: cold scan ingests both
  const codex1 = collectLocalCodexUsage(host, {});
  const claude1 = collectLocalClaudeUsage(host, {});
  assert.equal(codex1.sessions.length, 1);
  assert.equal(codex1.quotas.length, 1);
  assert.equal(codex1.sessions[0]?.workspacePath, "alpha-app");
  assert.equal(claude1.sessions.length, 1);
  assert.equal(claude1.sessions[0]?.workspacePath, "beta-app");

  upsertUsageLedgerAndQuotas(
    user.id,
    [...codex1.sessions, ...claude1.sessions],
    codex1.quotas,
    Date.parse("2026-12-05T08:05:00.000Z"),
  );

  // Pass 2: unchanged files skipped via cursor
  const codexCursors = getHostSessionCursors(user.id, host.id, "codex");
  const claudeCursors = getHostSessionCursors(user.id, host.id, "claude-code");
  const codex2 = collectLocalCodexUsage(host, codexCursors);
  const claude2 = collectLocalClaudeUsage(host, claudeCursors);
  assert.equal(codex2.sessions.length, 0);
  assert.equal(codex2.skippedUnchanged, 1);
  assert.equal(claude2.sessions.length, 0);
  assert.equal(claude2.skippedUnchanged, 1);

  // Pass 3: append new token_count -> file re-scanned
  fs.appendFileSync(
    codexFile,
    JSON.stringify({
      timestamp: "2026-12-05T08:10:00.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 20_000,
            cached_input_tokens: 10_000,
            output_tokens: 2_000,
            total_tokens: 22_000,
          },
        },
      },
    }) + "\n",
  );
  const codex3 = collectLocalCodexUsage(host, codexCursors);
  assert.equal(codex3.sessions.length, 1);
  assert.equal(codex3.sessions[0]?.totalTokens, 22_000);
});

test("ACP native USD cost and Delegation tokens collect without double counting", () => {
  const host = dbMod.insertHost(user.id, "host-acp-del", {
    name: "ACP Host",
    kind: "local",
    enabled: true,
  });

  const fakeAcpSessions = [
    {
      userId: user.id,
      hostId: host.id,
      hostName: host.config.name,
      acpSessionId: "acp-native-1",
      canonicalId: "agy:acp-native-1",
      cwd: "/home/dev/my-service",
      title: "ACP Native Cost Session",
      status: "idle",
      createdAt: Date.parse("2026-12-05T07:00:00.000Z"),
      updatedAt: Date.parse("2026-12-05T07:05:00.000Z"),
      turns: [{ id: "t1" }],
      currentTurnId: null,
      usage: {
        used: 15_000,
        size: 1_000_000,
        cost: { amount: 0.42, currency: "USD" },
        steps: 3,
        updatedAt: Date.parse("2026-12-05T07:05:00.000Z"),
      },
      configOptions: [{ id: "model", name: "Model", description: null, category: "model", type: "select", currentValue: "gemini-2.5-pro", options: null }],
      availableCommands: [],
      pendingPermissions: new Map(),
      listeners: new Set(),
      adapter: {} as never,
      turnCounter: 1,
      toolCallIds: new Set(),
      error: null,
    },
  ];

  const acpUpserts = collectAcpUsageForHost(user.id, host, fakeAcpSessions as never);
  assert.equal(acpUpserts.length, 1);
  assert.equal(acpUpserts[0]?.nativeCostUsd, 0.42);
  assert.equal(acpUpserts[0]?.workspacePath, "my-service");

  // Seed a delegation review controller + runtime runs (one overlapping with known Codex session, one standalone)
  const reviewId = `rev-${crypto.randomUUID().slice(0, 8)}`;
  const now = Date.parse("2026-12-05T07:30:00.000Z");
  dbMod.db
    .prepare(
      `INSERT INTO delegation_reviews (id, user_id, max_rounds, status, plan_ids, created_at, updated_at)
       VALUES (?, ?, 3, 'confirmed', '[]', ?, ?)`,
    )
    .run(reviewId, user.id, now, now);
  dbMod.db
    .prepare(
      `INSERT INTO delegation_review_controllers
         (review_id, user_id, state, revision, current_round, completed_rounds, dispatches_used, tokens_used, budget_json, active_execution_ids_json, created_at, updated_at)
       VALUES (?, ?, 'completed', 1, 2, 2, 2, 9500, '{}', '["exec-covered"]', ?, ?)`,
    )
    .run(reviewId, user.id, now, now);

  // Create an agent + workspace + delegation plan for runtime runs FK
  dbMod.insertAgent(user.id, "agent-del-1", "Delegation Agent", "hash-del-1");
  const ws = dbMod.insertWorkspace({
    id: "ws-del-1",
    userId: user.id,
    projectId: null,
    hostId: host.id,
    cwd: "/home/dev/repo",
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  dbMod.db
    .prepare(
      `INSERT INTO delegations
         (id, user_id, source_agent_id, target_provider, target_host_id, target_workspace_id,
          target_workspace_root, task_prompt, permission, acceptance_commands, status,
          timeout_seconds, expires_at, created_at, updated_at)
       VALUES ('del-plan-1', ?, 'agent-del-1', 'codex', ?, ?, '/home/dev/repo', 'Test goal',
               'workspace', '[]', 'planned', 600, ?, ?, ?)`,
    )
    .run(user.id, host.id, ws.id, now + 600_000, now, now);

  // Run 1: already covered by review controller -> should be skipped
  dbMod.db
    .prepare(
      `INSERT INTO delegation_runtime_runs (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id, state, result_json, created_at, updated_at)
       VALUES ('exec-covered', ?, 'del-plan-1', 'codex', ?, ?, 'succeeded', '{"tokensUsed":3000}', ?, ?)`,
    )
    .run(user.id, host.id, ws.id, now, now);
  // Run 2: overlaps already-scanned Codex session -> should be skipped
  dbMod.db
    .prepare(
      `INSERT INTO delegation_runtime_runs (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id, state, native_run_id, result_json, created_at, updated_at)
       VALUES ('exec-dup-codex', ?, 'del-plan-1', 'codex', ?, ?, 'succeeded', 'already-scanned-codex', '{"tokensUsed":4000}', ?, ?)`,
    )
    .run(user.id, host.id, ws.id, now, now);
  // Run 3: standalone delegation run -> should be collected
  dbMod.db
    .prepare(
      `INSERT INTO delegation_runtime_runs (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id, state, result_json, created_at, updated_at)
       VALUES ('exec-standalone', ?, 'del-plan-1', 'codex', ?, ?, 'succeeded', '{"tokensUsed":6200,"model":"gpt-5-mini"}', ?, ?)`,
    )
    .run(user.id, host.id, ws.id, now, now);

  const delegationUpserts = collectDelegationUsage(
    user.id,
    new Map([[host.id, host]]),
    new Set(["already-scanned-codex"]),
  );
  const ids = delegationUpserts.map((u) => u.sessionId).sort();
  assert.deepEqual(ids, [`delegation:exec-standalone`, `delegation:${reviewId}`].sort());

  upsertUsageLedgerAndQuotas(user.id, [...acpUpserts, ...delegationUpserts], [], now);
  const acpRows = listLedgerRowsForUser(user.id, { hostId: host.id, provider: "agy" });
  assert.equal(acpRows.length, 1);
  assert.equal(acpRows[0]?.costSource, "native");
  assert.equal(acpRows[0]?.nativeCostUsd, 0.42);
  assert.equal(acpRows[0]?.estimatedCostUsd, null);
});

test("Remote SSH collector sends stdin cursors, handles timeouts/warnings, and Python script runs cleanly", async () => {
  const sshHost = dbMod.insertHost(user.id, "host-ssh-remote", {
    name: "Remote GPU Box",
    kind: "ssh",
    sshTarget: "dev@gpu.example.invalid",
    codexHome: "~/.codex",
    claudeHome: "~/.claude",
    enabled: true,
  });

  // 1. Mock runner verifies cursor stdin payload and parses compact summary + quotas
  let capturedStdin = "";
  const okResult = await collectRemoteSshUsage(
    sshHost,
    { "old-codex": [1000, 500] },
    { "claude:old-c": [2000, 600] },
    async (_cfg, _cmd, stdin) => {
      capturedStdin = stdin;
      return {
        ok: true,
        code: 0,
        timedOut: false,
        stderr: "",
        stdout: JSON.stringify({
          sessions: [
            {
              provider: "codex",
              sessionId: "remote-sess-1",
              title: "Train model at /home/secret/private.db with sk-ant-1234567890abcdef",
              workspaceLabel: "ml-trainer",
              model: "gpt-5.2",
              turnCount: 4,
              inputTokens: 80_000,
              cachedInputTokens: 60_000,
              cacheWriteTokens: 0,
              outputTokens: 5_000,
              reasoningTokens: 1_000,
              totalTokens: 85_000,
              startedAt: 1_765_000_000_000,
              lastActivityAt: 1_765_001_000_000,
              sourceMtimeMs: 1_765_001_000_000,
              sourceSize: 4096,
            },
          ],
          quotas: [
            {
              raw: {
                limit_id: "codex",
                plan_type: "team",
                primary: { used_percent: 60, window_minutes: 300, resets_at: 1_765_050_000 },
              },
              sampledAt: 1_765_001_000_000,
            },
          ],
          skippedUnchanged: 2,
          partial: false,
        }),
      };
    },
  );
  const b64Match = capturedStdin.match(/_EMBEDDED_PAYLOAD_B64\s*=\s*"([^"]+)"/);
  assert.ok(b64Match?.[1], "expected embedded base64 cursor payload in stdin script");
  const decodedCursors = JSON.parse(Buffer.from(b64Match[1], "base64").toString("utf8"));
  assert.deepEqual(decodedCursors, {
    codex: { "old-codex": [1000, 500] },
    claude: { "claude:old-c": [2000, 600] },
    agy: {},
  });
  assert.equal(okResult.sessions.length, 1);
  assert.equal(okResult.quotas.length, 1);
  assert.equal(okResult.skippedUnchanged, 2);
  assert.equal(okResult.sessions[0]?.title.includes("/home/secret"), false);
  assert.equal(okResult.sessions[0]?.title.includes("sk-ant-1234567890abcdef"), false);

  // 2. Timeout produces sanitized warning without leaking host paths
  const timeoutResult = await collectRemoteSshUsage(sshHost, {}, {}, async () => ({
    ok: false,
    code: null,
    timedOut: true,
    stdout: "",
    stderr: "ssh failed at /home/user/.ssh/id_ed25519",
  }));
  assert.equal(timeoutResult.warnings.length, 1);
  assert.equal(timeoutResult.warnings[0]?.code, "timeout");
  assert.equal(timeoutResult.warnings[0]?.message.includes("/home/user"), false);

  // 3. Direct Python execution check when python3/python is available locally
  const pyBin = ["python3", "python"].find((bin) => {
    const check = spawnSync(bin, ["--version"], { encoding: "utf8" });
    return check.status === 0 && /Python 3\./i.test(`${check.stdout}${check.stderr}`);
  });
  if (pyBin) {
    const pyCodex = path.join(tempRoot, "py-codex");
    const pyClaude = path.join(tempRoot, "py-claude");
    const pyAgy = path.join(tempRoot, "py-agy");
    fs.mkdirSync(path.join(pyCodex, "sessions"), { recursive: true });
    fs.mkdirSync(path.join(pyClaude, "projects", "p1"), { recursive: true });
    fs.mkdirSync(pyAgy, { recursive: true });
    const pyRollout = path.join(pyCodex, "sessions", "rollout-2026-12-05-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl");
    fs.writeFileSync(
      pyRollout,
      JSON.stringify({
        timestamp: "2026-12-05T08:00:00.000Z",
        type: "session_meta",
        payload: { id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", cwd: "/var/work/py-repo", model: "gpt-5" },
      }) +
        "\n" +
        JSON.stringify({
          timestamp: "2026-12-05T08:01:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 1200, cached_input_tokens: 200, output_tokens: 300, total_tokens: 1500 } },
          },
        }) +
        "\n",
    );
    const run1 = spawnSync(pyBin, ["-c", REMOTE_USAGE_SYNC_SCRIPT, pyCodex, pyClaude, pyAgy], {
      input: JSON.stringify({ codex: {}, claude: {}, agy: {} }),
      encoding: "utf8",
    });
    assert.equal(run1.status, 0, run1.stderr);
    const parsed1 = JSON.parse(run1.stdout) as {
      sessions: Array<{ sessionId: string; workspaceLabel: string; sourceMtimeMs: number; sourceSize: number }>;
      skippedUnchanged: number;
    };
    assert.equal(parsed1.sessions.length, 1);
    assert.equal(parsed1.sessions[0]?.workspaceLabel, "py-repo");
    assert.equal(run1.stdout.includes("/var/work/py-repo"), false);

    // Second run with returned cursor skips file
    const s = parsed1.sessions[0]!;
    const run2 = spawnSync(pyBin, ["-c", REMOTE_USAGE_SYNC_SCRIPT, pyCodex, pyClaude, pyAgy], {
      input: JSON.stringify({ codex: { [s.sessionId]: [s.sourceMtimeMs, s.sourceSize] }, claude: {}, agy: {} }),
      encoding: "utf8",
    });
    assert.equal(run2.status, 0, run2.stderr);
    const parsed2 = JSON.parse(run2.stdout) as { sessions: unknown[]; skippedUnchanged: number };
    assert.equal(parsed2.sessions.length, 0);
    assert.equal(parsed2.skippedUnchanged, 1);
  }

  // Quota monotonic guard: older snapshot must not overwrite newer snapshot
  upsertUsageLedgerAndQuotas(user.id, [], okResult.quotas, 1_765_001_000_000);
  upsertUsageLedgerAndQuotas(
    user.id,
    [],
    [
      {
        hostId: sshHost.id,
        provider: "codex",
        sampledAt: 1_764_000_000_000,
        snapshot: {
          limitId: "codex",
          limitName: null,
          planType: "free",
          primary: { usedPercent: 1, windowMinutes: 300, resetsAt: null },
          secondary: null,
          credits: null,
          spendControlReached: null,
          sampledAt: 1_764_000_000_000,
        },
      },
    ],
    1_765_002_000_000,
  );
  const snaps = listQuotaSnapshotsForUser(user.id, { hostId: sshHost.id });
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0]?.planType, "team");
  assert.equal(snaps[0]?.primaryUsedPercent, 60);
});

test("Codex streaming collector handles >1 MiB rollouts: captures mid-file model, real turnCount, duration, and XML-filtered title", () => {
  const bigCodexHome = path.join(tempRoot, "codex-big-stream");
  const dayDir = path.join(bigCodexHome, "sessions", "2026", "12", "05");
  fs.mkdirSync(dayDir, { recursive: true });

  const sessionUuid = "019c1111-aaaa-7bbb-8ccc-999988887777";
  const bigFile = path.join(dayDir, `rollout-2026-12-05T09-00-00-${sessionUuid}.jsonl`);
  const fillerText = "x".repeat(4096);
  const lines: string[] = [
    JSON.stringify({
      timestamp: "2026-12-05T09:00:00.000Z",
      type: "session_meta",
      payload: { id: sessionUuid, cwd: "/Users/alice/projects/big-codex-app" },
    }),
    // Harness / system XML messages that MUST NOT become the title
    JSON.stringify({
      timestamp: "2026-12-05T09:00:01.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: "<CONTEXT_SUMMARY>internal summary</CONTEXT_SUMMARY>",
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-05T09:00:02.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "<environment_context>\n<cwd>/tmp</cwd>\n</environment_context>" }],
      },
    }),
    // First real user message (with leading system XML stripped!)
    JSON.stringify({
      timestamp: "2026-12-05T09:00:05.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: "<environment_context>ignore me</environment_context>\nBuild Sub2API remote pricing sync",
          },
        ],
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-05T09:00:06.000Z",
      type: "event_msg",
      payload: { type: "task_started" },
    }),
  ];

  // Push > 40 KiB of filler so mid-file metadata is past old 16 KiB head
  for (let i = 0; i < 16; i += 1) {
    lines.push(
      JSON.stringify({
        timestamp: "2026-12-05T09:02:00.000Z",
        type: "response_item",
        payload: { type: "function_call_output", output: fillerText },
      }),
    );
  }

  // Mid-file turn_context + thread_settings_applied + 3 more task_started turns
  lines.push(
    JSON.stringify({
      timestamp: "2026-12-05T09:05:00.000Z",
      type: "turn_context",
      payload: { model: "gpt-5.2-codex" },
    }),
    JSON.stringify({
      timestamp: "2026-12-05T09:06:00.000Z",
      type: "event_msg",
      payload: { type: "task_started" },
    }),
    JSON.stringify({
      timestamp: "2026-12-05T09:08:00.000Z",
      type: "event_msg",
      payload: { type: "thread_settings_applied", settings: { model: "gpt-5.3-codex" } },
    }),
    JSON.stringify({
      timestamp: "2026-12-05T09:09:00.000Z",
      type: "event_msg",
      payload: { type: "task_started" },
    }),
    JSON.stringify({
      timestamp: "2026-12-05T09:11:00.000Z",
      type: "event_msg",
      payload: { type: "task_started" },
    }),
  );

  // Push > 700 KiB of filler AFTER mid-file model/turns so old 512 KiB tail would miss them!
  for (let i = 0; i < 190; i += 1) {
    lines.push(
      JSON.stringify({
        timestamp: "2026-12-05T09:15:00.000Z",
        type: "response_item",
        payload: { type: "function_call_output", output: fillerText },
      }),
    );
  }

  // Final turn + token_count near EOF (without model field)
  lines.push(
    JSON.stringify({
      timestamp: "2026-12-05T09:20:00.000Z",
      type: "event_msg",
      payload: { type: "task_started" },
    }),
    JSON.stringify({
      timestamp: "2026-12-05T09:25:30.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 180_000,
            cached_input_tokens: 120_000,
            output_tokens: 12_000,
            total_tokens: 192_000,
          },
        },
      },
    }),
  );

  fs.writeFileSync(bigFile, lines.join("\n") + "\n");
  assert.ok(fs.statSync(bigFile).size > 800_000, "test fixture should exceed old 16 KiB + 512 KiB window");

  const bigHost = dbMod.insertHost(user.id, "host-big-codex", {
    name: "Big Codex Box",
    kind: "local",
    codexHome: bigCodexHome,
    enabled: true,
  });

  const collected = collectLocalCodexUsage(bigHost, {});
  assert.equal(collected.sessions.length, 1);
  const s = collected.sessions[0]!;
  assert.equal(s.model, "gpt-5.3-codex");
  assert.deepEqual(s.models, ["gpt-5.2-codex", "gpt-5.3-codex"]);
  assert.equal(s.turnCount, 5);
  assert.equal(s.title, "Build Sub2API remote pricing sync");
  assert.equal(s.startedAt, Date.parse("2026-12-05T09:00:00.000Z"));
  assert.equal(s.lastActivityAt, Date.parse("2026-12-05T09:25:30.000Z"));
  assert.equal(s.lastActivityAt - (s.startedAt ?? 0), (25 * 60 + 30) * 1000);
});

test("PARSER_VERSION=2 forces rescan of legacy parser_version=1 or NULL-model rows even when mtime/size is unchanged", () => {
  const rescanHome = path.join(tempRoot, "codex-rescan-v2");
  const dayDir = path.join(rescanHome, "sessions", "2026", "12", "05");
  fs.mkdirSync(dayDir, { recursive: true });
  const sid = "019d2222-3333-7444-8555-666677778888";
  const filePath = path.join(dayDir, `rollout-2026-12-05-${sid}.jsonl`);
  fs.writeFileSync(
    filePath,
    [
      JSON.stringify({
        timestamp: "2026-12-05T10:00:00.000Z",
        type: "session_meta",
        payload: { id: sid, cwd: "/repo/legacy-fix", model_slug: "gpt-5.2" },
      }),
      JSON.stringify({
        timestamp: "2026-12-05T10:02:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 4_000, cached_input_tokens: 1_000, output_tokens: 500, total_tokens: 4_500 } },
        },
      }),
    ].join("\n") + "\n",
  );
  const stat = fs.lstatSync(filePath);
  const mtimeMs = Math.round(stat.mtimeMs);

  const host = dbMod.insertHost(user.id, "host-rescan-v2", {
    name: "Rescan Host",
    kind: "local",
    codexHome: rescanHome,
    enabled: true,
  });

  // Insert legacy parser_version=1 row with model=NULL and matching mtime/size
  upsertUsageLedgerAndQuotas(
    user.id,
    [
      {
        hostId: host.id,
        provider: "codex",
        sessionId: sid,
        hostName: host.config.name,
        workspacePath: "legacy-fix",
        title: "Legacy unknown session",
        model: null,
        models: [],
        parserVersion: 1,
        turnCount: 1,
        inputTokens: 4_000,
        cachedInputTokens: 1_000,
        cacheWriteTokens: 0,
        outputTokens: 500,
        reasoningTokens: 0,
        totalTokens: 4_500,
        nativeCostUsd: null,
        startedAt: mtimeMs - 60_000,
        lastActivityAt: mtimeMs,
        sourceMtimeMs: mtimeMs,
        sourceSize: stat.size,
      },
    ],
    [],
    mtimeMs,
  );

  // Cursor MUST exclude legacy row -> collector rescans despite identical mtime/size
  const cursorsBefore = getHostSessionCursors(user.id, host.id, "codex");
  assert.equal(cursorsBefore[sid], undefined);

  const rescan = collectLocalCodexUsage(host, cursorsBefore);
  assert.equal(rescan.sessions.length, 1);
  assert.equal(rescan.sessions[0]?.model, "gpt-5.2");
  assert.deepEqual(rescan.sessions[0]?.models, ["gpt-5.2"]);
  assert.equal(rescan.sessions[0]?.parserVersion, PARSER_VERSION);

  upsertUsageLedgerAndQuotas(user.id, rescan.sessions, rescan.quotas, mtimeMs + 1000);
  const rowsAfter = listLedgerRowsForUser(user.id, { hostId: host.id });
  assert.equal(rowsAfter[0]?.model, "gpt-5.2");
  assert.equal(rowsAfter[0]?.parserVersion, PARSER_VERSION);
  assert.deepEqual(rowsAfter[0]?.models, ["gpt-5.2"]);

  // Subsequent pass now skips unchanged v3 file
  const cursorsAfter = getHostSessionCursors(user.id, host.id, "codex");
  assert.deepEqual(cursorsAfter[sid], [mtimeMs, stat.size]);
  const pass3 = collectLocalCodexUsage(host, cursorsAfter);
  assert.equal(pass3.sessions.length, 0);
  assert.equal(pass3.skippedUnchanged, 1);
});

test("Local AGY collector parses transcript.jsonl, enforces lstat/realpath symlink fence, redacts titles, and uses mtime/size cursors", () => {
  const brainDir = path.join(tempRoot, "agy-brain");
  const convId = "757e22f4-e4f3-4f0c-a014-5240b9faec48";
  const swarmConvId = "00bc6257-f455-4dd4-8ddc-c762ff789ac3";
  const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
  const swarmLogsDir = path.join(brainDir, swarmConvId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(swarmLogsDir, { recursive: true });

  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-05T10:00:00Z",
        content:
          "<USER_REQUEST>Optimize usage charts in C:\\Users\\secret\\private\\repo with sk-proj-secret1234567890\nSecond line must never leak into title</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T10:00:12Z",
        model: "gemini-4-neon-high",
        input_tokens: 18_000,
        cache_read_tokens: 0,
        output_tokens: 600,
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T10:02:30Z",
        model: "gemini-4-hydrogen-tiered-high",
        input_tokens: 9_000,
        cache_read_tokens: 18_000,
        output_tokens: 1_200,
      }),
    ].join("\n") + "\n",
  );

  const swarmTranscriptPath = path.join(swarmLogsDir, "transcript.jsonl");
  fs.writeFileSync(
    swarmTranscriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-05T11:00:00Z",
        content:
          "You have just started. Your assignment (recorded on the board as #445 for @w11-usage-agy-speed):\nSecret brief body",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T11:01:00Z",
        model: "gemini-4-carbon-high",
        input_tokens: 10_000,
        cache_read_tokens: 5_000,
        output_tokens: 500,
      }),
    ].join("\n") + "\n",
  );

  // Symlink escape attempt outside brainDir must be rejected
  const outsideFile = path.join(tempRoot, "outside-secret.jsonl");
  fs.writeFileSync(
    outsideFile,
    JSON.stringify({
      step_index: 0,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-05T12:00:00Z",
      model: "gemini-4-neon",
      input_tokens: 99_999,
      cache_read_tokens: 0,
      output_tokens: 1_000,
    }) + "\n",
  );
  const escapeLogsDir = path.join(brainDir, "escaped-conv", ".system_generated", "logs");
  fs.mkdirSync(escapeLogsDir, { recursive: true });
  try {
    fs.symlinkSync(outsideFile, path.join(escapeLogsDir, "transcript.jsonl"));
  } catch {
    /* Windows without developer mode may disallow file symlinks; skip symlink creation only if OS blocks it */
  }

  // Env resolution check
  const prevBrain = process.env.ANTIGRAVITY_BRAIN_DIR;
  const prevAgyHome = process.env.AGY_HOME;
  try {
    process.env.ANTIGRAVITY_BRAIN_DIR = brainDir;
    assert.equal(resolveLocalAgyBrainDir(), brainDir);
    delete process.env.ANTIGRAVITY_BRAIN_DIR;
    process.env.AGY_HOME = tempRoot;
    assert.equal(resolveLocalAgyBrainDir(), tempRoot);
  } finally {
    if (prevBrain === undefined) delete process.env.ANTIGRAVITY_BRAIN_DIR;
    else process.env.ANTIGRAVITY_BRAIN_DIR = prevBrain;
    if (prevAgyHome === undefined) delete process.env.AGY_HOME;
    else process.env.AGY_HOME = prevAgyHome;
  }

  const agyHost = dbMod.insertHost(user.id, "host-local-agy", {
    name: "Local AGY Box",
    kind: "local",
    enabled: true,
  });

  // Pass 1: ingests the two legitimate conversations, never the symlink escape
  const pass1 = collectLocalAgyUsage(agyHost, {}, brainDir);
  assert.equal(pass1.sessions.length, 2);
  assert.equal(
    pass1.sessions.some((s) => s.sessionId === "agy:escaped-conv"),
    false,
  );

  const mainSess = pass1.sessions.find((s) => s.sessionId === `agy:${convId}`);
  assert.ok(mainSess);
  assert.equal(mainSess.provider, "agy");
  assert.equal(mainSess.inputTokens, 27_000);
  assert.equal(mainSess.cachedInputTokens, 18_000);
  assert.equal(mainSess.outputTokens, 1_800);
  assert.equal(mainSess.totalTokens, 46_800);
  assert.equal(mainSess.turnCount, 2);
  assert.equal(mainSess.model, "gemini-4-hydrogen-tiered-high");
  assert.deepEqual(mainSess.models, ["gemini-4-neon-high", "gemini-4-hydrogen-tiered-high"]);
  assert.equal(mainSess.startedAt, Date.parse("2026-12-05T10:00:00Z"));
  assert.equal(mainSess.lastActivityAt, Date.parse("2026-12-05T10:02:30Z"));
  assert.equal(mainSess.title.includes("C:\\Users\\secret"), false);
  assert.equal(mainSess.title.includes("sk-proj-secret1234567890"), false);
  assert.equal(mainSess.title.includes("Second line"), false);

  const swarmSess = pass1.sessions.find((s) => s.sessionId === `agy:${swarmConvId}`);
  assert.ok(swarmSess);
  assert.equal(swarmSess.title, "AGY swarm · @w11-usage-agy-speed");
  assert.equal(swarmSess.title.includes("Secret brief"), false);
  assert.equal(swarmSess.totalTokens, 15_500);

  // Persist into SQLite and verify cursor skip + pricing applied
  upsertUsageLedgerAndQuotas(user.id, pass1.sessions, [], Date.parse("2026-12-05T12:00:00Z"));
  const storedAgy = listLedgerRowsForUser(user.id, { hostId: agyHost.id, provider: "agy" });
  assert.equal(storedAgy.length, 2);
  for (const row of storedAgy) {
    assert.equal(row.costSource, "estimated");
    assert.ok((row.estimatedCostUsd ?? 0) > 0);
  }

  // Pass 2: unchanged files skipped via cursor
  const agyCursors = getHostSessionCursors(user.id, agyHost.id, "agy");
  const pass2 = collectLocalAgyUsage(agyHost, agyCursors, brainDir);
  assert.equal(pass2.sessions.length, 0);
  assert.equal(pass2.skippedUnchanged, 2);

  // Pass 3: append new response -> file re-scanned incrementally
  fs.appendFileSync(
    transcriptPath,
    JSON.stringify({
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-05T10:04:00Z",
      model: "gemini-4-neon-high",
      input_tokens: 3_000,
      cache_read_tokens: 27_000,
      output_tokens: 400,
    }) + "\n",
  );
  const pass3 = collectLocalAgyUsage(agyHost, agyCursors, brainDir);
  assert.equal(pass3.sessions.length, 1);
  assert.equal(pass3.skippedUnchanged, 1);
  assert.equal(pass3.sessions[0]?.totalTokens, 77_200);
  assert.equal(pass3.sessions[0]?.turnCount, 3);

  // Live detail lookup
  const live = findLocalAgyLiveDetail(agyHost, `agy:${convId}`, brainDir);
  assert.ok(live);
  assert.equal(live.upsert.totalTokens, 77_200);
});

test.after(() => {
  dbMod.db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
