import type { HostConfig } from "../db.js";
import { classifySshFailure } from "../sshFailure.js";
import {
  runRemoteAsync,
  runRemoteRawAsync,
  type RemoteAsyncLimits,
  type RemoteAsyncResult,
} from "./host-remote-exec.js";

export type SshShellPlatform = "posix" | "win32";

const SSH_SHELL_CACHE_TTL_MS = 10 * 60_000;
const SSH_SHELL_CACHE_MAX_ENTRIES = 256;

interface CachedShellPlatform {
  platform: SshShellPlatform;
  expiresAt: number;
}

const shellPlatformCache = new Map<string, CachedShellPlatform>();

export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

export function encodePowerShellJsonArg(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

export function buildPowerShellSshArgs(script: string): string[] {
  return [
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    encodePowerShellCommand(script),
  ];
}

const WINDOWS_STDIN_LOADER_SCRIPT =
  "$ProgressPreference='SilentlyContinue';" +
  "$b=[Console]::In.ReadToEnd().Trim();" +
  "if($b){Invoke-Expression([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b)))}";

export function buildPowerShellStdinSshArgs(): string[] {
  return [
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    encodePowerShellCommand(WINDOWS_STDIN_LOADER_SCRIPT),
  ];
}

export function buildPowerShellStdinSshRawCommand(): string {
  return buildPowerShellStdinSshArgs().join(" ");
}

export function buildPowerShellSshRawCommand(script: string): string {
  return buildPowerShellSshArgs(script).join(" ");
}

export function stripUtf8Bom(value: string): string {
  return value.replace(/^\uFEFF/, "");
}

export function isWindowsAbsolutePath(value: string): boolean {
  const trimmed = String(value ?? "").trim();
  return /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed);
}

/**
 * Detect cmd.exe or PowerShell rejecting the POSIX PATH/nvm bootstrap wrapper
 * or a POSIX command (`sh`, `python3`, etc.). Never classifies SSH transport,
 * timeout, or authentication failures as a Windows shell.
 */
export function looksLikeWindowsShellFailure(result: RemoteAsyncResult): boolean {
  if (result.timedOut || result.ok || result.code === null || result.code === 255) {
    return false;
  }
  const stderr = result.stderr || "";
  if (classifySshFailure(stderr)) return false;
  return (
    /is not recognized as an internal or external command/i.test(stderr) ||
    /was unexpected at this time/i.test(stderr) ||
    /the syntax of the command is incorrect/i.test(stderr) ||
    /the filename, directory name, or volume label syntax is incorrect/i.test(stderr) ||
    /not recognized as the name of a cmdlet/i.test(stderr) ||
    /missing closing ['")\]}] in (?:expression|statement block)/i.test(stderr) ||
    /不是内部或外部命令/.test(stderr) ||
    /命令语法不正确/.test(stderr) ||
    /文件名、目录名或卷标语法不正确/.test(stderr) ||
    /此时不应有/.test(stderr) ||
    /无法将.*识别为 cmdlet/.test(stderr) ||
    /#<\s*CLIXML/i.test(stderr) ||
    /schemas\.microsoft\.com\/powershell\//i.test(stderr) ||
    /FullyQualifiedErrorId\s*:\s*(?:ParserError|CommandNotFoundException)/i.test(stderr) ||
    (result.code === 1 &&
      (/(?:^|\r?\n)['"]true['"]\s+[^\r\n]*[\u0080-\uffff]/m.test(stderr) ||
        /(?:^|\r?\n)Der Befehl "true"\s+/m.test(stderr) ||
        /(?:^|\r?\n)'true'\s+n'est pas reconnu/im.test(stderr) ||
        /(?:^|\r?\n)"true"\s+no se reconoce/im.test(stderr)))
  );
}

function cacheKey(config: HostConfig): string | null {
  if (config.kind !== "ssh") return null;
  const target = String(config.sshTarget ?? "").trim();
  if (!target) return null;
  return `${target}|${config.sshPort ?? 22}|${config.sshKeyPath ?? ""}|${config.sshKnownHostsPath ?? ""}`;
}

export function getCachedSshShellPlatform(
  config: HostConfig,
  now = Date.now(),
): SshShellPlatform | null {
  if (config.kind !== "ssh") return null;
  if (config.platform === "win32" || config.platform === "posix") {
    return config.platform;
  }
  const key = cacheKey(config);
  if (!key) return null;
  const entry = shellPlatformCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    shellPlatformCache.delete(key);
    return null;
  }
  return entry.platform;
}

export function setCachedSshShellPlatform(
  config: HostConfig,
  platform: SshShellPlatform,
  now = Date.now(),
): void {
  const key = cacheKey(config);
  if (!key) return;
  if (!shellPlatformCache.has(key) && shellPlatformCache.size >= SSH_SHELL_CACHE_MAX_ENTRIES) {
    const oldest = shellPlatformCache.keys().next().value;
    if (oldest !== undefined) shellPlatformCache.delete(oldest);
  }
  shellPlatformCache.set(key, {
    platform,
    expiresAt: now + SSH_SHELL_CACHE_TTL_MS,
  });
}

export function clearCachedSshShellPlatform(config: HostConfig): void {
  const key = cacheKey(config);
  if (key) shellPlatformCache.delete(key);
}

export function resetSshShellPlatformCacheForTests(): void {
  shellPlatformCache.clear();
}

export type WindowsSshRunner = (
  config: HostConfig,
  command: string[],
  timeoutMs?: number,
  connectTimeoutSeconds?: number,
  signal?: AbortSignal,
) => Promise<RemoteAsyncResult>;

export async function runWindowsPowerShellRemote(
  config: HostConfig,
  script: string,
  options: {
    timeoutMs?: number;
    connectTimeoutSeconds?: number;
    signal?: AbortSignal;
    limits?: RemoteAsyncLimits;
    runner?: WindowsSshRunner;
  } = {},
): Promise<RemoteAsyncResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const connectTimeoutSeconds = options.connectTimeoutSeconds ?? 10;
  const result =
    options.runner && options.runner !== runRemoteAsync
      ? await options.runner(
          config,
          buildPowerShellSshArgs(script),
          timeoutMs,
          connectTimeoutSeconds,
          options.signal,
        )
      : await runRemoteRawAsync(
          config,
          buildPowerShellStdinSshRawCommand(),
          timeoutMs,
          connectTimeoutSeconds,
          options.signal,
          options.limits,
          `${Buffer.from(script, "utf8").toString("base64")}\n`,
        );
  if (
    !result.ok &&
    result.code === 127 &&
    !result.timedOut &&
    !classifySshFailure(result.stderr || "")
  ) {
    clearCachedSshShellPlatform(config);
  }
  return result;
}
