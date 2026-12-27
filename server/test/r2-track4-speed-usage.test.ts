import assert from "node:assert/strict";
import { spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-r2-track4-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "r2-track4-test-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { getSpeedSnapshot, recordSpeedEvent, resetSpeedTracker } = await import(
  "../src/usage/speedTracker.js"
);
const { createLiveHostSpeedAggregator } = await import(
  "../src/usage/liveHostSpeedAggregator.js"
);
const { collectLocalCodexUsage, streamParseCodexRolloutFile } = await import(
  "../src/usage/collectorCodex.js"
);
const { collectRemoteSshUsage } = await import("../src/usage/collectorRemote.js");
const { buildRemoteUsageSyncScript } = await import("../src/usage/remoteScript.js");
const { syncUsageForUser } = await import("../src/usage/sync.js");
const { DEFAULT_PRICING_CATALOG, resolveModelPrice } = await import(
  "../src/usage/pricing.js"
);

const user = dbMod.createUser({
  id: "user-track4",
  username: "track4-user",
  passwordHash: authMod.hashPassword("track4-secret-pass"),
  role: "member",
});

test("speedTracker: lifecycle starts at baseline 0 and seedBaseline suppresses initial spike", () => {
  resetSpeedTracker();
  const t0 = 1_798_000_000_000;

  // lifecycle: true initializes lastCumulativeOutput=0 so first cumulative report produces real delta
  recordSpeedEvent({
    userId: user.id,
    hostId: "h-life",
    hostName: "Win",
    provider: "codex",
    sessionId: "s-life",
    model: "gpt-6.3-astra",
    active: true,
    lifecycle: true,
    timestamp: t0 - 5_000,
  });
  recordSpeedEvent({
    userId: user.id,
    hostId: "h-life",
    hostName: "Win",
    provider: "codex",
    sessionId: "s-life",
    cumulativeOutputTokens: 200,
    cumulativeTotalTokens: 1_000,
    active: true,
    timestamp: t0 - 1_000,
  });
  const snap1 = getSpeedSnapshot(user.id, t0);
  assert.equal(snap1.outputTokens60s, 200);
  assert.equal(snap1.currentTps, 20);

  // seedBaseline: true suppresses delta even on a session whose baseline was 0
  recordSpeedEvent({
    userId: user.id,
    hostId: "h-seed",
    hostName: "Win",
    provider: "codex",
    sessionId: "s-seed",
    active: true,
    lifecycle: true,
    timestamp: t0 - 4_000,
  });
  recordSpeedEvent({
    userId: user.id,
    hostId: "h-seed",
    hostName: "Win",
    provider: "codex",
    sessionId: "s-seed",
    cumulativeOutputTokens: 50_000,
    cumulativeTotalTokens: 90_000,
    seedBaseline: true,
    timestamp: t0 - 3_000,
  });
  const snap2 = getSpeedSnapshot(user.id, t0);
  assert.equal(snap2.outputTokens60s, 200, "seedBaseline must not spike outputTokens60s");
  recordSpeedEvent({
    userId: user.id,
    hostId: "h-seed",
    hostName: "Win",
    provider: "codex",
    sessionId: "s-seed",
    cumulativeOutputTokens: 50_150,
    cumulativeTotalTokens: 90_300,
    active: true,
    timestamp: t0 - 500,
  });
  const snap3 = getSpeedSnapshot(user.id, t0);
  assert.equal(snap3.outputTokens60s, 350, "subsequent update after seedBaseline emits real delta");
});

test("liveHostSpeedAggregator: subscriber-gated local tail + single ref-counted SSH process", async () => {
  resetSpeedTracker();
  const codexHome = path.join(tempRoot, "agg-codex");
  const claudeHome = path.join(tempRoot, "agg-claude");
  const agyBrain = path.join(tempRoot, "agg-agy");
  const codexDay = path.join(codexHome, "sessions", "2026", "12", "26");
  const claudeProj = path.join(claudeHome, "projects", "demo");
  const agyLogs = path.join(agyBrain, "conv-live-1", ".system_generated", "logs");
  fs.mkdirSync(codexDay, { recursive: true });
  fs.mkdirSync(claudeProj, { recursive: true });
  fs.mkdirSync(agyLogs, { recursive: true });

  const codexFile = path.join(codexDay, "rollout-2026-12-26-11111111-2222-3333-4444-555555555555.jsonl");
  fs.writeFileSync(
    codexFile,
    JSON.stringify({
      type: "session_meta",
      payload: { id: "11111111-2222-3333-4444-555555555555", base_instructions: { provenance: { model: "gpt-6.3-astra" } } },
    }) +
      "\n" +
      JSON.stringify({
        type: "token_usage_record",
        payload: { thread_token_usage: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500 } },
      }) +
      "\n",
  );
  const agyFile = path.join(agyLogs, "transcript_full.jsonl");
  fs.writeFileSync(agyFile, JSON.stringify({ model: "gemini-4-neon", input_tokens: 100, output_tokens: 50, total_tokens: 150 }) + "\n");

  const localHost = dbMod.insertHost(user.id, "agg-local", { name: "win", kind: "local", codexHome, claudeHome, enabled: true });
  const sshHost = dbMod.insertHost(user.id, "agg-ssh", { name: "zgca", kind: "ssh", sshTarget: "dev@zgca.invalid", enabled: true });

  let spawns = 0;
  let lastCmd = "";
  let lastStdin = "";
  let kills = 0;
  let fakeStdout: PassThrough | null = null;

  const agg = createLiveHostSpeedAggregator({
    listHosts: () => [localHost, sshHost],
    isHostOnline: (_u, hid) => hid === sshHost.id,
    agyBrainDir: agyBrain,
    pollIntervalMs: 60_000,
    stopDelayMs: 60,
    restGraceMs: 60,
    spawnSsh: (cmd, args) => {
      spawns += 1;
      lastCmd = `${cmd} ${args.join(" ")}`;
      const emitter = new EventEmitter() as ChildProcess;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      fakeStdout = stdout;
      let buf = "";
      stdin.on("data", (c) => { buf += c.toString("utf8"); });
      stdin.on("end", () => { lastStdin = buf; });
      Object.assign(emitter, {
        stdin,
        stdout,
        exitCode: null,
        kill: () => {
          kills += 1;
          (emitter as { exitCode: number | null }).exitCode = 0;
          emitter.emit("close", 0);
          return true;
        },
      });
      return emitter;
    },
  });

  // Idle before any subscriber
  assert.equal(agg.getState().running, false);
  assert.equal(spawns, 0);

  const rel1 = agg.acquireStream(user.id);
  const rel2 = agg.acquireStream(user.id);
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(agg.getState().running, true);
  assert.equal(spawns, 1, "must keep exactly one SSH tail process across subscribers");
  assert.match(lastCmd, /miniconda3\/bin.*anaconda3\/bin.*miniforge3\/bin.*\/opt\/conda\/bin/);
  assert.match(lastCmd, /sh -c .*python3 -u -.*python -u -/);
  assert.match(lastStdin, /REMOTE_SPEED_TAIL|CFG_B64/);

  // Local baseline should NOT spike tokens
  assert.equal(getSpeedSnapshot(user.id, Date.now()).outputTokens60s, 0);

  // Append real deltas to local Codex & AGY + emit SSH NDJSON line
  fs.appendFileSync(
    codexFile,
    JSON.stringify({
      type: "token_usage_record",
      payload: { thread_token_usage: { input_tokens: 1300, output_tokens: 620, total_tokens: 1920 } },
    }) + "\n",
  );
  fs.appendFileSync(agyFile, JSON.stringify({ model: "gemini-4-neon", input_tokens: 20, output_tokens: 80, total_tokens: 100 }) + "\n");
  agg.pollNow();
  fakeStdout!.write(
    JSON.stringify({
      provider: "codex",
      sessionId: "zgca-live-1",
      model: "gpt-6.2-sol",
      deltaOutputTokens: 100,
      deltaTotalTokens: 300,
      active: true,
      timestamp: Date.now(),
    }) + "\n",
  );
  await new Promise((r) => setTimeout(r, 20));

  const snap = getSpeedSnapshot(user.id, Date.now());
  assert.equal(snap.outputTokens60s, 300, "120 codex + 80 agy + 100 zgca");
  assert.ok(snap.byHost.some((h) => h.hostName === "win"));
  assert.ok(snap.byHost.some((h) => h.hostName === "zgca"));

  // Releasing 1 of 2 subscribers keeps SSH alive
  rel1();
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(kills, 0);

  // Releasing last subscriber kills SSH after grace window
  rel2();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(kills, 1);
  assert.equal(agg.getState().running, false);
});

test("collectorCodex: O(1) head+tail >320KB, 0.172+ token_usage_record, new model paths, descending dirs, SQLite fallback", () => {
  const codexHome = path.join(tempRoot, "fast-codex");
  const dOld = path.join(codexHome, "sessions", "2026", "01", "01");
  const dNew = path.join(codexHome, "sessions", "2026", "12", "26");
  fs.mkdirSync(dOld, { recursive: true });
  fs.mkdirSync(dNew, { recursive: true });

  const sid = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
  const bigPath = path.join(dNew, `rollout-2026-12-26-${sid}.jsonl`);
  const head =
    JSON.stringify({
      timestamp: "2026-12-26T01:00:00.000Z",
      type: "session_meta",
      payload: {
        id: sid,
        cwd: "/srv/demo-app",
        base_instructions: { provenance: { model: "gpt-6.3-astra" } },
      },
    }) +
    "\n" +
    JSON.stringify({
      timestamp: "2026-12-26T01:00:01.000Z",
      type: "event_msg",
      payload: { type: "user_message", message: "Ship track 4" },
    }) +
    "\n";
  // Giant middle block (> 340KB) containing a fake response_item & decoy usage that Head+Tail must skip
  const decoy = JSON.stringify({
    type: "response_item",
    payload: { type: "function_call_output", output: "x".repeat(360_000) },
  });
  const tail =
    "\n" +
    JSON.stringify({
      timestamp: "2026-12-26T01:05:00.000Z",
      type: "token_usage_record",
      payload: {
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        turn_token_usage: { input_tokens: 500, output_tokens: 80, total_tokens: 580 },
        thread_token_usage: { input_tokens: 9000, cached_input_tokens: 3000, output_tokens: 1200, total_tokens: 10200 },
        state: { collaboration_mode: { model: "gpt-6.3-astra" } },
      },
    }) +
    "\n";
  fs.writeFileSync(bigPath, head + decoy + tail);
  const st = fs.statSync(bigPath);
  assert.ok(st.size > 320 * 1024);

  const parsed = streamParseCodexRolloutFile(bigPath, st.size, sid, Math.round(st.mtimeMs));
  assert.ok(parsed);
  assert.equal(parsed.model, "gpt-6.3-astra");
  assert.equal(parsed.title, "Ship track 4");
  assert.equal(parsed.totalTokens, 10_200, "must prefer thread_token_usage over turn/usage");
  assert.equal(parsed.outputTokens, 1_200);

  // Also test collaboration_mode.model extraction
  const collabFile = path.join(dOld, "rollout-2026-01-01-cccccccc-1111-4222-8333-dddddddddddd.jsonl");
  fs.writeFileSync(
    collabFile,
    JSON.stringify({
      type: "turn_context",
      payload: { collaboration_mode: { model: "o3-pro" } },
    }) +
      "\n" +
      JSON.stringify({
        type: "token_usage_record",
        payload: { turn_token_usage: { input_tokens: 200, output_tokens: 40, total_tokens: 240 } },
      }) +
      "\n",
  );

  // Seed read-only Codex SQLite fallback (state_5.sqlite + thread_history_1.sqlite)
  const stateDb = new DatabaseSync(path.join(codexHome, "state_5.sqlite"));
  stateDb.exec(
    "CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, model TEXT, tokens_used INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER)",
  );
  stateDb
    .prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("sqlite-only-1", "/srv/zgca-proj", "SQLite Fallback Thread", "codex-mini", 42_000, 1_798_000_000_000, 1_798_000_100_000);
  stateDb.close();
  const histDb = new DatabaseSync(path.join(codexHome, "thread_history_1.sqlite"));
  histDb.exec("CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT)");
  histDb.prepare("INSERT INTO thread_turns VALUES (?, ?), (?, ?)").run("sqlite-only-1", "t1", "sqlite-only-1", "t2");
  histDb.close();

  const host = dbMod.insertHost(user.id, "fast-codex-host", { name: "win", kind: "local", codexHome, enabled: true });
  const result = collectLocalCodexUsage(host, {});
  assert.ok(result.sessions.some((s) => s.sessionId === sid && s.model === "gpt-6.3-astra" && s.totalTokens === 10_200));
  assert.ok(result.sessions.some((s) => s.sessionId.includes("cccccccc") && s.model === "o3-pro" && s.totalTokens === 240));
  const sq = result.sessions.find((s) => s.sessionId === "sqlite-only-1");
  assert.ok(sq, "SQLite-only Codex thread must be emitted");
  assert.equal(sq.model, "codex-mini");
  assert.equal(sq.totalTokens, 42_000);
  assert.equal(sq.turnCount, 2);

  // Cursor skips unchanged SQLite row
  const skippedRes = collectLocalCodexUsage(host, {
    "sqlite-only-1": [1_798_000_100_000, 42_000],
  });
  assert.equal(skippedRes.sessions.some((s) => s.sessionId === "sqlite-only-1"), false);
  assert.ok(skippedRes.skippedUnchanged >= 1);
});

test("collectorRemote + remoteScript: stdin sh -c with Conda PATH, AGY allowed, force clears SSH cursors, Python end-to-end", async () => {
  const sshHost = dbMod.insertHost(user.id, "zgca-remote", {
    name: "zgca",
    kind: "ssh",
    sshTarget: "dev@zgca.invalid",
    codexHome: "~/.codex",
    claudeHome: "~/.claude",
    enabled: true,
  });

  let capturedCmd: string[] = [];
  let capturedStdin = "";
  const res = await collectRemoteSshUsage(
    sshHost,
    { c1: [1, 2] },
    {},
    async (_cfg, cmd, stdin) => {
      capturedCmd = cmd;
      capturedStdin = stdin;
      return {
        ok: true,
        code: 0,
        timedOut: false,
        stderr: "",
        stdout: JSON.stringify({
          sessions: [
            {
              provider: "agy",
              sessionId: "agy:remote-1",
              title: "Remote AGY Task",
              workspaceLabel: "remote-ws",
              model: "gemini-4-neon",
              turnCount: 3,
              inputTokens: 1000,
              cachedInputTokens: 200,
              cacheWriteTokens: 0,
              outputTokens: 300,
              reasoningTokens: 0,
              totalTokens: 1500,
              startedAt: 1_798_000_000_000,
              lastActivityAt: 1_798_000_060_000,
              sourceMtimeMs: 1_798_000_060_000,
              sourceSize: 2048,
            },
          ],
          quotas: [],
          skippedUnchanged: 0,
          partial: false,
        }),
      };
    },
    25_000,
    undefined,
    { "agy:old": [10, 20] },
  );
  assert.equal(capturedCmd[0], "sh");
  assert.equal(capturedCmd[1], "-c");
  assert.match(capturedCmd[2]!, /miniconda3\/bin.*anaconda3\/bin.*miniforge3\/bin.*\/opt\/conda\/bin/);
  assert.match(capturedStdin, /^_EMBEDDED_PAYLOAD_B64 = "/);
  assert.equal(res.sessions.length, 1);
  assert.equal(res.sessions[0]?.provider, "agy");
  assert.equal(res.sessions[0]?.sessionId, "agy:remote-1");

  // sync.ts honors force=true on SSH cursors
  const seenPayloads: string[] = [];
  await syncUsageForUser(
    user.id,
    { hostIds: [sshHost.id], force: true },
    {
      remoteRunner: async (_cfg, _cmd, stdin) => {
        seenPayloads.push(stdin);
        return { ok: true, code: 0, timedOut: false, stderr: "", stdout: JSON.stringify({ sessions: [], quotas: [], skippedUnchanged: 0, partial: false }) };
      },
    },
  );
  const b64Match = seenPayloads[0]?.match(/^_EMBEDDED_PAYLOAD_B64 = "([^"]+)"/);
  assert.ok(b64Match?.[1]);
  const decoded = JSON.parse(Buffer.from(b64Match[1], "base64").toString("utf8")) as { codex: Record<string, unknown>; claude: Record<string, unknown>; agy: Record<string, unknown> };
  assert.deepEqual(decoded, { codex: {}, claude: {}, agy: {} });

  // Direct Python 3 execution verifies archived_sessions + SQLite + AGY
  const pyBin = ["python3", "python"].find((bin) => {
    const check = spawnSync(bin, ["--version"], { encoding: "utf8" });
    return check.status === 0 && /Python 3\./i.test(`${check.stdout}${check.stderr}`);
  });
  if (pyBin) {
    const pyCodex = path.join(tempRoot, "py-codex-r2");
    const pyClaude = path.join(tempRoot, "py-claude-r2");
    const pyAgy = path.join(tempRoot, "py-agy-r2");
    fs.mkdirSync(path.join(pyCodex, "archived_sessions"), { recursive: true });
    fs.mkdirSync(pyClaude, { recursive: true });
    fs.mkdirSync(path.join(pyAgy, "conv-py-1", ".system_generated", "logs"), { recursive: true });
    fs.writeFileSync(
      path.join(pyCodex, "archived_sessions", "rollout-2026-12-26-eeeeeeee-1111-4222-8333-ffffffffffff.jsonl"),
      JSON.stringify({ type: "session_meta", payload: { id: "eeeeeeee-1111-4222-8333-ffffffffffff", cwd: "/tmp/arch", base_instructions: { provenance: { model: "gpt-6.3-astra" } } } }) +
        "\n" +
        JSON.stringify({ type: "token_usage_record", payload: { thread_token_usage: { input_tokens: 700, output_tokens: 300, total_tokens: 1000 } } }) +
        "\n",
    );
    fs.writeFileSync(
      path.join(pyAgy, "conv-py-1", ".system_generated", "logs", "transcript_full.jsonl"),
      JSON.stringify({ model: "gemini-4-neon", input_tokens: 400, output_tokens: 100, total_tokens: 500 }) + "\n",
    );
    const script = buildRemoteUsageSyncScript({}, {}, {});
    const run = spawnSync(pyBin, ["-u", "-", pyCodex, pyClaude, pyAgy], { input: script, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout) as { sessions: Array<{ provider: string; sessionId: string; model: string | null; totalTokens: number }> };
    assert.ok(out.sessions.some((s) => s.provider === "codex" && s.model === "gpt-6.3-astra" && s.totalTokens === 1000));
    assert.ok(out.sessions.some((s) => s.provider === "agy" && s.sessionId === "agy:conv-py-1" && s.totalTokens === 500));
  }
});

test("pricingBuiltin includes gpt-6.3-astra, o1, o3-mini, o3-pro, codex-mini (57 total)", () => {
  assert.equal(DEFAULT_PRICING_CATALOG.length, 57);
  for (const model of ["gpt-6.3-astra", "o1", "o3-mini", "o3-pro", "codex-mini"]) {
    const resolved = resolveModelPrice(model, {}, {});
    assert.equal(resolved.source, "builtin", `expected builtin pricing for ${model}`);
    assert.ok((resolved.price?.inputPer1M ?? 0) > 0);
  }
});

test.after(() => {
  dbMod.db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
