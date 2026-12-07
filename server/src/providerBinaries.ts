import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderId } from "./contracts.js";
import type { HostConfig } from "./db.js";
import { env } from "./env.js";
import { resolveGatewayCodexBinary } from "./codexTerminalPrereq.js";
import { resolveWindowsNativeExecutable } from "./providers/windowsShim.js";

export interface LocalBinaryLookupOptions {
  platform?: NodeJS.Platform;
  envMap?: NodeJS.ProcessEnv;
}

const DEFAULT_COMMANDS: Record<ProviderId, string> = {
  codex: "codex",
  "claude-code": "claude",
  agy: "agy",
};

function isExplicitPath(value: string): boolean {
  return path.isAbsolute(value) || value.includes("/") || value.includes("\\");
}

function isRunnableLocalFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultCommandFor(provider: ProviderId): string {
  return DEFAULT_COMMANDS[provider];
}

function isDefaultCommandName(provider: ProviderId, command: string): boolean {
  const base = path.basename(command).toLowerCase();
  const expected = defaultCommandFor(provider);
  return (
    base === expected
    || base === `${expected}.exe`
    || base === `${expected}.com`
    || base === `${expected}.cmd`
    || base === `${expected}.bat`
  );
}

function windowsNames(command: string, extensions: readonly string[]): string[] {
  if (/\.(exe|com|cmd|bat)$/i.test(command)) return [command];
  return extensions.map((ext) => `${command}${ext}`);
}

function windowsFallbackDirs(
  provider: ProviderId,
  envMap: NodeJS.ProcessEnv,
): { native: string[]; shims: string[] } {
  const native: string[] = [];
  const shims: string[] = [];
  const home = envMap.USERPROFILE || envMap.HOME || "";
  const localAppData = envMap.LOCALAPPDATA || "";
  const appData = envMap.APPDATA || "";

  if (provider === "codex") {
    if (home) {
      native.push(path.join(home, ".codex", "bin"), path.join(home, ".local", "bin"));
      shims.push(path.join(home, ".local", "bin"));
    }
    if (appData) {
      native.push(path.join(appData, "npm"));
      shims.push(path.join(appData, "npm"));
    }
    return { native, shims };
  }

  if (provider === "claude-code") {
    if (home) {
      native.push(path.join(home, ".local", "bin"), path.join(home, ".claude", "local"));
      shims.push(path.join(home, ".local", "bin"));
    }
    if (localAppData) {
      native.push(
        path.join(localAppData, "Programs", "claude"),
        path.join(localAppData, "claude"),
      );
    }
    if (appData) {
      native.push(path.join(appData, "npm"));
      shims.push(path.join(appData, "npm"));
    }
    return { native, shims };
  }

  // AGY CLI
  if (localAppData) {
    native.push(
      path.join(localAppData, "agy", "bin"),
      path.join(localAppData, "Programs", "agy", "bin"),
      path.join(localAppData, "Programs", "agy"),
    );
  }
  if (home) {
    native.push(path.join(home, ".local", "bin"), path.join(home, ".agy", "bin"));
    shims.push(path.join(home, ".local", "bin"));
  }
  if (appData) {
    native.push(path.join(appData, "npm"));
    shims.push(path.join(appData, "npm"));
  }
  return { native, shims };
}

function posixFallbackDirs(provider: ProviderId, envMap: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  const home = envMap.HOME || os.homedir();
  if (home) {
    dirs.push(path.join(home, ".local", "bin"));
    if (provider === "codex") dirs.push(path.join(home, ".codex", "bin"));
    else if (provider === "claude-code") dirs.push(path.join(home, ".claude", "local"));
    else if (provider === "agy") dirs.push(path.join(home, ".agy", "bin"));
    dirs.push(
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".volta", "bin"),
      path.join(home, ".asdf", "shims"),
    );
  }
  dirs.push("/opt/homebrew/bin", "/usr/local/bin");
  return dirs;
}

function findInDirs(
  dirs: readonly string[],
  names: readonly string[],
  platform: NodeJS.Platform,
): string | null {
  const seen = new Set<string>();
  for (const dir of dirs) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const name of names) {
      const candidate = path.join(trimmed, name);
      if (isRunnableLocalFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

/**
 * Resolve a local provider CLI binary from PATH and standard user install
 * directories. Native executables win over Windows `.cmd`/`.bat` shims so
 * direct binaries are preferred while npm shims remain discoverable.
 */
export function resolveLocalProviderBinary(
  provider: ProviderId,
  command = defaultCommandFor(provider),
  options: LocalBinaryLookupOptions = {},
): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;

  const platform = options.platform ?? process.platform;
  const envMap = options.envMap ?? process.env;
  const pathKey = platform === "win32" ? (envMap.PATH ?? envMap.Path ?? "") : (envMap.PATH ?? "");
  const pathDirs = pathKey.split(platform === "win32" ? ";" : ":").filter(Boolean);

  if (isExplicitPath(trimmed)) {
    if (!isRunnableLocalFile(trimmed, platform)) return null;
    if (platform === "win32" && !/\.(exe|com)$/i.test(trimmed)) {
      return resolveWindowsNativeExecutable(trimmed, { platform, envPath: pathKey }) ?? trimmed;
    }
    return trimmed;
  }

  if (platform === "win32") {
    const nativeNames = windowsNames(trimmed, [".exe", ".com"]);
    const shimNames = /\.(exe|com)$/i.test(trimmed)
      ? []
      : windowsNames(trimmed, [".cmd", ".bat"]);

    const fromPathNative = findInDirs(pathDirs, nativeNames, platform);
    if (fromPathNative) return fromPathNative;

    if (isDefaultCommandName(provider, trimmed)) {
      const fallback = windowsFallbackDirs(provider, envMap);
      const fromFallbackNative = findInDirs(fallback.native, nativeNames, platform);
      if (fromFallbackNative) return fromFallbackNative;

      const fromPathShim = findInDirs(pathDirs, shimNames, platform);
      if (fromPathShim) {
        return resolveWindowsNativeExecutable(fromPathShim, { platform, envPath: pathKey }) ?? fromPathShim;
      }

      const fromFallbackShim = findInDirs(fallback.shims, shimNames, platform);
      if (fromFallbackShim) {
        return resolveWindowsNativeExecutable(fromFallbackShim, { platform, envPath: pathKey }) ?? fromFallbackShim;
      }
      return null;
    }

    const fromPathShim = findInDirs(pathDirs, shimNames, platform);
    if (fromPathShim) {
      return resolveWindowsNativeExecutable(fromPathShim, { platform, envPath: pathKey }) ?? fromPathShim;
    }
    return null;
  }

  const fromPath = findInDirs(pathDirs, [trimmed], platform);
  if (fromPath) return fromPath;

  if (isDefaultCommandName(provider, trimmed)) {
    return findInDirs(posixFallbackDirs(provider, envMap), [trimmed], platform);
  }

  return null;
}

function explicitHostBinary(
  config: HostConfig,
  provider: ProviderId,
): { configured: boolean; value: string } {
  const key =
    provider === "codex"
      ? "codexBin"
      : provider === "claude-code"
        ? "claudeBin"
        : "agyBin";
  if (
    Object.prototype.hasOwnProperty.call(config, key)
    && config[key] !== undefined
  ) {
    return { configured: true, value: String(config[key] ?? "") };
  }
  return { configured: false, value: "" };
}

function explicitEnvBinary(provider: ProviderId): { configured: boolean; value: string } {
  if (provider === "codex") {
    const hasEnv = Object.prototype.hasOwnProperty.call(process.env, "CODEX_HUB_CODEX_BIN");
    return {
      configured: true,
      value: hasEnv ? (process.env.CODEX_HUB_CODEX_BIN ?? "") : env.codexBin,
    };
  }
  const envName =
    provider === "claude-code" ? "CODEX_HUB_CLAUDE_BIN" : "CODEX_HUB_AGY_BIN";
  const bootFallback = provider === "claude-code" ? env.claudeBin : env.agyBin;
  if (Object.prototype.hasOwnProperty.call(process.env, envName)) {
    return { configured: true, value: process.env[envName] ?? "" };
  }
  if (bootFallback.trim()) {
    return { configured: true, value: bootFallback };
  }
  return { configured: false, value: "" };
}

function resolveConfiguredLocalBinary(provider: ProviderId, value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (isExplicitPath(trimmed)) return trimmed;
  if (provider === "codex") {
    return (
      resolveGatewayCodexBinary(trimmed)
      ?? resolveLocalProviderBinary("codex", trimmed)
      ?? trimmed
    );
  }
  return resolveLocalProviderBinary(provider, trimmed) ?? trimmed;
}

/**
 * Resolve the executable to probe for a Host/Provider pair.
 * - SSH/other hosts strictly require an explicit host or env binary and never
 *   sniff the Gateway's local filesystem.
 * - Local hosts honor explicit host/env overrides first (including blank values
 *   that deliberately disable probing) and auto-sniff PATH + standard install
 *   directories when unconfigured.
 */
function isWindowsBinaryPath(candidate: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(candidate) || /\.(exe|cmd|bat|ps1)$/i.test(candidate);
}

function defaultSshProviderBinary(provider: ProviderId): string {
  if (provider === "codex") return "codex";
  if (provider === "claude-code") return "claude";
  return "agy";
}

export function resolveProviderBinary(
  config: HostConfig,
  provider: ProviderId,
): string | null {
  if (config.kind === "ssh") {
    const field =
      provider === "codex"
        ? "codexBin"
        : provider === "claude-code"
          ? "claudeBin"
          : "agyBin";
    const isRemoteWindows = config.platform === "win32";
    const hasExplicitField =
      Object.prototype.hasOwnProperty.call(config, field) && config[field] !== undefined;
    if (hasExplicitField) {
      const explicit = String(config[field] ?? "").trim();
      if (!explicit) return null;
      if (!isRemoteWindows && isWindowsBinaryPath(explicit)) {
        return defaultSshProviderBinary(provider);
      }
      return explicit;
    }
    const envRaw =
      provider === "codex"
        ? env.codexBin
        : provider === "claude-code"
          ? env.claudeBin
          : env.agyBin;
    const trimmedEnv = String(envRaw ?? "").trim();
    if (trimmedEnv && (isRemoteWindows || !isWindowsBinaryPath(trimmedEnv))) {
      return trimmedEnv;
    }
    // Probe remote PATH via remotePathBootstrap for Codex, Claude, and AGY
    // without touching Gateway-local disk paths.
    return defaultSshProviderBinary(provider);
  }
  if (config.kind !== "local") {
    const raw =
      provider === "codex"
        ? config.codexBin || env.codexBin
        : provider === "claude-code"
          ? config.claudeBin || env.claudeBin
          : provider === "agy"
            ? config.agyBin || env.agyBin
            : "";
    const trimmed = String(raw ?? "").trim();
    return trimmed || null;
  }

  const hostExplicit = explicitHostBinary(config, provider);
  if (hostExplicit.configured) {
    return resolveConfiguredLocalBinary(provider, hostExplicit.value);
  }

  const envExplicit = explicitEnvBinary(provider);
  if (envExplicit.configured) {
    return resolveConfiguredLocalBinary(provider, envExplicit.value);
  }

  if (provider === "codex") {
    return (
      resolveGatewayCodexBinary("codex")
      ?? resolveLocalProviderBinary("codex", "codex")
      ?? "codex"
    );
  }
  return resolveLocalProviderBinary(provider);
}
