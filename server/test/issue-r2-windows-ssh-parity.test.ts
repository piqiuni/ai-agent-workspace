import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import type { HostConfig, HostRow } from "../src/db.js";
import type { RemoteAsyncResult } from "../src/rpc/host-remote-exec.js";
import {
  buildWindowsPythonPowerShellScript,
  resetSshShellPlatformCacheForTests,
  getCachedSshShellPlatform,
} from "../src/rpc/windowsSsh.js";
import {
  AGY_DECODE_URI_PY,
  clearRemoteAgyDiscoveryCache,
  discoverRemoteAgySessions,
} from "../src/sessions/remoteAgySessions.js";
import { fetchRemotePaseoSnapshot, clearRemotePaseoCache } from "../src/sessions/remotePaseoSessions.js";
import { collectRemoteSshUsage } from "../src/usage/collectorRemote.js";
import { buildRemoteTailLaunch, buildRemotePythonStdinCommand } from "../src/usage/liveHostSpeedAggregator.js";

const winCfg: HostConfig = { name: "piqiuni", kind: "ssh", sshTarget: "piqiuni@10.100.70.248", sshPort: 22, platform: "win32" };
const posixCfg: HostConfig = { name: "zgca", kind: "ssh", sshTarget: "zgca", sshPort: 22, platform: "posix" };
const unknownCfg: HostConfig = { name: "auto", kind: "ssh", sshTarget: "auto-host", sshPort: 22 };

function innerPython(stdin: string): string {
  const ps = Buffer.from(stdin.trim(), "base64").toString("utf8");
  return Buffer.from(/FromBase64String\('([^']+)'\)/.exec(ps)![1]!, "base64").toString("utf8");
}

const ok = (stdout: string): RemoteAsyncResult => ({ ok: true, stdout, stderr: "", code: 0, timedOut: false });
const cmdFail: RemoteAsyncResult = {
  ok: false,
  stdout: "",
  stderr: "'python3' is not recognized as an internal or external command,",
  code: 1,
  timedOut: false,
};

test("agy discovery on win32 uses PowerShell encoded command, not python3", async () => {
  clearRemoteAgyDiscoveryCache();
  const calls: string[][] = [];
  const items = await discoverRemoteAgySessions(winCfg, {
    fresh: true,
    runRemoteAsync: async (_c: HostConfig, cmd: string[]) => {
      calls.push(cmd);
      return ok(JSON.stringify({ sessions: [{ cid: "abcdef12-0000", title: "t", cwd: "C:/Projects/stm32", updatedAt: 1 }] }));
    },
  } as never);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]![0], "powershell.exe");
  assert.ok(calls[0]!.includes("-EncodedCommand"));
  assert.equal(items[0]?.cwd, "C:/Projects/stm32");
});

test("unknown platform falls back to win32 after cmd.exe failure; posix stays python3", async () => {
  resetSshShellPlatformCacheForTests();
  clearRemoteAgyDiscoveryCache();
  const calls: string[][] = [];
  await discoverRemoteAgySessions(unknownCfg, {
    fresh: true,
    runRemoteAsync: async (_c: HostConfig, cmd: string[]) => {
      calls.push(cmd);
      return cmd[0] === "python3" ? cmdFail : ok('{"sessions":[]}');
    },
  } as never);
  assert.deepEqual(calls.map((c) => c[0]), ["python3", "powershell.exe"]);
  assert.equal(getCachedSshShellPlatform(unknownCfg), "win32");

  resetSshShellPlatformCacheForTests();
  clearRemoteAgyDiscoveryCache();
  const posixCalls: string[][] = [];
  await discoverRemoteAgySessions(posixCfg, {
    fresh: true,
    runRemoteAsync: async (_c: HostConfig, cmd: string[]) => {
      posixCalls.push(cmd);
      return ok('{"sessions":[]}');
    },
  } as never);
  assert.equal(posixCalls.length, 1);
  assert.deepEqual(posixCalls[0]!.slice(0, 2), ["python3", "-c"]);
});

test("paseo discovery on win32 goes through PowerShell", async () => {
  clearRemotePaseoCache();
  const calls: string[][] = [];
  await fetchRemotePaseoSnapshot(winCfg, {
    fresh: true,
    runRemoteAsync: async (_c: HostConfig, cmd: string[]) => {
      calls.push(cmd);
      return ok('{"present": false}');
    },
  } as never);
  assert.equal(calls[0]![0], "powershell.exe");
});

test("windows python wrapper: argv prelude, python/py -3 candidates, 127 when missing", () => {
  const script = buildWindowsPythonPowerShellScript("print('hi')", ["a b", "", "é"]);
  assert.match(script, /'py','-3'/);
  assert.match(script, /exit \$code/);
  assert.match(script, /python not found/);
  const b64 = /FromBase64String\('([^']+)'\)/.exec(script)![1]!;
  const py = Buffer.from(b64, "base64").toString("utf8");
  assert.match(py, /__sv_sys\.argv = \["-","a b","","\\u00e9"\]/);
  assert.ok(py.endsWith("print('hi')"));
});

test("decode_uri handles file:///C:/, drive paths, UNC and POSIX", (t) => {
  const py = spawnSync("python", ["-c", "print(1)"], { encoding: "utf8" });
  if (py.status !== 0) return t.skip("python not available");
  const prog = `import re, urllib.parse\n${AGY_DECODE_URI_PY}\nimport json\nprint(json.dumps([decode_uri(x) for x in ["file:///C:/Projects/stm32","file:///c%3A/My%20Dir","C:\\\\Users\\\\x","C:/x","/home/u/p","file:///home/u/p","relative/p",None]]))`;
  const r = spawnSync("python", ["-c", prog], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [
    "C:/Projects/stm32",
    "c:/My Dir",
    "C:\\Users\\x",
    "C:/x",
    "/home/u/p",
    "/home/u/p",
    null,
    null,
  ]);
});

test("tail launch: win32 uses raw powershell + base64 stdin; posix unchanged", () => {
  const win = buildRemoteTailLaunch(winCfg);
  assert.match(win.command, /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand /);
  assert.match(innerPython(win.stdin), /CFG_B64/);
  const posix = buildRemoteTailLaunch(posixCfg);
  assert.equal(posix.command, buildRemotePythonStdinCommand(posixCfg));
  assert.match(posix.stdin, /^CFG_B64 = /);
});

test("usage collector: win32 uses PowerShell stdin loader; posix keeps sh -c", async () => {
  const host = (config: HostConfig): HostRow =>
    ({ id: "h", userId: "u", config, createdAt: 0, updatedAt: 0 }) as unknown as HostRow;
  const seen: { cmd: string[]; stdin: string }[] = [];
  const runner = async (_c: HostConfig, cmd: string[], stdin: string) => {
    seen.push({ cmd, stdin });
    return { ok: false, stdout: "", stderr: "", code: 1, timedOut: false };
  };
  await collectRemoteSshUsage(host(winCfg), {}, {}, runner);
  assert.equal(seen[0]!.cmd[0], "powershell.exe");
  const decoded = Buffer.from(seen[0]!.stdin.trim(), "base64").toString("utf8");
  assert.match(decoded, /Get-Command/);
  assert.match(innerPython(seen[0]!.stdin), /argv = \["-","~\/\.codex","~\/\.claude"/);
  await collectRemoteSshUsage(host(posixCfg), {}, {}, runner);
  assert.deepEqual(seen[1]!.cmd.slice(0, 2), ["sh", "-c"]);
});

