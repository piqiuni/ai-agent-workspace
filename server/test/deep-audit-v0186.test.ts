import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-deep-audit-v0186-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "deep-audit-v0186-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { getSpeedSnapshot, resetSpeedTracker } = await import("../src/usage/speedTracker.js");
const {
  buildRemoteSpeedTailScript,
  createLiveHostSpeedAggregator,
} = await import("../src/usage/liveHostSpeedAggregator.js");
const {
  buildRemoteStatWithZstFallbackScript,
  buildRemoteZstdWindowScript,
  isZstdRolloutPath,
  localStatWithZstFallback,
  readLocalZstdWindow,
} = await import("../src/rolloutZstd.js");
const { clearLocalRolloutMissCache, findLocalRolloutPath } = await import("../src/sessions/read.js");
const { sampleLocalNetwork } = await import("../src/telemetryNet.js");

const user = dbMod.createUser({
  id: "user-audit-v0186",
  username: "audit-v0186",
  passwordHash: authMod.hashPassword("pw"),
  role: "member",
});

test.after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* SQLite WAL handle may stay open briefly on Windows */
  }
});

test("liveHostSpeedAggregator ignores stale 0-byte AGY presence locks while keeping recent and non-empty locks", () => {
  resetSpeedTracker();
  const base = path.join(tempRoot, "locks-local");
  const codexHome = path.join(base, "codex");
  const claudeHome = path.join(base, "claude");
  const agyBrain = path.join(base, "agy-brain");
  const agyPresence = path.join(base, "agy-presence");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(claudeHome, { recursive: true });
  fs.mkdirSync(agyBrain, { recursive: true });
  fs.mkdirSync(agyPresence, { recursive: true });

  const now = 1_800_000_000_000;
  const staleLock = path.join(agyPresence, "stale-zero-1.lock");
  const freshZeroLock = path.join(agyPresence, "fresh-zero-2.lock");
  const nonEmptyLock = path.join(agyPresence, "non-empty-3.lock");
  fs.writeFileSync(staleLock, "");
  fs.utimesSync(staleLock, new Date(now - 600_000), new Date(now - 600_000));
  fs.writeFileSync(freshZeroLock, "");
  fs.utimesSync(freshZeroLock, new Date(now - 30_000), new Date(now - 30_000));
  fs.writeFileSync(nonEmptyLock, "12345");
  fs.utimesSync(nonEmptyLock, new Date(now - 600_000), new Date(now - 600_000));

  const host = dbMod.insertHost(user.id, "v0186-lock-host", {
    name: "win",
    kind: "local",
    codexHome,
    claudeHome,
    enabled: true,
  });
  const agg = createLiveHostSpeedAggregator({
    listHosts: () => [host],
    agyBrainDir: agyBrain,
    agyPresenceDir: agyPresence,
    now: () => now,
  });
  const release = agg.acquireStream(user.id);
  try {
    agg.pollNow();
    const snap = getSpeedSnapshot(user.id, now);
    const activeIds = new Set(snap.activeSessions.filter((s) => s.active).map((s) => s.sessionId));
    assert.equal(activeIds.has("agy:stale-zero-1"), false, "stale 0-byte lock must not count as active");
    assert.equal(activeIds.has("agy:fresh-zero-2"), true, "fresh 0-byte lock must remain active");
    assert.equal(activeIds.has("agy:non-empty-3"), true, "non-empty lock must remain active");
  } finally {
    release();
    agg.stopAll();
  }
});

test("remote speed tail Python script skips stale unlocked 0-byte AGY locks", () => {
  const pyBin = ["python3", "python"].find((bin) => {
    const check = spawnSync(bin, ["--version"], { encoding: "utf8" });
    return check.status === 0 && /Python 3\./i.test(`${check.stdout}${check.stderr}`);
  });
  if (!pyBin) return;

  const base = path.join(tempRoot, "locks-py");
  const agyBrain = path.join(base, "brain");
  const agyPresence = path.join(base, "presence");
  fs.mkdirSync(agyBrain, { recursive: true });
  fs.mkdirSync(agyPresence, { recursive: true });

  const staleLock = path.join(agyPresence, "py-stale-zero.lock");
  const nonEmptyLock = path.join(agyPresence, "py-non-empty.lock");
  fs.writeFileSync(staleLock, "");
  const old = new Date(Date.now() - 600_000);
  fs.utimesSync(staleLock, old, old);
  fs.writeFileSync(nonEmptyLock, "999");

  const script = buildRemoteSpeedTailScript({ name: "zgca", kind: "ssh" }).replace(
    /if __name__ == "__main__":[\s\S]*$/,
    "",
  );
  const harness = `${script}\nprint(json.dumps(sorted(scan_agy_locks(${JSON.stringify(agyBrain)}, time.time()))))\n`;
  const run = spawnSync(pyBin, ["-u", "-"], { input: harness, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const found = JSON.parse(run.stdout) as string[];
  assert.deepEqual(found, ["py-non-empty"]);
});

test("rolloutZstd decompresses local .jsonl.zst windows and builds safe remote script", async () => {
  assert.equal(isZstdRolloutPath("/a/b/rollout.jsonl.zst"), true);
  assert.equal(isZstdRolloutPath("/a/b/rollout.jsonl"), false);

  const zstdCompress = (zlib as unknown as { zstdCompressSync?: (buf: Buffer) => Buffer }).zstdCompressSync;
  if (typeof zstdCompress === "function") {
    const file = path.join(tempRoot, "rollout-sample.jsonl.zst");
    const lines = [
      JSON.stringify({ type: "session_meta", payload: { id: "s-zst" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "first" }] } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "second" }] } }),
    ].join("\n") + "\n";
    fs.writeFileSync(file, zstdCompress(Buffer.from(lines, "utf8")));

    const oneTurn = await readLocalZstdWindow(file, 1, 1024 * 1024, 256 * 1024, '"type":"task_started"');
    assert.equal(oneTurn.coveredFromStart, false);
    assert.equal(oneTurn.text.includes("second"), true);
    assert.equal(oneTurn.text.includes("first"), false);

    const allTurns = await readLocalZstdWindow(file, 5, 1024 * 1024, 256 * 1024, '"type":"task_started"');
    assert.equal(allTurns.coveredFromStart, true);
    assert.equal(allTurns.text.includes("first"), true);
    assert.equal(allTurns.text.includes("second"), true);
  }

  const remoteScript = buildRemoteZstdWindowScript("/homes/u/rollout.jsonl.zst", 80, 12 * 1024 * 1024, 2 * 1024 * 1024, '"type":"task_started"');
  assert.match(remoteScript, /miniconda3\/bin\/zstd/);
  assert.match(remoteScript, /import zstandard/);
  const b64Match = remoteScript.match(/b64decode\("([^"]+)"\)/);
  assert.ok(b64Match, "remote script must embed base64-encoded python slicer");
  const decodedPy = Buffer.from(b64Match[1]!, "base64").toString("utf8");
  assert.match(decodedPy, /__SOVREL_FULL__/);
  assert.match(decodedPy, /if not data: sys\.exit\(1\)/);

  const statScript = buildRemoteStatWithZstFallbackScript("/homes/u/rollout.jsonl", true);
  assert.match(statScript, /\$\{p\}\.zst/);
  assert.match(statScript, /z=1/);
  const noFallbackScript = buildRemoteStatWithZstFallbackScript("/homes/u/rollout.jsonl.zst", false);
  assert.doesNotMatch(noFallbackScript, /\$\{p\}\.zst/);

  // localStatWithZstFallback prefers .jsonl and falls back to .jsonl.zst when only compressed exists.
  const zstOnlyBase = path.join(tempRoot, "fallback-only.jsonl");
  assert.equal(await localStatWithZstFallback(zstOnlyBase), "missing");
  fs.writeFileSync(`${zstOnlyBase}.zst`, "zstd-placeholder");
  const fallbackHit = await localStatWithZstFallback(zstOnlyBase);
  assert.ok(fallbackHit && fallbackHit !== "missing");
  assert.equal(fallbackHit.resolvedPath, `${zstOnlyBase}.zst`);
  fs.writeFileSync(zstOnlyBase, "plain-jsonl");
  const plainHit = await localStatWithZstFallback(zstOnlyBase);
  assert.ok(plainHit && plainHit !== "missing");
  assert.equal(plainHit.resolvedPath, zstOnlyBase);

  // findLocalRolloutPath falls back to .jsonl.zst and prefers .jsonl.
  clearLocalRolloutMissCache();
  const codexHome = path.join(tempRoot, "codex-home-zst");
  const dayDir = path.join(codexHome, "sessions", "2026", "12", "30");
  fs.mkdirSync(dayDir, { recursive: true });
  const zstId = "01999999-aaaa-bbbb-cccc-000000000001";
  const zstRollout = path.join(dayDir, `rollout-2026-12-30T00-00-00-${zstId}.jsonl.zst`);
  fs.writeFileSync(zstRollout, "compressed");
  assert.equal(findLocalRolloutPath(codexHome, zstId), zstRollout);
  const plainRollout = path.join(dayDir, `rollout-2026-12-30T00-00-00-${zstId}.jsonl`);
  fs.writeFileSync(plainRollout, "plain");
  assert.equal(findLocalRolloutPath(codexHome, zstId), plainRollout);
});

test("sampleLocalNetwork win32 uses single .NET NetworkInterface command and computes rates", async () => {
  const calls: string[] = [];
  const runner = async (_cmd: string, args: string[]) => {
    calls.push(args.join(" "));
    return {
      ok: true,
      stdout: JSON.stringify([
        { Name: "WLAN", ReceivedBytes: 2_000_000, SentBytes: 500_000, ReceiveLinkSpeed: 1_000_000_000 },
        { Name: "vEthernet (WSL)", ReceivedBytes: 1_000, SentBytes: 2_000, ReceiveLinkSpeed: 10_000_000_000 },
      ]),
      stderr: "",
      code: 0,
      timedOut: false,
    };
  };

  const sample = await sampleLocalNetwork({
    platform: "win32",
    runner,
    now: 2_000,
    previous: { interfaceName: "WLAN", rxBytes: 1_000_000, txBytes: 250_000, at: 1_000 },
  });
  assert.equal(calls.length, 1, "win32 network probe must run in a single PowerShell call");
  assert.match(calls[0]!, /NetworkInterface/);
  assert.equal(sample.telemetry?.interfaceName, "WLAN");
  assert.equal(sample.telemetry?.rxBytesPerSec, 1_000_000);
  assert.equal(sample.telemetry?.txBytesPerSec, 250_000);
  assert.equal(sample.telemetry?.linkSpeedMbps, 1000);
});
