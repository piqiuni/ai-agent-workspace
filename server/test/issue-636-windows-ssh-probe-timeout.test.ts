import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue-636-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "hub-data");
fs.mkdirSync(process.env.CODEX_HUB_DATA, { recursive: true });

const dbMod = await import("../src/db.js");
const {
  WINDOWS_SSH_PROBE_OVERALL_TIMEOUT_MS,
  WINDOWS_SSH_PROBE_TIMEOUT_MS,
  clearProviderProbes,
  probeProvider,
  resetInMemoryProviderProbeCacheForTests,
} = await import("../src/provider-probe.js");
const {
  getCachedSshShellPlatform,
  resetSshShellPlatformCacheForTests,
} = await import("../src/rpc/windowsSsh.js");

import type { HostConfig, HostRow } from "../src/db.js";
import type { RemoteAsyncResult } from "../src/rpc/host-remote-exec.js";

function makeSshHost(id: string): HostRow {
  const config: HostConfig = {
    name: `Windows OpenSSH fixture ${id}`,
    kind: "ssh",
    sshTarget: `${id}.example.test`,
    sshPort: 22,
    codexBin: "codex",
  };
  return {
    id,
    userId: "issue-636-user",
    config,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  };
}

const CMD_FAIL_EN: RemoteAsyncResult = {
  ok: false,
  stdout: "",
  stderr:
    "'sh' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n",
  code: 1,
  timedOut: false,
};

after(() => {
  try {
    dbMod.db.close();
  } catch {
    /* db may already be closed */
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("#636 cold SSH cmd.exe failure caches win32 immediately even when winProbe times out", async () => {
  resetSshShellPlatformCacheForTests();
  resetInMemoryProviderProbeCacheForTests();
  const host = makeSshHost("win-cache-on-timeout");
  const seenPass1: string[][] = [];
  const seenPass2: string[][] = [];

  try {
    assert.equal(getCachedSshShellPlatform(host.config), null);

    const first = await probeProvider(host.userId, host, "codex", {
      force: true,
      runner: async (_cfg, command) => {
        seenPass1.push(command);
        if (command[0] !== "powershell.exe") return CMD_FAIL_EN;
        return {
          ok: false,
          stdout: "",
          stderr: "provider probe timed out",
          code: null,
          timedOut: true,
        };
      },
    });

    assert.equal(first.availability, "unknown");
    assert.equal(first.errorKind, "timeout");
    assert.deepEqual(seenPass1.map((cmd) => cmd[0]), ["codex", "powershell.exe"]);
    assert.equal(getCachedSshShellPlatform(host.config), "win32");

    const second = await probeProvider(host.userId, host, "codex", {
      force: true,
      runner: async (_cfg, command) => {
        seenPass2.push(command);
        return {
          ok: true,
          stdout: JSON.stringify({
            found: true,
            exitCode: 0,
            versionText: "codex-cli 0.172.0",
            authExit: 0,
            authText: "Logged in using ChatGPT",
          }),
          stderr: "",
          code: 0,
          timedOut: false,
        };
      },
    });

    assert.deepEqual(seenPass2.map((cmd) => cmd[0]), ["powershell.exe"]);
    assert.equal(second.availability, "available");
    assert.equal(second.loginStatus, "authenticated");
    assert.equal(second.version, "0.172.0");
  } finally {
    clearProviderProbes(host.userId, host.id);
    resetSshShellPlatformCacheForTests();
    resetInMemoryProviderProbeCacheForTests();
  }
});

test("#636 cold SSH still caches win32 when overallTimeoutMs aborts winProbe mid-flight", async () => {
  resetSshShellPlatformCacheForTests();
  resetInMemoryProviderProbeCacheForTests();
  const host = makeSshHost("win-cache-on-overall-timeout");
  const seenPass2: string[][] = [];

  try {
    const first = await probeProvider(host.userId, host, "codex", {
      force: true,
      overallTimeoutMs: 60,
      runner: async (_cfg, command, _timeoutMs, signal) => {
        if (command[0] !== "powershell.exe") return CMD_FAIL_EN;
        return new Promise<RemoteAsyncResult>((resolve) => {
          const onAbort = () =>
            resolve({
              ok: false,
              stdout: "",
              stderr: "aborted",
              code: null,
              timedOut: true,
            });
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    });

    assert.equal(first.availability, "unknown");
    assert.equal(first.errorKind, "timeout");
    assert.equal(getCachedSshShellPlatform(host.config), "win32");

    await probeProvider(host.userId, host, "codex", {
      force: true,
      runner: async (_cfg, command) => {
        seenPass2.push(command);
        return {
          ok: true,
          stdout: JSON.stringify({
            found: true,
            exitCode: 0,
            versionText: "codex-cli 0.172.0",
            authExit: 0,
            authText: "Logged in using ChatGPT",
          }),
          stderr: "",
          code: 0,
          timedOut: false,
        };
      },
    });

    assert.deepEqual(seenPass2.map((cmd) => cmd[0]), ["powershell.exe"]);
  } finally {
    clearProviderProbes(host.userId, host.id);
    resetSshShellPlatformCacheForTests();
    resetInMemoryProviderProbeCacheForTests();
  }
});

test("#636 winProbe uses WINDOWS_SSH_PROBE_TIMEOUT_MS by default and respects smaller overallTimeoutMs", async () => {
  resetSshShellPlatformCacheForTests();
  resetInMemoryProviderProbeCacheForTests();
  const host = makeSshHost("win-timeout-budget");
  const okPayload: RemoteAsyncResult = {
    ok: true,
    stdout: JSON.stringify({
      found: true,
      exitCode: 0,
      versionText: "codex-cli 0.172.0",
      authExit: 0,
      authText: "Logged in using ChatGPT",
    }),
    stderr: "",
    code: 0,
    timedOut: false,
  };

  try {
    assert.equal(WINDOWS_SSH_PROBE_TIMEOUT_MS, 18_000);
    assert.equal(WINDOWS_SSH_PROBE_OVERALL_TIMEOUT_MS, 22_000);

    const coldTimeouts: Array<{ cmd: string; timeoutMs: number }> = [];
    await probeProvider(host.userId, host, "codex", {
      force: true,
      runner: async (_cfg, command, timeoutMs) => {
        coldTimeouts.push({ cmd: command[0] ?? "", timeoutMs });
        if (command[0] !== "powershell.exe") return CMD_FAIL_EN;
        return okPayload;
      },
    });
    assert.deepEqual(coldTimeouts.map((entry) => entry.cmd), ["codex", "powershell.exe"]);
    assert.equal(coldTimeouts[0]?.timeoutMs, 8_000);
    assert.equal(coldTimeouts[1]?.timeoutMs, WINDOWS_SSH_PROBE_TIMEOUT_MS);

    const warmTimeouts: Array<{ cmd: string; timeoutMs: number }> = [];
    await probeProvider(host.userId, host, "codex", {
      force: true,
      runner: async (_cfg, command, timeoutMs) => {
        warmTimeouts.push({ cmd: command[0] ?? "", timeoutMs });
        return okPayload;
      },
    });
    assert.deepEqual(warmTimeouts.map((entry) => entry.cmd), ["powershell.exe"]);
    assert.equal(warmTimeouts[0]?.timeoutMs, WINDOWS_SSH_PROBE_TIMEOUT_MS);

    const boundedTimeouts: Array<{ cmd: string; timeoutMs: number }> = [];
    await probeProvider(host.userId, host, "codex", {
      force: true,
      overallTimeoutMs: 5_000,
      runner: async (_cfg, command, timeoutMs) => {
        boundedTimeouts.push({ cmd: command[0] ?? "", timeoutMs });
        return okPayload;
      },
    });
    assert.deepEqual(boundedTimeouts.map((entry) => entry.cmd), ["powershell.exe"]);
    assert.ok(boundedTimeouts[0]!.timeoutMs > 0);
    assert.ok(boundedTimeouts[0]!.timeoutMs <= 5_000);
  } finally {
    clearProviderProbes(host.userId, host.id);
    resetSshShellPlatformCacheForTests();
    resetInMemoryProviderProbeCacheForTests();
  }
});
