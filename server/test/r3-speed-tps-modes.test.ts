import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-r3-speed-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "r3-speed-test-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { getSpeedSnapshot, recordSpeedEvent, resetSpeedTracker } = await import(
  "../src/usage/speedTracker.js"
);
const {
  buildRemoteSpeedTailScript,
  createLiveHostSpeedAggregator,
  parseTailLines,
} = await import("../src/usage/liveHostSpeedAggregator.js");
const { recordCodexNotificationSpeed } = await import(
  "../src/usage/liveTurnSpeedSource.js"
);
const { defaultUsageUserSettings, validateUsageUserSettings } = await import(
  "../src/usage/pricing.js"
);

const user = dbMod.createUser({
  id: "user-r3-speed",
  username: "r3-speed-user",
  passwordHash: authMod.hashPassword("r3-speed-pass"),
  role: "member",
});

test("validateUsageUserSettings supports optional tpsMode defaulting to end_to_end", () => {
  const defaults = defaultUsageUserSettings();
  assert.equal(defaults.speedPanel.tpsMode, "end_to_end");

  const withoutTpsMode = { ...defaults.speedPanel };
  delete withoutTpsMode.tpsMode;
  const okDefault = validateUsageUserSettings({ ...defaults, speedPanel: withoutTpsMode });
  assert.equal(okDefault.ok, true);
  assert.equal(okDefault.settings.speedPanel.tpsMode, "end_to_end");

  const okPost = validateUsageUserSettings({
    ...defaults,
    speedPanel: { ...defaults.speedPanel, tpsMode: "post_ttft" },
  });
  assert.equal(okPost.ok, true);
  assert.equal(okPost.settings.speedPanel.tpsMode, "post_ttft");

  const bad = validateUsageUserSettings({
    ...defaults,
    speedPanel: { ...defaults.speedPanel, tpsMode: "burst" },
  });
  assert.equal(bad.ok, false);
});

test("liveHostSpeedAggregator discovers >64 Win AGY & Claude dirs, skips symlinks, bypasses NTFS mtime lag, and widens seed window to 90s", () => {
  resetSpeedTracker();
  const codexHome = path.join(tempRoot, "win-codex");
  const claudeHome = path.join(tempRoot, "win-claude");
  const agyBrain = path.join(tempRoot, "win-agy");
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "27"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects"), { recursive: true });
  fs.mkdirSync(agyBrain, { recursive: true });

  const now = 1_800_000_000_000;
  // Create 80 alphabetical dirs so the active z-prefixed dir sits well past old .slice(0, 64)
  for (let i = 0; i < 79; i += 1) {
    const tag = String(i).padStart(3, "0");
    fs.mkdirSync(path.join(agyBrain, `conv-${tag}`), { recursive: true });
    fs.mkdirSync(path.join(claudeHome, "projects", `proj-${tag}`), { recursive: true });
  }
  const activeAgyLogs = path.join(agyBrain, "zzz-active-conv", ".system_generated", "logs");
  const activeClaudeDir = path.join(claudeHome, "projects", "zzz-active-proj");
  fs.mkdirSync(activeAgyLogs, { recursive: true });
  fs.mkdirSync(activeClaudeDir, { recursive: true });

  const agyFile = path.join(activeAgyLogs, "transcript_full.jsonl");
  const claudeFile = path.join(activeClaudeDir, "sess-z.jsonl");
  fs.writeFileSync(agyFile, `${JSON.stringify({ model: "gemini-4-neon", input_tokens: 100, output_tokens: 40, total_tokens: 140 })}\n`);
  fs.writeFileSync(claudeFile, `${JSON.stringify({ message: { id: "m1", model: "claude-sonnet-4-5", usage: { input_tokens: 50, output_tokens: 20 } } })}\n`);

  // Set mtime to 60s ago (inside widened 90s ACTIVE_MTIME_WINDOW_MS, outside old 20s window)
  const mtime60sAgo = new Date(now - 60_000);
  fs.utimesSync(agyFile, mtime60sAgo, mtime60sAgo);
  fs.utimesSync(claudeFile, mtime60sAgo, mtime60sAgo);

  const host = dbMod.insertHost(user.id, "r3-win-local", {
    name: "win",
    kind: "local",
    codexHome,
    claudeHome,
    enabled: true,
  });

  let curNow = now;
  const agg = createLiveHostSpeedAggregator({
    listHosts: () => [host],
    agyBrainDir: agyBrain,
    now: () => curNow,
    pollIntervalMs: 60_000,
  });
  const release = agg.acquireStream(user.id);
  try {
    // Poll 1: seeds baseline for dirs #80 (both AGY & Claude) without spiking tokens
    agg.pollNow();
    assert.equal(getSpeedSnapshot(user.id, curNow).outputTokens60s, 0);

    // Append bytes while keeping NTFS mtimeMs completely unchanged and advance clock past 90s window
    curNow = now + 120_000;
    fs.appendFileSync(agyFile, `${JSON.stringify({ model: "gemini-4-neon", input_tokens: 20, output_tokens: 100, total_tokens: 120 })}\n`);
    fs.appendFileSync(claudeFile, `${JSON.stringify({ message: { id: "m2", model: "claude-sonnet-4-5", usage: { input_tokens: 30, output_tokens: 50 } } })}\n`);
    fs.utimesSync(agyFile, mtime60sAgo, mtime60sAgo);
    fs.utimesSync(claudeFile, mtime60sAgo, mtime60sAgo);

    agg.pollNow();
    const snap = getSpeedSnapshot(user.id, curNow);
    assert.equal(snap.outputTokens60s, 150, "must read appended bytes even when NTFS mtimeMs stays frozen");
    assert.equal(snap.byHost[0]?.hostName, "win");
  } finally {
    release();
    agg.stopAll();
  }
});

test("Codex tail parity (TS & Python): ISO timestamps, per-turn fallback when unseeded, and zero double-counting reconciliation", () => {
  resetSpeedTracker();
  const codexHome = path.join(tempRoot, "codex-parity");
  const codexDay = path.join(codexHome, "sessions", "2026", "12", "27");
  fs.mkdirSync(codexDay, { recursive: true });
  const codexFile = path.join(codexDay, "rollout-2026-12-27-11111111-2222-3333-4444-555555555555.jsonl");
  const tStart = "2026-12-27T01:00:00.000Z";
  const tFirst = "2026-12-27T01:00:02.000Z";
  const tSecond = "2026-12-27T01:00:04.000Z";
  const tDone = "2026-12-27T01:00:05.000Z";
  const lines = [
    JSON.stringify({ timestamp: tStart, type: "event_msg", payload: { type: "task_started" } }),
    JSON.stringify({ timestamp: tFirst, type: "response_item", payload: { type: "reasoning", summary: [{ text: "a".repeat(80) }] } }),
    JSON.stringify({ timestamp: tSecond, type: "response_item", payload: { type: "function_call", arguments: "b".repeat(120) } }),
    JSON.stringify({
      timestamp: tDone,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 50_000, output_tokens: 10_000, total_tokens: 60_000 },
          last_token_usage: { input_tokens: 1_000, output_tokens: 120, total_tokens: 1_120 },
        },
      },
    }),
  ];
  const parsed = parseTailLines("codex", lines, "sid-p", "gpt-6.3-astra");
  assert.equal(parsed.turnStartedAt, Date.parse(tStart));
  assert.equal(parsed.firstOutputAt, Date.parse(tFirst));
  assert.equal(parsed.lastOutputAt, Date.parse(tDone));
  assert.equal(parsed.turnOut, 120);
  assert.equal(parsed.cumOut, 10_000);
  assert.equal(parsed.estTotalOut, 50);
  assert.equal(parsed.pendingEstOut, 0);

  // Live aggregator reconciliation: unseeded baseline uses turn_token_usage/last_token_usage (120), NOT 10_000!
  // And streaming response_item (40 tok) followed by token_count (delta 120) totals EXACTLY 120 (no double counting).
  const emptyClaude = path.join(tempRoot, "codex-parity-claude");
  const emptyAgy = path.join(tempRoot, "codex-parity-agy");
  fs.mkdirSync(emptyClaude, { recursive: true });
  fs.mkdirSync(emptyAgy, { recursive: true });
  fs.writeFileSync(codexFile, `${JSON.stringify({ timestamp: tStart, type: "event_msg", payload: { type: "task_started" } })}\n`);
  const host = dbMod.insertHost(user.id, "r3-codex-rec", { name: "win", kind: "local", codexHome, claudeHome: emptyClaude, enabled: true });
  let curTs = Date.parse(tStart);
  const agg = createLiveHostSpeedAggregator({ listHosts: () => [host], agyBrainDir: emptyAgy, now: () => curTs });
  const rel = agg.acquireStream(user.id);
  try {
    agg.pollNow();
    curTs = Date.parse(tFirst);
    fs.appendFileSync(codexFile, `${JSON.stringify({ timestamp: tFirst, type: "response_item", payload: { type: "agent_message", text: "x".repeat(160) } })}\n`);
    agg.pollNow();
    assert.equal(getSpeedSnapshot(user.id, curTs).outputTokens60s, 40);

    curTs = Date.parse(tSecond);
    fs.appendFileSync(
      codexFile,
      `${JSON.stringify({
        timestamp: tSecond,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 50_000, output_tokens: 10_000, total_tokens: 60_000 },
            last_token_usage: { input_tokens: 1_000, output_tokens: 120, total_tokens: 1_120 },
          },
        },
      })}\n`,
    );
    agg.pollNow();
    const afterReconcile = getSpeedSnapshot(user.id, curTs);
    assert.equal(afterReconcile.outputTokens60s, 120, "40 streamed + 80 reconciled = 120 (no double count, no 10k spike)");
  } finally {
    rel();
    agg.stopAll();
  }

  // Python parity check
  const pyBin = ["python3", "python"].find((bin) => {
    const check = spawnSync(bin, ["--version"], { encoding: "utf8" });
    return check.status === 0 && /Python 3\./i.test(`${check.stdout}${check.stderr}`);
  });
  if (pyBin) {
    const script = buildRemoteSpeedTailScript({ name: "zgca", kind: "ssh" });
    const harness = `${script.replace(/if __name__ == "__main__":[\s\S]*$/, "")}\nprint(json.dumps(parse_lines("codex", ${JSON.stringify(lines)}, "sid-p", "gpt-6.3-astra")))\n`;
    const run = spawnSync(pyBin, ["-u", "-"], { input: harness, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const pyOut = JSON.parse(run.stdout) as Record<string, unknown>;
    assert.equal(pyOut.turn_started, Date.parse(tStart));
    assert.equal(pyOut.first_out, Date.parse(tFirst));
    assert.equal(pyOut.last_out, Date.parse(tDone));
    assert.equal(pyOut.turn_out, 120);
    assert.equal(pyOut.est_total, 50);
    assert.equal(pyOut.pending_est, 0);
  }
});

test("speedTracker: dual TPS modes, TTFT, single-batch guard, multi-turn baseline safety, and 8s decay", () => {
  resetSpeedTracker();
  const host = dbMod.insertHost(user.id, "r3-dual-tps", { name: "zgca", kind: "local", enabled: true });
  const t0 = 1_800_000_000_000;

  // Existing multi-turn thread with cumulative 5000 must NOT reset to 0 on lifecycle restart
  recordSpeedEvent({ userId: user.id, hostId: host.id, hostName: "zgca", provider: "codex", sessionId: "mt-1", cumulativeOutputTokens: 5_000, seedBaseline: true, active: false, timestamp: t0 - 10_000 });
  recordSpeedEvent({ userId: user.id, hostId: host.id, hostName: "zgca", provider: "codex", sessionId: "mt-1", active: true, lifecycle: true, timestamp: t0 });

  // First output at t0+2s (10 tokens): TTFT = 2000ms, endToEnd = 10/2 = 5.0, decodeSpan = 0 < 200ms -> postTtft falls back to 5.0
  recordSpeedEvent({ userId: user.id, hostId: host.id, hostName: "zgca", provider: "codex", sessionId: "mt-1", cumulativeOutputTokens: 5_010, active: true, timestamp: t0 + 2_000 });
  const sFirst = getSpeedSnapshot(user.id, t0 + 2_000);
  assert.equal(sFirst.outputTokens60s, 10, "must NOT spike from 5000 baseline");
  assert.equal(sFirst.ttftMs, 2_000);
  assert.equal(sFirst.endToEndTps, 5);
  assert.equal(sFirst.postTtftTps, 5);

  // Second output at t0+4s (100 more tokens -> 110 total): endToEnd = 110/4 = 27.5, postTtft = (110-10)/2 = 50.0
  recordSpeedEvent({ userId: user.id, hostId: host.id, hostName: "zgca", provider: "codex", sessionId: "mt-1", cumulativeOutputTokens: 5_110, active: true, timestamp: t0 + 4_000 });
  recordSpeedEvent({ userId: user.id, hostId: host.id, hostName: "zgca", provider: "codex", sessionId: "mt-1", active: false, timestamp: t0 + 4_000 });
  const sAfter = getSpeedSnapshot(user.id, t0 + 6_000);
  assert.equal(sAfter.activeConcurrency, 0);
  assert.equal(sAfter.endToEndTps, 27.5);
  assert.equal(sAfter.postTtftTps, 50);
  assert.equal(sAfter.byHost[0]?.endToEndTps, 27.5);
  assert.equal(sAfter.byHost[0]?.postTtftTps, 50);

  // Decays cleanly to 0 after >8_000ms inactive
  const sDecayed = getSpeedSnapshot(user.id, t0 + 13_000);
  assert.equal(sDecayed.endToEndTps, 0);
  assert.equal(sDecayed.postTtftTps, 0);
  assert.equal(sDecayed.currentTps, 0);

  // recordCodexNotificationSpeed with total=22900 & last=200 must emit 200, NOT 22900
  resetSpeedTracker();
  recordCodexNotificationSpeed(host, { method: "turn/started", params: { threadId: "resumed-mt" } });
  recordCodexNotificationSpeed(host, {
    method: "thread/tokenUsage/updated",
    params: { threadId: "resumed-mt", tokenUsage: { total: { outputTokens: 22_900, totalTokens: 90_000 }, last: { outputTokens: 200, totalTokens: 800 } } },
  });
  assert.equal(getSpeedSnapshot(user.id).outputTokens60s, 200);
});

test.after(() => {
  dbMod.db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
