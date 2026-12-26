import assert from "node:assert/strict";
import test from "node:test";

import type { HostConfig, HostRow } from "../src/db.js";
import { listHostDirectoryEntries, searchHostFilesByCwd } from "../src/hostFiles.js";
import { reportHostPath } from "../src/hostPathReport.js";
import {
  probeProvider,
  resetInMemoryProviderProbeCacheForTests,
} from "../src/provider-probe.js";
import { runRemoteRawAsync, type RemoteAsyncResult } from "../src/rpc/host-remote-exec.js";
import {
  buildPowerShellSshArgs,
  buildPowerShellStdinSshRawCommand,
  clearCachedSshShellPlatform,
  encodePowerShellJsonArg,
  getCachedSshShellPlatform,
  isWindowsAbsolutePath,
  looksLikeWindowsShellFailure,
  resetSshShellPlatformCacheForTests,
  runWindowsPowerShellRemote,
  setCachedSshShellPlatform,
} from "../src/rpc/windowsSsh.js";
import { parseRemoteTelemetry } from "../src/telemetry.js";
import {
  buildWindowsProviderProbeScript,
  parseWindowsProviderProbeResult,
} from "../src/windowsSshProbe.js";
import { runRemoteTelemetryProbe } from "../src/windowsSshTelemetry.js";
import { buildWorkspaceReadOnlyPreview } from "../src/workspacePreview.js";

const SSH_CONFIG: HostConfig = {
  name: "Windows SSH Fixture",
  kind: "ssh",
  sshTarget: "win-host.example.test",
  sshPort: 22,
};

const SSH_HOST: HostRow = {
  id: "host-win-ssh-540",
  userId: "user-win-ssh-540",
  config: SSH_CONFIG,
  createdAt: 1_800_000_000_000,
  updatedAt: 1_800_000_000_000,
};

const CMD_FAIL_EN: RemoteAsyncResult = {
  ok: false,
  stdout: "",
  stderr: "'sh' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n",
  code: 1,
  timedOut: false,
};

const CMD_FAIL_ZH: RemoteAsyncResult = {
  ok: false,
  stdout: "",
  stderr: "'PATH' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。\r\n",
  code: 1,
  timedOut: false,
};

function decodeEncodedCommand(command: string[]): string {
  assert.equal(command[0], "powershell.exe");
  assert.equal(command[1], "-NoProfile");
  assert.equal(command[2], "-NonInteractive");
  assert.equal(command[3], "-EncodedCommand");
  return Buffer.from(command[4]!, "base64").toString("utf16le");
}

function extractJsonPayload(script: string): unknown {
  const match = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script);
  assert.ok(match, "PowerShell script must pass input via base64 JSON payload");
  return JSON.parse(Buffer.from(match[1]!, "base64").toString("utf8"));
}

test("windows shell failure detector recognizes EN/ZH cmd.exe errors and rejects SSH auth/network failures", () => {
  assert.equal(looksLikeWindowsShellFailure(CMD_FAIL_EN), true);
  assert.equal(looksLikeWindowsShellFailure(CMD_FAIL_ZH), true);
  assert.equal(
    looksLikeWindowsShellFailure({
      ok: false,
      stdout: "",
      stderr: "Permission denied (publickey,password).",
      code: 255,
      timedOut: false,
    }),
    false,
  );
  assert.equal(
    looksLikeWindowsShellFailure({
      ok: false,
      stdout: "",
      stderr: "ssh: connect to host win-host.example.test port 22: Connection timed out",
      code: 255,
      timedOut: true,
    }),
    false,
  );
  assert.equal(
    looksLikeWindowsShellFailure({
      ok: false,
      stdout: "",
      stderr: "Permission denied (publickey).",
      code: 1,
      timedOut: false,
    }),
    false,
  );
  assert.equal(isWindowsAbsolutePath("C:\\Work\\repo"), true);
  assert.equal(isWindowsAbsolutePath("D:/Work/repo"), true);
  assert.equal(isWindowsAbsolutePath("\\\\server\\share\\repo"), true);
  assert.equal(isWindowsAbsolutePath("/home/dev/repo"), false);
  assert.equal(buildPowerShellSshArgs("Write-Output 'ok'")[0], "powershell.exe");
  assert.ok(encodePowerShellJsonArg({ a: "1" }).length > 0);
  assert.ok(buildPowerShellStdinSshRawCommand().length < 1000);
});

test("windows shell failure detector handles non-UTF8 mojibake, other locales, and PowerShell CLIXML without false positives", () => {
  assert.equal(
    looksLikeWindowsShellFailure({
      ok: false,
      stdout: "",
      stderr: "ϵͳ\uFFFDҲ\uFFFD\uFFFD\uFFFDָ\uFFFD\uFFFD\uFFFD\uFFFD·\uFFFD\uFFFD\r\n'true' \uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\r\n",
      code: 1,
      timedOut: false,
    }),
    true,
  );
  assert.equal(
    looksLikeWindowsShellFailure({
      ok: false,
      stdout: "",
      stderr: 'Der Befehl "true" ist entweder falsch geschrieben oder konnte nicht gefunden werden.\r\n',
      code: 1,
      timedOut: false,
    }),
    true,
  );
  assert.equal(
    looksLikeWindowsShellFailure({
      ok: false,
      stdout: "",
      stderr: '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"></Objs>',
      code: 1,
      timedOut: false,
    }),
    true,
  );
  assert.equal(
    looksLikeWindowsShellFailure({
      ok: false,
      stdout: "",
      stderr: "sh: foo: command not found\n",
      code: 127,
      timedOut: false,
    }),
    false,
  );
  assert.equal(
    looksLikeWindowsShellFailure({
      ok: false,
      stdout: "",
      stderr: "sh: 1: Syntax error: Unterminated quoted string\n",
      code: 2,
      timedOut: false,
    }),
    false,
  );
  // POSIX false-positive guards (P1-1)
  assert.equal(
    looksLikeWindowsShellFailure({
      ok: false,
      stdout: "",
      stderr: "error: invalid value 'true' for --flag\n",
      code: 1,
      timedOut: false,
    }),
    false,
  );
  assert.equal(
    looksLikeWindowsShellFailure({
      ok: false,
      stdout: "",
      stderr: "expected 'true' or 'false'\n",
      code: 1,
      timedOut: false,
    }),
    false,
  );
  assert.equal(
    looksLikeWindowsShellFailure({
      ok: false,
      stdout: "missing closing brace in output\n",
      stderr: "lint failed\n",
      code: 1,
      timedOut: false,
    }),
    false,
  );
});

test("generated Windows PowerShell scripts guard where.exe errors, hidden -Force paths, BOM-free UTF-8, and empty/single Get-ChildItem results", async () => {
  const probeScript = buildWindowsProviderProbeScript("claude-code", "claude");
  assert.match(probeScript, /\$ProgressPreference = 'SilentlyContinue'/);
  assert.match(probeScript, /New-Object System\.Text\.UTF8Encoding\(\$false\)/);
  assert.match(probeScript, /Get-Item -LiteralPath \$bin -Force/);
  assert.match(probeScript, /\$ErrorActionPreference = 'Continue'\s*\n\s*\$whereLines = @\(\)\s*\n\s*try \{ \$whereLines = @\(where\.exe \$bin 2>\$null\) \}/);

  resetSshShellPlatformCacheForTests();
  let capturedListScript = "";
  await listHostDirectoryEntries(SSH_CONFIG, "C:\\Work\\empty", {
    runRemoteAsync: async (_cfg, command) => {
      capturedListScript = decodeEncodedCommand(command);
      return {
        ok: true,
        stdout: "\uFEFF" + JSON.stringify({
          path: "C:\\Work\\empty",
          parentPath: "C:\\Work",
          homePath: "C:\\Users\\Fixture",
          entries: [],
          truncated: false,
        }),
        stderr: "",
        code: 0,
        timedOut: false,
      };
    },
  });
  assert.match(capturedListScript, /\$ProgressPreference = 'SilentlyContinue'/);
  assert.match(capturedListScript, /New-Object System\.Text\.UTF8Encoding\(\$false\)/);
  assert.match(capturedListScript, /Get-Item -LiteralPath \$targetIn -Force/);
  assert.match(capturedListScript, /\$children = @\(Get-ChildItem -LiteralPath \$target -Force -ErrorAction Stop\)/);
  assert.match(capturedListScript, /if \(\$null -eq \$entry\) \{ continue \}/);
  assert.match(capturedListScript, /entries = @\(\$slice\)/);

  const singleObj = await listHostDirectoryEntries(SSH_CONFIG, "C:\\Work\\one", {
    runRemoteAsync: async () => ({
      ok: true,
      stdout: JSON.stringify({
        path: "C:\\Work\\one",
        parentPath: "C:\\Work",
        homePath: "C:\\Users\\Fixture",
        entries: {
          name: "only.txt",
          path: "C:\\Work\\one\\only.txt",
          kind: "file",
          size: 5,
          mtimeMs: 1_800_000_000_000,
        },
        truncated: false,
      }),
      stderr: "",
      code: 0,
      timedOut: false,
    }),
  });
  assert.equal(Array.isArray(singleObj.entries), true);
  assert.equal(singleObj.entries.length, 1);
  assert.equal(singleObj.entries[0]?.name, "only.txt");
});

test("Windows SSH telemetry falls back on cmd.exe failure, caches win32, and parses win32 metrics", async () => {
  resetSshShellPlatformCacheForTests();
  const seen: string[][] = [];
  const winStdout = [
    "platform=win32",
    "cpu_count=8",
    "cpu_percent=23.4",
    "cpu_model=Fixture CPU 4C8T",
    "memory_total_kb=16000000",
    "memory_available_kb=8000000",
    "disk_mount=C:\\",
    "disk_total_kb=500000000",
    "disk_available_kb=100000000",
    "uptime_sec=12345",
    "gpu_pci=Fixture GPU",
  ].join("\r\n");
  const runPosix = async (_cfg: HostConfig, command: string[]): Promise<RemoteAsyncResult> => {
    seen.push(command);
    if (command[0] === "sh") return CMD_FAIL_EN;
    const script = decodeEncodedCommand(command);
    assert.match(script, /Win32_OperatingSystem/);
    return { ok: true, stdout: winStdout, stderr: "", code: 0, timedOut: false };
  };
  const first = await runRemoteTelemetryProbe(SSH_CONFIG, "uname -s", undefined, { runPosix });
  assert.equal(first.ok, true);
  assert.equal(seen.length, 2);
  assert.equal(getCachedSshShellPlatform(SSH_CONFIG), "win32");

  const parsed = parseRemoteTelemetry(first.stdout, 1_800_000_000_000);
  assert.equal(parsed.status, "fresh");
  assert.equal(parsed.cpuCount, 8);
  assert.equal(parsed.cpuPercent, 23.4);
  assert.equal(parsed.load1, null);
  assert.equal(parsed.memory?.totalBytes, 16_000_000 * 1024);
  assert.equal(parsed.disk?.mount, "C:\\");
  assert.equal(parsed.uptimeSec, 12345);
  assert.equal(parsed.gpu?.name, "Fixture GPU");

  const second = await runRemoteTelemetryProbe(SSH_CONFIG, "uname -s", undefined, { runPosix });
  assert.equal(second.ok, true);
  assert.equal(seen.length, 3);
  assert.equal(seen[2]?.[0], "powershell.exe");

  // POSIX host regression remains intact.
  resetSshShellPlatformCacheForTests();
  const linuxRes = await runRemoteTelemetryProbe(SSH_CONFIG, "uname -s", undefined, {
    runPosix: async () => ({
      ok: true,
      stdout: [
        "platform=Linux",
        "load1=1.25",
        "cpu_count=4",
        "memory_total_kb=8000000",
        "memory_available_kb=4000000",
        "disk_mount=/",
        "disk_total_kb=100000000",
        "disk_available_kb=50000000",
      ].join("\n"),
      stderr: "",
      code: 0,
      timedOut: false,
    }),
  });
  const linuxParsed = parseRemoteTelemetry(linuxRes.stdout, 1_800_000_000_000);
  assert.equal(linuxParsed.status, "fresh");
  assert.equal(linuxParsed.load1, 1.25);
  assert.equal(getCachedSshShellPlatform(SSH_CONFIG), "posix");
});

test("Windows SSH provider probe discovers codex/agy, reports missing claude-code, and avoids injection", async () => {
  resetSshShellPlatformCacheForTests();
  resetInMemoryProviderProbeCacheForTests();

  const trickyScript = buildWindowsProviderProbeScript("codex", "codex & whoami; $(id) 'quoted'");
  assert.equal(trickyScript.includes("& whoami"), false);
  assert.deepEqual(extractJsonPayload(trickyScript), {
    provider: "codex",
    binary: "codex & whoami; $(id) 'quoted'",
  });

  const runner = async (_cfg: HostConfig, command: string[]): Promise<RemoteAsyncResult> => {
    if (command[0] !== "powershell.exe") return CMD_FAIL_ZH;
    const payload = extractJsonPayload(decodeEncodedCommand(command)) as { provider: string };
    if (payload.provider === "codex") {
      return {
        ok: true,
        stdout: JSON.stringify({
          found: true,
          exitCode: 0,
          versionText: "codex-cli 0.169.0-alpha.11.1",
          authExit: 0,
          authText: "Logged in using ChatGPT",
        }),
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }
    if (payload.provider === "agy") {
      return {
        ok: true,
        stdout: JSON.stringify({
          found: true,
          exitCode: 0,
          versionText: "1.6.3",
          authExit: 1,
          authText: "",
          whoamiExit: 0,
          whoamiText: "user@example.test",
        }),
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }
    return {
      ok: true,
      stdout: JSON.stringify({ found: false, exitCode: 127, versionText: "" }),
      stderr: "",
      code: 0,
      timedOut: false,
    };
  };

  const codex = await probeProvider(SSH_HOST.userId, SSH_HOST, "codex", { force: true, runner });
  assert.equal(codex.availability, "available");
  assert.equal(codex.version, "0.169.0-alpha.11.1");
  assert.equal(codex.loginStatus, "authenticated");

  const agy = await probeProvider(SSH_HOST.userId, SSH_HOST, "agy", { force: true, runner });
  assert.equal(agy.availability, "available");
  assert.equal(agy.version, "1.6.3");
  assert.equal(agy.loginStatus, "authenticated");

  const claude = await probeProvider(SSH_HOST.userId, SSH_HOST, "claude-code", { force: true, runner });
  assert.equal(claude.availability, "missing");
  assert.equal(claude.version, null);
  assert.equal(claude.errorKind, "cli-missing");

  const authFail = parseWindowsProviderProbeResult("codex", {
    ok: false,
    stdout: "",
    stderr: "Permission denied (publickey).",
    code: 255,
    timedOut: false,
  });
  assert.equal(authFail.availability, "unknown");
  assert.equal(authFail.errorKind, "auth-required");

  // AGY 1.6.4 on Windows SSH uses `login --status` without leaking email identity.
  const agyScript = buildWindowsProviderProbeScript("agy", "agy");
  assert.match(agyScript, /login --status/);
  const agy164Authed = parseWindowsProviderProbeResult("agy", {
    ok: true,
    stdout: JSON.stringify({
      found: true,
      exitCode: 0,
      versionText: "1.6.4",
      loginStatusExit: 0,
      loginStatusText: "Signed in as fixture-win-agy@example.test (Google OAuth).",
      authExit: null,
      authText: "",
      whoamiExit: null,
      whoamiText: "",
    }),
    stderr: "",
    code: 0,
    timedOut: false,
  });
  assert.equal(agy164Authed.availability, "available");
  assert.equal(agy164Authed.version, "1.6.4");
  assert.equal(agy164Authed.loginStatus, "authenticated");
  assert.doesNotMatch(JSON.stringify(agy164Authed), /fixture-win-agy@example\.test|Google OAuth/i);

  const agy164LoggedOut = parseWindowsProviderProbeResult("agy", {
    ok: true,
    stdout: JSON.stringify({
      found: true,
      exitCode: 0,
      versionText: "1.6.4",
      loginStatusExit: 1,
      loginStatusText: "Not signed in.",
      authExit: null,
      authText: "",
      whoamiExit: null,
      whoamiText: "",
    }),
    stderr: "",
    code: 0,
    timedOut: false,
  });
  assert.equal(agy164LoggedOut.loginStatus, "unauthenticated");
});

test("Windows SSH path report, directory preview, and fuzzy search pass metacharacter paths safely via base64 JSON", async () => {
  resetSshShellPlatformCacheForTests();
  const specialRoot = "C:\\Work Space\\repo & $env 'q' \"d\";|中文";

  const report = await reportHostPath(SSH_CONFIG, specialRoot, {
    runRemoteAsync: async (_cfg, command) => {
      const payload = extractJsonPayload(decodeEncodedCommand(command));
      assert.deepEqual(payload, { root: specialRoot });
      return {
        ok: true,
        stdout: `root=${specialRoot}\r\nplatform=win32\r\nhome=C:\\Users\\Fixture\r\n`,
        stderr: "",
        code: 0,
        timedOut: false,
      };
    },
  });
  assert.equal(report.platform, "win32");
  assert.equal(report.caseSensitivity, "insensitive");
  assert.equal(report.hostRoot, specialRoot);
  assert.equal(report.homePath, "C:\\Users\\Fixture");

  const listing = await listHostDirectoryEntries(SSH_CONFIG, specialRoot, {
    query: "read",
    limit: 20,
    runRemoteAsync: async (_cfg, command) => {
      const payload = extractJsonPayload(decodeEncodedCommand(command));
      assert.deepEqual(payload, { raw: specialRoot, query: "read", limit: 20 });
      return {
        ok: true,
        stdout: JSON.stringify({
          path: specialRoot,
          parentPath: "C:\\Work Space",
          homePath: "C:\\Users\\Fixture",
          entries: [
            { name: "README.md", path: `${specialRoot}\\README.md`, kind: "file", size: 42, mtimeMs: 1_800_000_000_000 },
          ],
          truncated: false,
        }),
        stderr: "",
        code: 0,
        timedOut: false,
      };
    },
  });
  assert.equal(listing.entries.length, 1);
  assert.equal(listing.entries[0]?.name, "README.md");

  const preview = await buildWorkspaceReadOnlyPreview(
    { workspaceId: "ws-1", hostId: SSH_HOST.id, cwd: specialRoot, mapping: null },
    SSH_CONFIG,
    {
      runRemoteAsync: async (_cfg, command) => {
        assert.equal(command[0], "powershell.exe");
        return {
          ok: true,
          stdout: JSON.stringify({
            path: specialRoot,
            parentPath: "C:\\Work Space",
            homePath: "C:\\Users\\Fixture",
            entries: [
              { name: "notes.txt", path: `${specialRoot}\\notes.txt`, kind: "file", size: 12, mtimeMs: 1_800_000_000_000 },
            ],
            truncated: false,
          }),
          stderr: "",
          code: 0,
          timedOut: false,
        };
      },
    },
  );
  assert.equal(preview.readOnly, true);
  assert.equal(preview.pathAuthority, "preview_only");
  assert.equal(preview.summary.fileCount, 1);

  setCachedSshShellPlatform(SSH_CONFIG, "win32");
  try {
    const hits = await searchHostFilesByCwd(
      SSH_CONFIG,
      specialRoot,
      "read",
      10,
      async (_cfg, command) => {
        assert.deepEqual(extractJsonPayload(decodeEncodedCommand(command)), {
          root: specialRoot,
          query: "read",
          limit: 10,
        });
        return {
          ok: true,
          stdout: "\uFEFF" + JSON.stringify({
            files: [{ path: "docs/README.md", root: specialRoot, name: "README.md" }],
          }),
          stderr: "",
          code: 0,
          timedOut: false,
        };
      },
    );
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.path, "docs/README.md");
  } finally {
    resetSshShellPlatformCacheForTests();
  }
});

test("cached posix platform is not overridden by Windows path input, BOM is stripped, and cache self-heals on exit 127", async () => {
  resetSshShellPlatformCacheForTests();
  try {
    // Port normalization (undefined === 22)
    const defaultPortCfg: HostConfig = { name: "Default Port", kind: "ssh", sshTarget: "win-host.example.test" };
    setCachedSshShellPlatform(defaultPortCfg, "posix", 1_000);
    assert.equal(getCachedSshShellPlatform(SSH_CONFIG, 1_500), "posix");
    assert.equal(getCachedSshShellPlatform(SSH_CONFIG, 1_000 + 10 * 60_000 + 1), null);

    // Explicit config.platform takes precedence
    const explicitWin: HostConfig = { ...SSH_CONFIG, platform: "win32" };
    assert.equal(getCachedSshShellPlatform(explicitWin, 1_500), "win32");

    // Cached posix must NOT route Windows-looking path to powershell.exe
    setCachedSshShellPlatform(SSH_CONFIG, "posix");
    const listCommands: string[] = [];
    await assert.rejects(
      () =>
        listHostDirectoryEntries(SSH_CONFIG, "C:\\NotOnPosix", {
          runRemoteAsync: async (_cfg, cmd) => {
            listCommands.push(cmd[0] ?? "");
            return { ok: false, stdout: "", stderr: "not found", code: 2, timedOut: false };
          },
        }),
    );
    assert.deepEqual(listCommands, ["python3"]);

    const reportCommands: string[] = [];
    await assert.rejects(
      () =>
        reportHostPath(SSH_CONFIG, "C:\\NotOnPosix", {
          runRemoteAsync: async (_cfg, cmd) => {
            reportCommands.push(cmd[0] ?? "");
            return { ok: false, stdout: "", stderr: "missing", code: 3, timedOut: false };
          },
        }),
    );
    assert.deepEqual(reportCommands, ["sh"]);

    // BOM stripping in reportHostPath, parseRemoteTelemetry, and parseWindowsProviderProbeResult
    clearCachedSshShellPlatform(SSH_CONFIG);
    const bomReport = await reportHostPath(SSH_CONFIG, "C:\\Work\\repo", {
      runRemoteAsync: async () => ({
        ok: true,
        stdout: "\uFEFFroot=C:\\Work\\repo\r\nplatform=win32\r\nhome=C:\\Users\\Fixture\r\n",
        stderr: "",
        code: 0,
        timedOut: false,
      }),
    });
    assert.equal(bomReport.platform, "win32");
    assert.equal(bomReport.hostRoot, "C:\\Work\\repo");

    const bomTelemetry = parseRemoteTelemetry(
      "\uFEFFplatform=win32\r\ncpu_count=4\r\ncpu_percent=12.5\r\nmemory_total_kb=8000\r\nmemory_available_kb=4000\r\ndisk_total_kb=10000\r\ndisk_available_kb=5000\r\n",
      1_800_000_000_000,
    );
    assert.equal(bomTelemetry.status, "fresh");
    assert.equal(bomTelemetry.cpuCount, 4);

    // Self-heal cached win32 on exit 127 from powershell.exe missing
    setCachedSshShellPlatform(SSH_CONFIG, "win32");
    const healed = await runWindowsPowerShellRemote(SSH_CONFIG, "Write-Output ok", {
      runner: async () => ({
        ok: false,
        stdout: "",
        stderr: "powershell.exe: command not found",
        code: 127,
        timedOut: false,
      }),
    });
    assert.equal(healed.code, 127);
    assert.equal(getCachedSshShellPlatform(SSH_CONFIG), null);
  } finally {
    resetSshShellPlatformCacheForTests();
  }
});

test("runRemoteRawAsync rejects invalid inputs and probe parser handles code 255 and JSON/text auth", async () => {
  await assert.rejects(() =>
    runRemoteRawAsync({ name: "local", kind: "local" }, "echo ok"),
  );
  await assert.rejects(() => runRemoteRawAsync(SSH_CONFIG, "   "));
  await assert.rejects(() => runRemoteRawAsync(SSH_CONFIG, "echo\u0000ok"));

  const unreachable = parseWindowsProviderProbeResult("codex", {
    ok: false,
    stdout: "",
    stderr: "ssh: connect to host example.test port 22: Connection refused",
    code: 255,
    timedOut: false,
  });
  assert.equal(unreachable.availability, "unknown");
  assert.equal(unreachable.errorKind, "unreachable");

  const jsonAuth = parseWindowsProviderProbeResult("claude-code", {
    ok: true,
    stdout: "\uFEFF" + JSON.stringify({
      found: true,
      exitCode: 0,
      versionText: "claude 1.2.3",
      authExit: 0,
      authText: JSON.stringify({ loggedIn: true }),
    }),
    stderr: "",
    code: 0,
    timedOut: false,
  });
  assert.equal(jsonAuth.availability, "available");
  assert.equal(jsonAuth.version, "1.2.3");
  assert.equal(jsonAuth.loginStatus, "authenticated");

  const jsonUnauth = parseWindowsProviderProbeResult("claude-code", {
    ok: true,
    stdout: JSON.stringify({
      found: true,
      exitCode: 0,
      versionText: "claude 1.2.3",
      authExit: 0,
      authText: JSON.stringify({ loggedIn: false }),
    }),
    stderr: "",
    code: 0,
    timedOut: false,
  });
  assert.equal(jsonUnauth.loginStatus, "unauthenticated");

  const textUnauth = parseWindowsProviderProbeResult("codex", {
    ok: true,
    stdout: JSON.stringify({
      found: true,
      exitCode: 0,
      versionText: "codex-cli 0.169.0",
      authExit: 0,
      authText: "Not logged in",
    }),
    stderr: "",
    code: 0,
    timedOut: false,
  });
  assert.equal(textUnauth.loginStatus, "unauthenticated");
});
