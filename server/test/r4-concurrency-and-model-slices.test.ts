import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-r4-track4-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "r4-track4-test-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { ensureUsageSchema } = await import("../src/db/usageSchema.js");
const {
  OPEN_TURN_TTL_MS,
  getSpeedSnapshot,
  recordSpeedEvent,
  resetSpeedTracker,
} = await import("../src/usage/speedTracker.js");
const {
  ACTIVE_MTIME_WINDOW_MS,
  MAX_TAIL_READ_BYTES,
  OPEN_TURN_ACTIVE_MS,
  STOP_GRACE_MS,
  buildRemoteSpeedTailScript,
  createLiveHostSpeedAggregator,
  defaultIsHostOnline,
  parseTailLines,
} = await import("../src/usage/liveHostSpeedAggregator.js");
const {
  canonicalPaseoSpeedSessionId,
  collectLocalRuntimeSpeedSessions,
} = await import("../src/usage/liveTurnSpeedSource.js");
const { USAGE_PARSER_VERSION } = await import("../src/usage/types.js");
const { resolveModelPrice } = await import("../src/usage/pricing.js");
const { collectLocalAgyUsage } = await import("../src/usage/collectorAgy.js");
const { extractClaudeUsageFromText } = await import("../src/claude/usage.js");
const { collectLocalClaudeUsage } = await import("../src/usage/collectorClaude.js");
const { collectLocalCodexUsage } = await import("../src/usage/collectorCodex.js");
const { collectRemoteSshUsage, REMOTE_USAGE_SYNC_SCRIPT } = await import(
  "../src/usage/collectorRemote.js"
);
const {
  listLedgerRowsForUser,
  repriceUnpricedLedgerForUser,
  saveUsageSettingsAndRecalculate,
  upsertUsageLedgerAndQuotas,
} = await import("../src/usage/store.js");
const { buildUsageOverview, buildUsageSessions } = await import(
  "../src/usage/aggregation.js"
);
const { projectMobileUsageOverview } = await import(
  "../src/mobile/usage/projection.js"
);
const { defaultUsageUserSettings } = await import("../src/usage/pricing.js");

const user = dbMod.createUser({
  id: "user-r4-t4",
  username: "r4-t4-user",
  passwordHash: authMod.hashPassword("r4-t4-pass"),
  role: "member",
});

const pyBin = ["python3", "python"].find((bin) => {
  const check = spawnSync(bin, ["--version"], { encoding: "utf8" });
  return check.status === 0 && /Python 3\./i.test(`${check.stdout}${check.stderr}`);
});

test("constants and speedTracker open-turn TTL keep open turns active for 180s while non-open turns expire at 15s", () => {
  assert.equal(ACTIVE_MTIME_WINDOW_MS, 180_000);
  assert.equal(OPEN_TURN_ACTIVE_MS, 180_000);
  assert.equal(OPEN_TURN_TTL_MS, 180_000);
  assert.equal(MAX_TAIL_READ_BYTES, 64 * 1024);
  assert.equal(STOP_GRACE_MS, 60_000);

  resetSpeedTracker();
  const t0 = 1_800_000_000_000;
  recordSpeedEvent({ userId: user.id, hostId: "h1", hostName: "win", provider: "agy", sessionId: "agy:open", active: true, inOpenTurn: true, timestamp: t0 });
  recordSpeedEvent({ userId: user.id, hostId: "h1", hostName: "win", provider: "codex", sessionId: "closed-soon", active: true, inOpenTurn: false, timestamp: t0 });

  const s20 = getSpeedSnapshot(user.id, t0 + 20_000);
  assert.equal(s20.activeConcurrency, 1);
  assert.equal(s20.activeSessions.find((s) => s.sessionId === "agy:open")?.active, true);
  assert.equal(s20.activeSessions.find((s) => s.sessionId === "closed-soon")?.active ?? false, false);

  const s170 = getSpeedSnapshot(user.id, t0 + 170_000);
  assert.equal(s170.activeConcurrency, 1);

  const s185 = getSpeedSnapshot(user.id, t0 + 185_000);
  assert.equal(s185.activeConcurrency, 0);
});

test("parseTailLines & Python parity detect open turns and turnStartedAt across AGY, Claude Code, and Codex", () => {
  const tUser = "2026-12-27T02:00:00.000Z";
  const tDone = "2026-12-27T02:01:00.000Z";

  // AGY transitions
  const agyOpen1 = parseTailLines("agy", [JSON.stringify({ type: "USER_INPUT", created_at: tUser, content: "hi" })], "agy:1", null);
  assert.equal(agyOpen1.hasOpenTurn, true);
  assert.equal(agyOpen1.turnStartedAt, Date.parse(tUser));
  const agyOpen2 = parseTailLines("agy", [JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "read" }], content: "" })], "agy:1", "gemini-pro-orchestrator", agyOpen1.inOpenTurn, agyOpen1.turnStartedAt);
  assert.equal(agyOpen2.hasOpenTurn, true);
  const agyOpen3 = parseTailLines("agy", [JSON.stringify({ type: "GENERIC", source: "MODEL", status: "DONE" })], "agy:1", "gemini-pro-orchestrator", agyOpen2.inOpenTurn, agyOpen2.turnStartedAt);
  assert.equal(agyOpen3.hasOpenTurn, true);
  const agyClosed = parseTailLines("agy", [JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "All done", created_at: tDone })], "agy:1", "gemini-pro-orchestrator", agyOpen3.inOpenTurn, agyOpen3.turnStartedAt);
  assert.equal(agyClosed.hasOpenTurn, false);
  assert.equal(agyClosed.turnEndedAt, Date.parse(tDone));
  const agyErrClosed = parseTailLines("agy", [JSON.stringify({ type: "ERROR_MESSAGE", created_at: tDone })], "agy:1", null, true, Date.parse(tUser));
  assert.equal(agyErrClosed.hasOpenTurn, false);

  // Claude transitions
  const clOpen1 = parseTailLines("claude-code", [JSON.stringify({ type: "user", timestamp: tUser, message: { role: "user", content: "go" } })], "claude:1", null);
  assert.equal(clOpen1.hasOpenTurn, true);
  assert.equal(clOpen1.turnStartedAt, Date.parse(tUser));
  const clOpen2 = parseTailLines("claude-code", [JSON.stringify({ type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", name: "Bash" }] } })], "claude:1", "claude-sonnet-4-5", clOpen1.inOpenTurn, clOpen1.turnStartedAt);
  assert.equal(clOpen2.hasOpenTurn, true);
  const clClosed = parseTailLines("claude-code", [JSON.stringify({ type: "assistant", timestamp: tDone, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] } })], "claude:1", "claude-sonnet-4-5", clOpen2.inOpenTurn, clOpen2.turnStartedAt);
  assert.equal(clClosed.hasOpenTurn, false);
  const clResClosed = parseTailLines("claude-code", [JSON.stringify({ type: "result", timestamp: tDone })], "claude:1", null, true, Date.parse(tUser));
  assert.equal(clResClosed.hasOpenTurn, false);

  // Codex persistence across chunks
  const cx1 = parseTailLines("codex", [JSON.stringify({ timestamp: tUser, type: "event_msg", payload: { type: "task_started" } })], "cx-1", null);
  assert.equal(cx1.inOpenTurn, true);
  const cx2 = parseTailLines("codex", [JSON.stringify({ timestamp: tDone, type: "response_item", payload: { type: "reasoning", text: "thinking..." } })], "cx-1", null, cx1.inOpenTurn, cx1.turnStartedAt);
  assert.equal(cx2.inOpenTurn, true);
  const cx3 = parseTailLines("codex", [JSON.stringify({ timestamp: tDone, type: "event_msg", payload: { type: "turn_aborted" } })], "cx-1", null, cx2.inOpenTurn, cx2.turnStartedAt);
  assert.equal(cx3.inOpenTurn, false);

  if (pyBin) {
    const script = buildRemoteSpeedTailScript({ name: "zgca", kind: "ssh" }).replace(/if __name__ == "__main__":[\s\S]*$/, "");
    const lines = [
      JSON.stringify({ type: "USER_INPUT", created_at: tUser }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "grep" }], content: "" }),
    ];
    const harness = `${script}\nprint(json.dumps({"agy": parse_lines("agy", ${JSON.stringify(lines)}, "agy:1", None), "codex_keep": parse_lines("codex", ['{"type":"response_item","payload":{"type":"reasoning","text":"hi"}}'], "cx-1", None, True, 123)}))\n`;
    const run = spawnSync(pyBin, ["-u", "-"], { input: harness, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout) as { agy: Record<string, unknown>; codex_keep: Record<string, unknown> };
    assert.equal(out.agy.has_open_turn, true);
    assert.equal(out.agy.turn_started, Date.parse(tUser));
    assert.equal(out.codex_keep.in_open, true);
    assert.equal(out.codex_keep.turn_started, 123);
  }
});

test("local discovery scans AGY presence locks, Claude subagents, Codex archived root; Python scans Paseo active agents", () => {
  resetSpeedTracker();
  const base = path.join(tempRoot, "disc-local");
  const codexHome = path.join(base, "codex");
  const claudeHome = path.join(base, "claude");
  const agyRoot = path.join(base, "agy");
  const agyBrain = path.join(agyRoot, "brain");
  const agyPresence = path.join(agyRoot, "presence");
  const paseoDir = path.join(base, "paseo");

  fs.mkdirSync(path.join(codexHome, "archived", "2026"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects", "proj-a", "parent-1", "subagents"), { recursive: true });
  fs.mkdirSync(agyBrain, { recursive: true });
  fs.mkdirSync(agyPresence, { recursive: true });
  fs.mkdirSync(path.join(paseoDir, "agents", "ws1"), { recursive: true });

  const now = 1_800_000_000_000;
  const recent = new Date(now - 10_000);
  const archivedFile = path.join(codexHome, "archived", "2026", "rollout-2026-11111111-2222-3333-4444-555555555555.jsonl");
  fs.writeFileSync(archivedFile, `${JSON.stringify({ timestamp: new Date(now - 5_000).toISOString(), type: "event_msg", payload: { type: "task_started" } })}\n`);
  fs.utimesSync(archivedFile, recent, recent);

  const subFile = path.join(claudeHome, "projects", "proj-a", "parent-1", "subagents", "sub-99.jsonl");
  fs.writeFileSync(subFile, `${JSON.stringify({ type: "user", timestamp: new Date(now - 5_000).toISOString(), message: { role: "user", content: "sub work" } })}\n`);
  fs.utimesSync(subFile, recent, recent);

  const lockFile = path.join(agyPresence, "conv-locked-1.lock");
  fs.writeFileSync(lockFile, "12345");

  const host = dbMod.insertHost(user.id, "r4-local-disc", { name: "win", kind: "local", codexHome, claudeHome, enabled: true });
  const agg = createLiveHostSpeedAggregator({ listHosts: () => [host], agyBrainDir: agyBrain, agyPresenceDir: agyPresence, now: () => now });
  const release = agg.acquireStream(user.id);
  try {
    agg.pollNow();
    const snap = getSpeedSnapshot(user.id, now);
    const ids = new Set(snap.activeSessions.filter((s) => s.active).map((s) => s.sessionId));
    assert.ok(ids.has("11111111-2222-3333-4444-555555555555"), "archived Codex session must be active");
    assert.ok(ids.has("claude:parent-1:sub:sub-99"), "Claude subagent transcript must be active");
    assert.ok(ids.has("agy:conv-locked-1"), "AGY presence lock must mark conversation active");

    fs.unlinkSync(lockFile);
    agg.pollNow();
    const afterUnlock = getSpeedSnapshot(user.id, now);
    assert.equal(afterUnlock.activeSessions.find((s) => s.sessionId === "agy:conv-locked-1")?.active ?? false, false);
  } finally {
    release();
    agg.stopAll();
  }

  if (pyBin) {
    const pJson = path.join(paseoDir, "agents", "ws1", "a1.json");
    fs.writeFileSync(pJson, JSON.stringify({ id: "agent-active", provider: "antigravity", lastStatus: "running", persistence: { sessionId: "agy:abc-123" }, config: { model: "gemini-pro-orchestrator" } }));
    const pStale = path.join(paseoDir, "agents", "ws1", "a2.json");
    fs.writeFileSync(pStale, JSON.stringify({ id: "agent-stale", provider: "codex", lastStatus: "running" }));
    const oldDate = new Date(Date.now() - 200_000);
    fs.utimesSync(pStale, oldDate, oldDate);
    const script = buildRemoteSpeedTailScript({ name: "zgca", kind: "ssh" }).replace(/if __name__ == "__main__":[\s\S]*$/, "");
    const harness = `${script}\nfound = discover(${JSON.stringify(codexHome)}, ${JSON.stringify(claudeHome)}, ${JSON.stringify(agyBrain)}, time.time() - 180.0, [])\npa = {k[0] + "|" + k[1]: v for k, v in scan_paseo_active(${JSON.stringify(paseoDir)}, time.time()).items()}\nprint(json.dumps({"found": [x[2] for x in found], "paseo": pa}))\n`;
    const run = spawnSync(pyBin, ["-u", "-"], { input: harness, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout) as { found: string[]; paseo: Record<string, string | null> };
    assert.ok(out.found.includes("claude:parent-1:sub:sub-99"));
    assert.equal(out.paseo["agy|agy:abc-123"], "gemini-pro-orchestrator");
    assert.equal(Object.keys(out.paseo).some((k) => k.includes("agent-stale")), false);
  }
});

test("collectLocalRuntimeSpeedSessions fuses Paseo & activeLocalAgyTurns with canonical dedup; defaultIsHostOnline allows enabled SSH without RPC connection", () => {
  const localHost = dbMod.insertHost(user.id, "r4-rt-win", { name: "win", kind: "local", enabled: true });
  const sshHost = dbMod.insertHost(user.id, "r4-rt-zgca", { name: "zgca", kind: "ssh", sshTarget: "dev@example.invalid", enabled: true });
  const disabledSsh = dbMod.insertHost(user.id, "r4-rt-off", { name: "off", kind: "ssh", sshTarget: "dev@example.invalid", enabled: false });

  assert.equal(defaultIsHostOnline(user.id, sshHost), true, "enabled SSH host must NOT require open Hub Codex RPC HostConnection");
  assert.equal(defaultIsHostOnline(user.id, disabledSsh), false);

  const now = 1_800_000_000_000;
  assert.deepEqual(canonicalPaseoSpeedSessionId({ id: "paseo:x", provider: "agy", underlyingProvider: "agy", underlyingSessionId: "conv-7" }), { provider: "agy", sessionId: "agy:conv-7" });
  const entries = collectLocalRuntimeSpeedSessions(user.id, now, {
    listHostsFn: () => [localHost],
    getHostFn: () => localHost,
    activeAgyTurns: new Map([["conv-7", { conversationId: "conv-7", userId: user.id, hostId: localHost.id, startedAt: now - 5_000 }]]),
    listPaseo: () => [
      { id: "paseo:p1", agentId: "p1", nativeId: "paseo:p1", provider: "agy", paseoProvider: "antigravity", underlyingProvider: "agy", underlyingSessionId: "conv-7", title: "t", cwd: null, nativeProjectId: null, projectId: null, source: "paseo", updatedAt: now - 10_000, createdAt: now - 20_000, status: "running", model: "gemini-pro-orchestrator", reasoningEffort: null, preview: "", liveOwner: null, ownership: "linked-readonly", rolloutPath: null },
      { id: "paseo:p2", agentId: "p2", nativeId: "paseo:p2", provider: "codex", paseoProvider: "codex", underlyingProvider: "codex", underlyingSessionId: null, title: "t2", cwd: null, nativeProjectId: null, projectId: null, source: "paseo", updatedAt: now - 150_000, createdAt: now - 160_000, status: "running", model: "gpt-6", reasoningEffort: null, preview: "", liveOwner: null, ownership: "linked-readonly", rolloutPath: null },
    ],
  });
  resetSpeedTracker();
  const snap = getSpeedSnapshot(user.id, now, { liveSessions: entries });
  assert.equal(snap.activeConcurrency, 1, "activeLocalAgyTurns + linked Paseo running agent must deduplicate to 1 and ignore stale >120s Paseo");
  assert.equal(snap.activeSessions[0]?.sessionId, "agy:conv-7");
});

test("Item #9: parser v5, gemini-pro pricing, multi-model slices in AGY/Claude/Codex/Python, store repricing, schema migration, and aggregation invariants", async () => {
  assert.equal(USAGE_PARSER_VERSION, 5);
  const proPrice = resolveModelPrice("gemini-pro-orchestrator-neon");
  assert.equal(proPrice.source, "builtin");
  assert.equal(proPrice.price?.inputPer1M, 1.25);
  assert.equal(proPrice.price?.outputPer1M, 10);

  // Idempotent schema migration on legacy table missing model_usage_json
  const legDb = new DatabaseSync(":memory:");
  legDb.exec("CREATE TABLE users (id TEXT PRIMARY KEY); CREATE TABLE session_usage_ledger (user_id TEXT NOT NULL, host_id TEXT NOT NULL, provider TEXT NOT NULL, session_id TEXT NOT NULL, model TEXT, last_activity_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, host_id, provider, session_id));");
  ensureUsageSchema(legDb);
  ensureUsageSchema(legDb);
  const cols = new Set((legDb.prepare("PRAGMA table_info(session_usage_ledger)").all() as Array<{ name: string }>).map((c) => c.name));
  assert.equal(cols.has("model_usage_json"), true);
  legDb.close();

  // AGY multi-model: dominant planner (80k) followed by trailing flash worker (10k)
  const root = path.join(tempRoot, "multi-model");
  const agyBrain = path.join(root, "agy");
  const agyLogs = path.join(agyBrain, "conv-mm", ".system_generated", "logs");
  fs.mkdirSync(agyLogs, { recursive: true });
  fs.writeFileSync(
    path.join(agyLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-27T01:00:00Z", content: "Plan and execute" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-27T01:01:00Z", model: "gemini-pro-orchestrator", input_tokens: 70_000, cache_read_tokens: 0, output_tokens: 10_000 }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-27T01:02:00Z", model: "gemini-flash-worker-agy", input_tokens: 8_000, cache_read_tokens: 0, output_tokens: 2_000 }),
    ].join("\n") + "\n",
  );
  // Claude multi-model (with streaming dedup)
  const claudeHome = path.join(root, "claude");
  fs.mkdirSync(path.join(claudeHome, "projects", "p"), { recursive: true });
  const claudeText = [
    JSON.stringify({ type: "assistant", timestamp: "2026-12-27T01:00:00Z", message: { id: "m1", role: "assistant", model: "claude-opus-4-6", usage: { input_tokens: 40_000, output_tokens: 2_000 } } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-12-27T01:00:01Z", message: { id: "m1", role: "assistant", model: "claude-opus-4-6", usage: { input_tokens: 40_000, output_tokens: 5_000 } } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-12-27T01:00:05Z", message: { id: "m2", role: "assistant", model: "claude-haiku-4-5", usage: { input_tokens: 3_000, output_tokens: 500 } } }),
  ].join("\n") + "\n";
  fs.writeFileSync(path.join(claudeHome, "projects", "p", "c-mm.jsonl"), claudeText);
  // Codex multi-model cumulative delta split
  const codexHome = path.join(root, "codex");
  fs.mkdirSync(path.join(codexHome, "sessions"), { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "sessions", "rollout-2026-12-27-aaaaaaaa-bbbb-4ccc-8ddd-1234567890ab.jsonl"),
    [
      JSON.stringify({ timestamp: "2026-12-27T01:00:00Z", type: "session_meta", payload: { id: "aaaaaaaa-bbbb-4ccc-8ddd-1234567890ab", model: "gpt-5.2-codex" } }),
      JSON.stringify({ timestamp: "2026-12-27T01:01:00Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 90_000, output_tokens: 10_000, total_tokens: 100_000 } } } }),
      JSON.stringify({ timestamp: "2026-12-27T01:02:00Z", type: "turn_context", payload: { model: "gpt-5-mini" } }),
      JSON.stringify({ timestamp: "2026-12-27T01:03:00Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 108_000, output_tokens: 12_000, total_tokens: 120_000 } } } }),
    ].join("\n") + "\n",
  );

  const host = dbMod.insertHost(user.id, "r4-mm-host", { name: "win", kind: "local", codexHome, claudeHome, enabled: true });
  const agyRes = collectLocalAgyUsage(host, {}, agyBrain);
  const claudeRes = collectLocalClaudeUsage(host, {});
  const codexRes = collectLocalCodexUsage(host, {});
  assert.equal(agyRes.sessions[0]?.model, "gemini-pro-orchestrator");
  assert.deepEqual(agyRes.sessions[0]?.modelUsage?.map((s) => [s.model, s.totalTokens]), [
    ["gemini-pro-orchestrator", 80_000],
    ["gemini-flash-worker-agy", 10_000],
  ]);
  const clExtracted = extractClaudeUsageFromText(claudeText);
  assert.equal(clExtracted.model, "claude-opus-4-6");
  assert.deepEqual(claudeRes.sessions[0]?.modelUsage?.map((s) => [s.model, s.totalTokens]), [
    ["claude-opus-4-6", 45_000],
    ["claude-haiku-4-5", 3_500],
  ]);
  assert.equal(codexRes.sessions[0]?.model, "gpt-5.2-codex");
  assert.deepEqual(codexRes.sessions[0]?.modelUsage?.map((s) => [s.model, s.totalTokens]), [
    ["gpt-5.2-codex", 100_000],
    ["gpt-5-mini", 20_000],
  ]);

  // Remote Python + collectorRemote forwarding
  if (pyBin) {
    const run = spawnSync(pyBin, ["-c", REMOTE_USAGE_SYNC_SCRIPT, codexHome, claudeHome, agyBrain], {
      input: JSON.stringify({ codex: {}, claude: {}, agy: {} }),
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    const sshRes = await collectRemoteSshUsage(host, {}, {}, async () => ({
      ok: true, code: 0, timedOut: false, stderr: "", stdout: run.stdout,
    }));
    const remAgy = sshRes.sessions.find((s) => s.provider === "agy");
    assert.equal(remAgy?.model, "gemini-pro-orchestrator");
    assert.equal(remAgy?.modelUsage?.length, 2);
  }

  // Persist, check mixed priced + unpriced slice row, daily buckets, query.model filter, and mobile projection invariants
  const now = Date.parse("2026-12-27T02:00:00Z");
  upsertUsageLedgerAndQuotas(user.id, [
    ...agyRes.sessions,
    ...claudeRes.sessions,
    ...codexRes.sessions,
    {
      hostId: host.id, provider: "agy", sessionId: "agy:mixed-unpriced", hostName: "win",
      workspacePath: null, title: "Mixed pricing", model: "gemini-pro-orchestrator",
      models: ["gemini-pro-orchestrator", "mystery-custom-llm"],
      modelUsage: [
        { model: "gemini-pro-orchestrator", turnCount: 1, inputTokens: 100_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 100_000 },
        { model: "mystery-custom-llm", turnCount: 1, inputTokens: 20_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 20_000 },
      ],
      turnCount: 2, inputTokens: 120_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 120_000,
      nativeCostUsd: null, startedAt: now - 60_000, lastActivityAt: now, sourceMtimeMs: now, sourceSize: 100,
    },
  ], [], now);

  const buckets = dbMod.db.prepare("SELECT model, total_tokens FROM usage_daily_buckets WHERE user_id = ?").all(user.id) as Array<{ model: string; total_tokens: number }>;
  assert.ok(buckets.some((b) => b.model === "gemini-flash-worker-agy"));
  assert.ok(buckets.some((b) => b.model === "gemini-pro-orchestrator"));

  const overview = buildUsageOverview(user.id, { range: "all" }, now);
  assert.ok(overview.byModel.some((m) => m.model === "gemini-flash-worker-agy" && m.totalTokens === 10_000));
  assert.equal(overview.totals.unpricedTokens, 20_000);
  const mobile = projectMobileUsageOverview(overview);
  assert.equal(mobile.totals.unpricedTokens, 20_000);

  const filteredOverview = buildUsageOverview(user.id, { range: "all", model: "gemini-flash-worker-agy" }, now);
  assert.equal(filteredOverview.totals.totalTokens, 10_000);
  assert.equal(filteredOverview.byModel.length, 1);
  const filteredSessions = buildUsageSessions(user.id, { range: "all", model: "gemini-flash-worker-agy", sort: "recent", limit: 20, offset: 0 }, now);
  assert.equal(filteredSessions.total, 1);
  assert.equal(filteredSessions.sessions[0]?.model, "gemini-pro-orchestrator");

  // Repricing via override updates mixed unpriced slice automatically
  const settings = defaultUsageUserSettings();
  settings.pricingOverrides["mystery-custom-llm"] = { inputPer1M: 2, cachedInputPer1M: 0, cacheWritePer1M: 0, outputPer1M: 0 };
  saveUsageSettingsAndRecalculate(user.id, settings, now + 1000);
  const repricedRows = listLedgerRowsForUser(user.id, { hostId: host.id, model: "mystery-custom-llm" });
  assert.equal(repricedRows[0]?.modelUsage?.find((s) => s.model === "mystery-custom-llm")?.costSource, "estimated");
  assert.equal(repriceUnpricedLedgerForUser(user.id, now + 2000), 0);
});

test.after(() => {
  dbMod.db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
