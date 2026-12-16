import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue-137-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
const isolatedAgyHome = path.join(tempRoot, "usage-agy-home");
const isolatedAgyBrain = path.join(isolatedAgyHome, "brain");
fs.mkdirSync(isolatedAgyBrain, { recursive: true });
const previousAgyHome = process.env.AGY_HOME;
const previousAgyBrain = process.env.ANTIGRAVITY_BRAIN_DIR;

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-137-test-secret";
// Full usage sync must not discover sessions in the developer's AGY profile.
process.env.AGY_HOME = isolatedAgyHome;
process.env.ANTIGRAVITY_BRAIN_DIR = isolatedAgyBrain;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const {
  discoverLocalAgySessions,
  LOCAL_AGY_SOURCE,
  LocalAgySessionError,
  readLocalAgySessionTranscript,
} = await import("../src/sessions/localAgySessions.js");
const {
  discoverLocalPaseoSessions,
  LocalPaseoSessionError,
  PASEO_SOURCE,
  readLocalPaseoSessionTranscript,
} = await import("../src/sessions/localPaseoSessions.js");
const { collectLocalCodexUsage } = await import("../src/usage/collectorCodex.js");
const { CODEX_LEGACY_DEFAULT_MODEL, computeSessionCost } = await import("../src/usage/pricing.js");
const {
  listLedgerRowsForUser,
  repriceUnpricedLedgerForUser,
  saveUsageSettingsAndRecalculate,
  upsertUsageLedgerAndQuotas,
} = await import("../src/usage/store.js");
const { buildUsageOverview } = await import("../src/usage/aggregation.js");
const { syncUsageForUser } = await import("../src/usage/sync.js");
const { USAGE_PARSER_VERSION } = await import("../src/usage/types.js");

const user = dbMod.createUser({
  id: "user-137",
  username: "issue137-user",
  passwordHash: authMod.hashPassword("secret-pass-137"),
  role: "member",
});

test("#12A Local AGY discovery extracts title/cwd/model/tokens, strips XML wrappers, and reads full transcript", () => {
  const agyRoot = path.join(tempRoot, "agy-cli");
  const brainDir = path.join(agyRoot, "brain");
  const cid = "11111111-2222-4333-8444-555555555555";
  const logsDir = path.join(brainDir, cid, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      created_at: "2026-12-06T01:00:00.000Z",
      content: "<user_information>\nActive Workspaces:\n- C:\\Projects\\AI创作\n</user_information>",
    }),
    JSON.stringify({
      step_index: 1,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-06T01:00:05.000Z",
      content:
        "<CONTEXT_SUMMARY>internal skip</CONTEXT_SUMMARY>\n<USER_REQUEST>检查本机 AGY 会话接入方案</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>",
    }),
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-06T01:00:10.000Z",
      model: "gemini-4-neon-high",
      input_tokens: 1200,
      cache_read_tokens: 3000,
      output_tokens: 400,
      thinking: "Check workspace layout first.",
      tool_calls: [
        { name: "run_command", args: { CommandLine: '"git status"', Cwd: '"C:\\\\Projects\\\\AI创作"' } },
      ],
    }),
    JSON.stringify({
      step_index: 3,
      source: "MODEL",
      type: "GENERIC",
      created_at: "2026-12-06T01:00:12.000Z",
      content: "Command exited with code 0.\nCommand output:\nOn branch main",
    }),
    JSON.stringify({
      step_index: 4,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-06T01:00:20.000Z",
      model: "gemini-4-neon-high",
      input_tokens: 800,
      cache_read_tokens: 4000,
      output_tokens: 300,
      content: "已完成检查，一切正常。",
    }),
  ];
  fs.writeFileSync(transcriptPath, lines.join("\n") + "\n");

  const discovered = discoverLocalAgySessions({ brainDir });
  assert.equal(discovered.length, 1);
  const s = discovered[0]!;
  assert.equal(s.id, `agy:${cid}`);
  assert.equal(s.provider, "agy");
  assert.equal(s.source, LOCAL_AGY_SOURCE);
  assert.equal(s.title, "检查本机 AGY 会话接入方案");
  assert.equal(s.cwd, "C:\\Projects\\AI创作");
  assert.equal(s.model, "gemini-4-neon-high");
  assert.equal(s.turnCount, 2);
  assert.equal(s.tokenUsage.totalTokens, 9700);
  assert.equal(s.ownership, "native-external");
  assert.equal(s.canDirectResume, true);

  // Transcript read maps user message, reasoning, paired commandExecution, and agentMessage
  const detail = readLocalAgySessionTranscript(`agy:${cid}`, { brainDir });
  assert.equal(detail.turns.length, 1);
  const items = detail.turns[0]!.items;
  assert.equal(items.find((i) => i.type === "userMessage")?.text, "检查本机 AGY 会话接入方案");
  assert.equal(items.find((i) => i.type === "reasoning")?.text, "Check workspace layout first.");
  const cmdItem = items.find((i) => i.type === "commandExecution");
  assert.ok(cmdItem?.tool);
  assert.equal(cmdItem.tool.command, "git status");
  assert.equal(cmdItem.tool.exitCode, 0);
  assert.ok(cmdItem.tool.output?.includes("On branch main"));
  assert.equal(items.find((i) => i.type === "agentMessage")?.text, "已完成检查，一切正常。");
  assert.equal(detail.usage?.totalTokens, 9700);

  // Path traversal is rejected cleanly
  assert.throws(
    () => readLocalAgySessionTranscript("../escape", { brainDir }),
    (err: unknown) => err instanceof LocalAgySessionError && err.status === 400,
  );
});

test("#12B Local Paseo read-only sniffer filters internal agents, joins timeline_text under WAL, and degrades silently when absent", () => {
  // Missing Paseo dir returns empty quietly
  assert.deepEqual(discoverLocalPaseoSessions({ paseoDir: path.join(tempRoot, "missing-paseo") }), []);

  const paseoDir = path.join(tempRoot, "paseo-home");
  const agentsDir = path.join(paseoDir, "agents", "C-Projects-3DPrint");
  fs.mkdirSync(agentsDir, { recursive: true });

  const visibleId = "aaaa1111-2222-4333-8444-555566667777";
  const internalId = "bbbb1111-2222-4333-8444-555566667777";
  fs.writeFileSync(
    path.join(agentsDir, `${visibleId}.json`),
    JSON.stringify({
      id: visibleId,
      provider: "antigravity",
      cwd: "C:\\Projects\\3DPrint",
      title: "完善 3DPrint 书桌模型",
      createdAt: "2026-12-05T18:00:00.000Z",
      updatedAt: "2026-12-05T18:10:00.000Z",
      lastActivityAt: "2026-12-05T18:10:00.000Z",
      lastStatus: "closed",
      config: { model: "gemini-4-neon", thinkingOptionId: "high" },
      internal: false,
    }),
  );
  fs.writeFileSync(
    path.join(agentsDir, `${internalId}.json`),
    JSON.stringify({
      id: internalId,
      provider: "codex",
      cwd: "C:\\Projects\\3DPrint",
      title: "Internal subagent",
      internal: true,
    }),
  );

  // Create WAL-mode SQLite fixture for paseo.db
  const dbPath = path.join(paseoDir, "paseo.db");
  const writer = new DatabaseSync(dbPath);
  writer.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE timeline_scopes (
      id INTEGER PRIMARY KEY,
      agent_id TEXT NOT NULL,
      subagent_id TEXT,
      active_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE timeline_rows (
      scope_id INTEGER NOT NULL,
      seq_start INTEGER NOT NULL,
      seq_end INTEGER NOT NULL,
      retired_by INTEGER,
      turn_id TEXT,
      item_type TEXT NOT NULL,
      row TEXT NOT NULL,
      PRIMARY KEY (scope_id, seq_start)
    );
    CREATE TABLE timeline_text (
      scope_id INTEGER NOT NULL,
      seq_start INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      text_json TEXT NOT NULL,
      PRIMARY KEY (scope_id, seq_start, seq)
    );
  `);
  writer.prepare("INSERT INTO timeline_scopes (id, agent_id, subagent_id, active_count) VALUES (1, ?, NULL, 4)").run(visibleId);
  writer.prepare("INSERT INTO timeline_scopes (id, agent_id, subagent_id, active_count) VALUES (2, ?, 'sub-1', 1)").run(visibleId);

  const insertRow = writer.prepare(
    "INSERT INTO timeline_rows (scope_id, seq_start, seq_end, retired_by, turn_id, item_type, row) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  insertRow.run(1, 1, 1, null, "t1", "user_message", JSON.stringify({
    item: { type: "user_message", text: "检查一下书桌高度尺寸" },
    timestamp: "2026-12-05T18:01:00.000Z",
    provider: "antigravity",
  }));
  insertRow.run(1, 2, 2, null, "t1", "reasoning", JSON.stringify({
    item: { type: "reasoning", text: "" },
    timestamp: "2026-12-05T18:01:05.000Z",
  }));
  insertRow.run(1, 3, 3, null, "t1", "tool_call", JSON.stringify({
    item: {
      type: "tool_call",
      callId: "call-shell-1",
      name: "shell",
      status: "completed",
      error: null,
      detail: { type: "shell", command: "ls models", cwd: "C:\\Projects\\3DPrint", output: "desk.stl", exitCode: 0 },
    },
    timestamp: "2026-12-05T18:01:10.000Z",
  }));
  insertRow.run(1, 4, 5, null, "t1", "assistant_message", JSON.stringify({
    item: { type: "assistant_message", text: "" },
    timestamp: "2026-12-05T18:01:20.000Z",
  }));
  // Retired row must be ignored
  insertRow.run(1, 6, 6, 7, "t1", "assistant_message", JSON.stringify({
    item: { type: "assistant_message", text: "retired draft" },
    timestamp: "2026-12-05T18:01:21.000Z",
  }));

  const insertText = writer.prepare("INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (?, ?, ?, ?)");
  insertText.run(1, 2, 2, JSON.stringify("Measure desk height first."));
  insertText.run(1, 4, 4, JSON.stringify("当前书桌高度为 75cm，"));
  insertText.run(1, 4, 5, JSON.stringify("符合人体工学标准。"));

  try {
    // Keep writer open to verify zero-lock concurrent read-only access under WAL!
    const sessions = discoverLocalPaseoSessions({ paseoDir });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.id, `paseo:${visibleId}`);
    assert.equal(sessions[0]!.provider, "agy");
    assert.equal(sessions[0]!.paseoProvider, "antigravity");
    assert.equal(sessions[0]!.source, PASEO_SOURCE);
    assert.equal(sessions[0]!.cwd, "C:\\Projects\\3DPrint");
    assert.equal(sessions[0]!.ownership, "linked-readonly");

    const transcript = readLocalPaseoSessionTranscript(`paseo:${visibleId}`, { paseoDir });
    assert.equal(transcript.turns.length, 1);
    const items = transcript.turns[0]!.items;
    assert.equal(items.find((i) => i.type === "userMessage")?.text, "检查一下书桌高度尺寸");
    assert.equal(items.find((i) => i.type === "reasoning")?.text, "Measure desk height first.");
    const shell = items.find((i) => i.type === "commandExecution");
    assert.equal(shell?.tool?.command, "ls models");
    assert.equal(shell?.tool?.output, "desk.stl");
    assert.equal(items.find((i) => i.type === "agentMessage")?.text, "当前书桌高度为 75cm，符合人体工学标准。");
    assert.equal(items.some((i) => i.text === "retired draft"), false);

    assert.throws(
      () => readLocalPaseoSessionTranscript("paseo:../bad", { paseoDir }),
      (err: unknown) => err instanceof LocalPaseoSessionError && err.status === 400,
    );
  } finally {
    writer.close();
  }
});

test("#14 Usage parser v4 extracts archived/nested Codex models and zeroes out legacy model=NULL unpriced sessions", async () => {
  assert.equal(USAGE_PARSER_VERSION, 4);

  const codexHome = path.join(tempRoot, "codex-v4-home");
  const archivedDir = path.join(codexHome, "archived_sessions", "2026", "12");
  fs.mkdirSync(archivedDir, { recursive: true });

  const archivedUuid = "019d0001-1111-7222-8333-444455556666";
  const archivedFile = path.join(archivedDir, `rollout-2026-12-01-${archivedUuid}.jsonl`);
  fs.writeFileSync(
    archivedFile,
    [
      JSON.stringify({ timestamp: "2026-12-01T10:00:00.000Z", type: "session_meta", payload: { id: archivedUuid, cwd: "C:\\Projects\\AI创作" } }),
      JSON.stringify({ timestamp: "2026-12-01T10:01:00.000Z", type: "response_item", payload: { response: { model: "gpt-5.2" } } }),
      JSON.stringify({
        timestamp: "2026-12-01T10:02:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 500_000, output_tokens: 100_000, total_tokens: 1_100_000 } },
        },
      }),
    ].join("\n") + "\n",
  );

  const host = dbMod.insertHost(user.id, "host-v4", {
    name: "Local V4 Host",
    kind: "local",
    codexHome,
    claudeHome: path.join(tempRoot, "empty-claude"),
    enabled: true,
  });

  // Verify collectorCodex finds archived_sessions + response.model
  const scanned = collectLocalCodexUsage(host, {});
  assert.equal(scanned.sessions.length, 1);
  assert.equal(scanned.sessions[0]!.model, "gpt-5.2");
  assert.equal(scanned.sessions[0]!.parserVersion, 4);

  // Seed 2 legacy parser_version=1 / model=NULL unpriced rows:
  // (1) archivedUuid still on disk in archived_sessions/, (2) deleted-legacy-1 no longer on disk
  const now = Date.parse("2026-12-06T06:00:00.000Z");
  const insertLegacy = dbMod.db.prepare(
    `INSERT INTO session_usage_ledger (
      user_id, host_id, provider, session_id, host_name, workspace_path, title, model, models_json,
      parser_version, turn_count, input_tokens, cached_input_tokens, cache_write_tokens,
      output_tokens, reasoning_tokens, total_tokens, native_cost_usd, estimated_cost_usd,
      cost_source, started_at, last_activity_at, source_mtime_ms, source_size, synced_at
    ) VALUES (?, ?, 'codex', ?, 'Local V4 Host', 'AI创作', ?, NULL, '[]', 1, 5, 2000000, 1000000, 0, 200000, 0, 2200000, NULL, NULL, 'unpriced', ?, ?, 1000, 100, ?)`,
  );
  insertLegacy.run(user.id, host.id, archivedUuid, "Legacy archived", now - 86_400_000, now - 3_600_000, now - 3_600_000);
  insertLegacy.run(user.id, host.id, "deleted-legacy-1", "Deleted file legacy", now - 86_400_000, now - 1_800_000, now - 1_800_000);

  // Run full sync -> archived file upgrades to real model (gpt-5.2), deleted file upgrades to codex-legacy baseline
  await syncUsageForUser(user.id, { hostIds: [host.id] }, { now: () => now, listAcpSessions: () => [] });

  assert.deepEqual(listLedgerRowsForUser(user.id, { hostId: host.id, provider: "agy" }), []);
  const overview = buildUsageOverview(user.id, { range: "all", hostId: host.id }, now);
  assert.equal(overview.totals.unpricedSessions, 0);
  assert.equal(overview.totals.unpricedTokens, 0);

  const rows = listLedgerRowsForUser(user.id, { hostId: host.id, provider: "codex" });
  const archivedRow = rows.find((r) => r.sessionId === archivedUuid);
  assert.equal(archivedRow?.model, "gpt-5.2");
  assert.equal(archivedRow?.costSource, "estimated");
  assert.equal(archivedRow?.parserVersion, 4);

  const deletedRow = rows.find((r) => r.sessionId === "deleted-legacy-1");
  assert.equal(deletedRow?.model, CODEX_LEGACY_DEFAULT_MODEL);
  assert.equal(deletedRow?.costSource, "estimated");
  assert.equal(deletedRow?.parserVersion, 4);
  assert.ok((deletedRow?.estimatedCostUsd ?? 0) > 0);

  // Explicit unlisted model name MUST still stay honestly unpriced
  const explicitUnlisted = computeSessionCost({
    provider: "codex",
    model: "experimental-unlisted-v9",
    inputTokens: 100_000,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 10_000,
    nativeCostUsd: null,
    pricingOverrides: {},
  });
  assert.equal(explicitUnlisted.costSource, "unpriced");

  // User override on codex-legacy supersedes built-in baseline cleanly
  saveUsageSettingsAndRecalculate(
    user.id,
    {
      pricingOverrides: {
        "codex-legacy": { inputPer1M: 1, cachedInputPer1M: 0.1, cacheWritePer1M: 0, outputPer1M: 5 },
      },
      providerModes: {},
      budgets: { global: { monthlyUsdLimit: null, monthlyTokenLimit: null, warnThresholdPercent: 80 }, byProvider: {} },
      remotePricingUrl: null,
      modelAliases: {},
    },
    now + 1000,
  );
  const overridden = listLedgerRowsForUser(user.id).find((r) => r.sessionId === "deleted-legacy-1");
  // 1M uncached * $1 + 1M cached * $0.1 + 0.2M output * $5 = 1.0 + 0.1 + 1.0 = 2.1
  assert.equal(overridden?.estimatedCostUsd, 2.1);

  // Direct repriceUnpricedLedgerForUser also handles freshly inserted model=NULL codex rows
  insertLegacy.run(user.id, host.id, "deleted-legacy-2", "Deleted file legacy 2", now - 86_400_000, now - 1_200_000, now - 1_200_000);
  const repricedCount = repriceUnpricedLedgerForUser(user.id, now + 2000);
  assert.equal(repricedCount, 1);
  assert.equal(buildUsageOverview(user.id, { range: "all" }, now + 2000).totals.unpricedSessions, 0);

  // Verify upsert with model=NULL at v4 also classifies as codex-legacy + estimated
  upsertUsageLedgerAndQuotas(
    user.id,
    [
      {
        hostId: host.id,
        provider: "codex",
        sessionId: "v4-null-model",
        hostName: host.config.name,
        workspacePath: "AI创作",
        title: "No model field in JSONL",
        model: null,
        parserVersion: 4,
        turnCount: 1,
        inputTokens: 100_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 20_000,
        reasoningTokens: 0,
        totalTokens: 120_000,
        nativeCostUsd: null,
        startedAt: now - 10_000,
        lastActivityAt: now,
        sourceMtimeMs: now,
        sourceSize: 500,
      },
    ],
    [],
    now + 3000,
  );
  const v4Null = listLedgerRowsForUser(user.id).find((r) => r.sessionId === "v4-null-model");
  assert.equal(v4Null?.model, CODEX_LEGACY_DEFAULT_MODEL);
  assert.equal(v4Null?.costSource, "estimated");
});

test.after(() => {
  dbMod.db.close();
  if (previousAgyHome === undefined) delete process.env.AGY_HOME;
  else process.env.AGY_HOME = previousAgyHome;
  if (previousAgyBrain === undefined) delete process.env.ANTIGRAVITY_BRAIN_DIR;
  else process.env.ANTIGRAVITY_BRAIN_DIR = previousAgyBrain;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
