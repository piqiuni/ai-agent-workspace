import fs from "node:fs";
import os from "node:os";
import type { HostCaseSensitivity, HostPathErrorCode, HostPlatform } from "./contracts.js";
import type { HostConfig } from "./db.js";
import {
  normalizeHostAbsolutePath,
} from "./hostPath.js";
import { classifyProbeFailure } from "./probe.js";
import {
  runRemoteAsync,
  type RemoteAsyncResult,
} from "./rpc/host-connection.js";
import {
  encodePowerShellJsonArg,
  getCachedSshShellPlatform,
  isWindowsAbsolutePath,
  looksLikeWindowsShellFailure,
  runWindowsPowerShellRemote,
  setCachedSshShellPlatform,
  stripUtf8Bom,
} from "./rpc/windowsSsh.js";

/**
 * A bounded, read-only statement from a Host adapter about one path.
 *
 * This module never guesses a remote Host's platform from the Gateway OS. Local
 * Hosts report the Gateway's own semantics because the Gateway is that Host's
 * adapter. SSH Hosts ask the Host itself. WS and Agent Hosts have no verified
 * path-report capability yet and must answer `platform_unsupported`.
 */
export class HostPathReportError extends Error {
  readonly code: HostPathErrorCode;

  constructor(code: HostPathErrorCode, message: string) {
    super(message);
    this.name = "HostPathReportError";
    this.code = code;
  }
}

export interface HostPathReport {
  hostRoot: string;
  platform: HostPlatform;
  caseSensitivity: HostCaseSensitivity;
  homePath: string | null;
}

export interface HostPathReportRuntime {
  /** Test seam for deterministic SSH fixtures. */
  runRemoteAsync?: (
    config: HostConfig,
    command: string[],
    timeoutMs?: number,
    connectTimeoutSeconds?: number,
  ) => Promise<RemoteAsyncResult>;
}

const SSH_REPORT_SCRIPT = `
set -e
root=$1
if [ ! -e "$root" ]; then
  printf 'missing\\n'
  exit 3
fi
if [ ! -d "$root" ]; then
  printf 'missing\\n'
  exit 3
fi
if [ ! -r "$root" ] || [ ! -x "$root" ]; then
  printf 'permission_denied\\n'
  exit 4
fi
cd -- "$root" || exit 4
printf 'root=%s\\n' "$(pwd -P)"
printf 'platform=%s\\n' "$(uname -s)"
printf 'home=%s\\n' "$HOME"
`;

function buildWindowsPathReportScript(root: string): string {
  const payload = encodePowerShellJsonArg({ root });
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    `$cfg = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${payload}')) | ConvertFrom-Json`,
    "$root = [string]$cfg.root",
    "try {",
    "  if (-not (Test-Path -LiteralPath $root -PathType Container)) { Write-Output 'missing'; exit 3 }",
    "  $item = Get-Item -LiteralPath $root -Force",
    "  if (-not $item.PSIsContainer) { Write-Output 'missing'; exit 3 }",
    "  $null = [System.IO.Directory]::EnumerateFileSystemEntries($item.FullName) | Select-Object -First 1",
    "} catch [System.UnauthorizedAccessException] {",
    "  Write-Output 'permission_denied'",
    "  exit 4",
    "}",
    "$homePath = if ($env:USERPROFILE) { $env:USERPROFILE } elseif ($env:HOME) { $env:HOME } else { '' }",
    "Write-Output ('root=' + $item.FullName)",
    "Write-Output 'platform=win32'",
    "Write-Output ('home=' + $homePath)",
  ].join("\n");
}

function controlCharacters(value: string): boolean {
  return /[\u0000-\u001f]/.test(value);
}

function normalizeReport(
  root: string,
  platform: HostPlatform,
  caseSensitivity: HostCaseSensitivity,
  homePath: string | null,
): HostPathReport {
  const semantics = { platform, caseSensitivity, homePath };
  return {
    hostRoot: normalizeHostAbsolutePath(root, semantics),
    platform,
    caseSensitivity,
    homePath,
  };
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
}

function localReport(root: string): HostPathReport {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(root, { throwIfNoEntry: false });
  } catch (error) {
    if (isPermissionError(error)) {
      throw new HostPathReportError(
        "permission_denied",
        "permission denied accessing workspace root on this host",
      );
    }
    throw new HostPathReportError(
      "path_unverified",
      "workspace root cannot be inspected on this host",
    );
  }
  if (!stat?.isDirectory()) {
    throw new HostPathReportError(
      "path_unverified",
      "workspace root does not exist as a directory on this host",
    );
  }
  let canonical: string;
  try {
    canonical =
      typeof fs.realpathSync.native === "function"
        ? fs.realpathSync.native(root)
        : fs.realpathSync(root);
    fs.accessSync(
      canonical,
      process.platform === "win32"
        ? fs.constants.R_OK
        : fs.constants.R_OK | fs.constants.X_OK,
    );
  } catch (error) {
    if (isPermissionError(error)) {
      throw new HostPathReportError(
        "permission_denied",
        "permission denied accessing workspace root on this host",
      );
    }
    throw new HostPathReportError(
      "path_unverified",
      "workspace root does not exist as a directory on this host",
    );
  }
  const platform: HostPlatform = process.platform === "win32" ? "win32" : "posix";
  const caseSensitivity: HostCaseSensitivity =
    platform === "win32" ? "insensitive" : process.platform === "darwin" ? "unknown" : "sensitive";
  const home = os.homedir();
  return normalizeReport(canonical, platform, caseSensitivity, home || null);
}

function sshPlatform(value: string): {
  platform: HostPlatform;
  caseSensitivity: HostCaseSensitivity;
} {
  const name = value.trim().toLowerCase();
  if (!name) return { platform: "unknown", caseSensitivity: "unknown" };
  if (/^(mingw|msys|cygwin)/.test(name) || name === "win32" || name === "windows") {
    return { platform: "win32", caseSensitivity: "insensitive" };
  }
  if (name === "darwin") return { platform: "posix", caseSensitivity: "unknown" };
  if (/^(linux|freebsd|openbsd|netbsd|dragonfly)/.test(name)) {
    return { platform: "posix", caseSensitivity: "sensitive" };
  }
  return { platform: "unknown", caseSensitivity: "unknown" };
}

function parseLines(stdout: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of stripUtf8Bom(stdout).split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    values.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return values;
}

async function sshReport(
  config: HostConfig,
  root: string,
  runtime: HostPathReportRuntime,
): Promise<HostPathReport> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  const runWindows = () =>
    runWindowsPowerShellRemote(config, buildWindowsPathReportScript(root), {
      timeoutMs: 20_000,
      connectTimeoutSeconds: 10,
      runner: runtime.runRemoteAsync,
    });
  let result: RemoteAsyncResult;
  const cached = getCachedSshShellPlatform(config);
  if (cached === "win32" || (cached === null && isWindowsAbsolutePath(root))) {
    result = await runWindows();
    if (result.ok || result.code === 3 || result.code === 4) {
      setCachedSshShellPlatform(config, "win32");
    }
  } else {
    result = await run(config, ["sh", "-c", SSH_REPORT_SCRIPT, "sh", root], 20_000, 10);
    if (result.ok || result.code === 3 || result.code === 4) {
      setCachedSshShellPlatform(config, "posix");
    } else if (looksLikeWindowsShellFailure(result)) {
      result = await runWindows();
      if (result.ok || result.code === 3 || result.code === 4) {
        setCachedSshShellPlatform(config, "win32");
      }
    }
  }
  if (result.code === 3) {
    throw new HostPathReportError(
      "path_unverified",
      "workspace root does not exist as a directory on this host",
    );
  }
  if (result.code === 4) {
    throw new HostPathReportError(
      "permission_denied",
      "permission denied accessing workspace root on this host",
    );
  }
  if (!result.ok) {
    const classified = classifyProbeFailure(result.stderr || "", "");
    if (classified.kind === "auth-required" || classified.kind === "host-key") {
      throw new HostPathReportError("host_auth_required", classified.detail);
    }
    throw new HostPathReportError(
      "host_offline",
      result.timedOut ? "host path report timed out" : "host path report failed",
    );
  }

  const values = parseLines(result.stdout);
  const reportedRoot = values.get("root") ?? "";
  const platformName = values.get("platform") ?? "";
  const reportedHome = values.get("home") ?? "";
  if (!reportedRoot) {
    throw new HostPathReportError("invalid_path", "host did not report a workspace root");
  }
  const { platform, caseSensitivity } = sshPlatform(platformName);
  if (platform === "unknown") {
    throw new HostPathReportError(
      "platform_unknown",
      "host did not report a supported path platform",
    );
  }
  return normalizeReport(
    reportedRoot,
    platform,
    caseSensitivity,
    reportedHome.trim() === "" ? null : reportedHome,
  );
}

export async function reportHostPath(
  config: HostConfig,
  root: string,
  runtime: HostPathReportRuntime = {},
): Promise<HostPathReport> {
  if (typeof root !== "string" || root.trim() === "") {
    throw new HostPathReportError("invalid_path", "workspace root must be a non-empty string");
  }
  if (controlCharacters(root)) {
    throw new HostPathReportError(
      "invalid_path",
      "workspace root must not contain control characters",
    );
  }

  if (config.kind === "local") return localReport(root);
  if (config.kind === "ssh") return sshReport(config, root, runtime);
  throw new HostPathReportError(
    "platform_unsupported",
    `${config.kind} hosts do not support verified path reports yet`,
  );
}
