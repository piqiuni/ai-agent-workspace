import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ChildProcess } from "node:child_process";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-r10-speed-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "hub-data");
process.env.CODEX_HUB_SECRET = "r10-speed-test-secret";
fs.mkdirSync(process.env.CODEX_HUB_DATA, { recursive: true });

const { createLiveHostSpeedAggregator, buildRemoteTailLaunch } = await import("../src/usage/liveHostSpeedAggregator.js");
const { getSpeedSnapshot, recordSpeedEvent, resetSpeedTracker } = await import("../src/usage/speedTracker.js");
const { getCachedSshShellPlatform, resetSshShellPlatformCacheForTests, setCachedSshShellPlatform } = await import("../src/rpc/windowsSsh.js");

const sshConfig = (target: string) => ({ kind: "ssh", name: target, enabled: true, sshTarget: target }) as never;

function fakeChild(stderrText: string, code: number): { child: ChildProcess; stdin: string[] } {
  const stdin: string[] = [];
  const ee = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const out = new PassThrough();
  const err = new PassThrough();
  const sin = new PassThrough();
  sin.on("data", (d) => stdin.push(String(d)));
  ee.stdout = out; ee.stderr = err; ee.stdin = sin; ee.kill = () => true;
  setTimeout(() => { err.write(stderrText); err.end(); out.end(); ee.emit("close", code); }, 5);
  return { child: ee as unknown as ChildProcess, stdin };
}

test("unknown platform: cmd.exe-style failure seeds win32 cache and relaunches once with PowerShell launcher", async () => {
  resetSshShellPlatformCacheForTests();
  const cfg = sshConfig("piqiuni-r10");
  assert.equal(getCachedSshShellPlatform(cfg), null);
  const commands: string[] = [];
  const agg = createLiveHostSpeedAggregator({
    listHosts: () => [{ id: "h-win", config: cfg } as never],
    isHostOnline: () => true,
    spawnSsh: (_cmd, args) => {
      commands.push(args[args.length - 1]!);
      return commands.length === 1
        ? fakeChild("'sh' is not recognized as an internal or external command,\r\noperable program or batch file.", 1).child
        : fakeChild("", 0).child;
    },
    pollIntervalMs: 60_000,
  });
  const release = agg.acquireStream("u1");
  agg.pollNow();
  await new Promise((r) => setTimeout(r, 60));
  release();
  agg.stopAll();
  assert.equal(commands.length, 2, "exactly one relaunch");
  assert.notEqual(commands[0], commands[1]);
  assert.equal(getCachedSshShellPlatform(cfg), "win32");
  assert.match(commands[1]!, /powershell/i);
});

test("known win32 platform launches PowerShell directly; posix stays posix", () => {
  resetSshShellPlatformCacheForTests();
  const cfg = sshConfig("zgca-r10");
  assert.doesNotMatch(buildRemoteTailLaunch(cfg).command, /powershell/i);
  setCachedSshShellPlatform(cfg, "win32");
  assert.match(buildRemoteTailLaunch(cfg).command, /powershell/i);
});

test("SSH transport failure (code 255) does not seed win32", async () => {
  resetSshShellPlatformCacheForTests();
  const cfg = sshConfig("zgca-down-r10");
  let launches = 0;
  const agg = createLiveHostSpeedAggregator({
    listHosts: () => [{ id: "h-lin", config: cfg } as never],
    isHostOnline: () => true,
    spawnSsh: () => { launches += 1; return fakeChild("ssh: connect to host zgca port 22: Connection refused", 255).child; },
    pollIntervalMs: 60_000,
  });
  const release = agg.acquireStream("u1");
  agg.pollNow();
  await new Promise((r) => setTimeout(r, 40));
  release(); agg.stopAll();
  assert.equal(launches, 1);
  assert.equal(getCachedSshShellPlatform(cfg), null);
});

test("concurrency is never 0 while TPS > 0, per host and overall", () => {
  resetSpeedTracker();
  const now = 1_800_000_000_000;
  // Token-inferred session whose `active` flag already lapsed but whose tokens are inside the TPS window.
  for (const [hostId, name] of [["win", "win"], ["piqiuni", "piqiuni"], ["zgca", "zgca"]] as const) {
    recordSpeedEvent({ userId: "u1", hostId, hostName: name, provider: "codex", sessionId: `s-${hostId}`, deltaOutputTokens: 80, deltaTotalTokens: 80, active: true, timestamp: now - 2_000 });
  }
  recordSpeedEvent({ userId: "u1", hostId: "zgca", hostName: "zgca", provider: "codex", sessionId: "s-zgca", active: false, timestamp: now - 1_000 });
  const snap = getSpeedSnapshot("u1", now);
  assert.ok(snap.currentTps > 0);
  assert.ok(snap.activeConcurrency > 0, "global concurrency must be > 0 when TPS > 0");
  for (const h of snap.byHost) {
    if (h.currentTps > 0) assert.ok(h.activeConcurrency > 0, `host ${h.hostId} shows TPS but 0 concurrency`);
  }
  assert.equal(snap.byHost.length, 3);
  const sum = snap.byHost.reduce((n, h) => n + h.activeConcurrency, 0);
  assert.equal(sum, snap.activeConcurrency, "per-host concurrency sums to the global counter");
});

test("no active sessions: both concurrency and TPS are 0", () => {
  resetSpeedTracker();
  const snap = getSpeedSnapshot("nobody", 1_800_000_000_000);
  assert.equal(snap.activeConcurrency, 0);
  assert.equal(snap.currentTps, 0);
});
