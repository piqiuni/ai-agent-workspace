import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ensureDataDir, env } from "./env.js";
import {
  prepareWindowsSpawn,
  resolveWindowsNativeExecutable,
} from "./providers/windowsShim.js";

const VERSION_TOKEN = /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?/g;
const VERSION_GROUP = "(\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.+-]+)?)";
/** `codex --version` and plain CLI handshakes. */
const PLAIN_CODEX_VERSION = new RegExp(`^codex(?:-cli|_cli)? ${VERSION_GROUP}$`, "i");
/** Structured user agents such as `codex_hub/0.172.0 (Linux; x86_64) ...`. */
const PRODUCT_CODEX_VERSION = new RegExp(
  `^(?:codex[a-z0-9._-]*|codex desktop)/${VERSION_GROUP}(?:[ \\t].*)?$`,
  "i",
);

/**
 * Parenthesized metadata may carry a client version. That is not a second
 * Provider version, so count only top-level version tokens.
 */
function topLevelVersionCount(text: string): number {
  return [...text.replace(/\([^()]*\)/g, " ").matchAll(VERSION_TOKEN)].length;
}

export interface CodexVersionProbeResult {
  ok: boolean;
  version: string | null;
  error: string | null;
}

/**
 * Parse exactly one version token from a recognized Codex CLI or app-server
 * user agent. Unknown labels, free-form text, and any second version token are
 * rejected: a version gate must not guess which of several candidates applies.
 */
export function parseCodexVersion(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (topLevelVersionCount(trimmed) !== 1) return null;
  return (
    PLAIN_CODEX_VERSION.exec(trimmed)?.[1] ??
    PRODUCT_CODEX_VERSION.exec(trimmed)?.[1] ??
    null
  );
}

/**
 * The app-server `initialize` result carries a provider user agent. Only a
 * Codex-identifying agent with a parseable version may gate a PTY launch.
 */
export function codexVersionFromUserAgent(
  userAgent: string | null | undefined,
): string | null {
  if (typeof userAgent !== "string" || !/codex/i.test(userAgent)) return null;
  return parseCodexVersion(userAgent);
}

export function codexVersionFromOutput(output: string | null | undefined): string | null {
  return parseCodexVersion(output);
}

function executableNames(binary: string): string[] {
  if (process.platform !== "win32") return [binary];
  if (/\.(exe|com)$/i.test(binary)) return [binary];
  // node-pty spawns a Windows executable, not a shell script shim. Only
  // extensions CreateProcess can launch are candidates for the Gateway TUI.
  const extensions = (process.env.PATHEXT || ".EXE;.COM")
    .split(";")
    .map((value) => value.trim())
    .filter((value) => /^\.(exe|com)$/i.test(value));
  return extensions.map((extension) => `${binary}${extension.toLowerCase()}`);
}

function isRunnableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** `codex`, `codex.exe`, `codex.com` all name the same Windows executable. */
function isDefaultCodexCommand(binary: string): boolean {
  const base = path.basename(binary).toLowerCase();
  return base === "codex" || base === "codex.exe" || base === "codex.com";
}

function windowsAppsCodexCandidates(): string[] {
  const programFiles = process.env.ProgramFiles || process.env.ProgramW6432 || "C:\\Program Files";
  const root = path.join(programFiles, "WindowsApps");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const packages = entries
    .filter((entry) => entry.isDirectory() && /^OpenAI\.Codex_/i.test(entry.name))
    .map((entry) => {
      const version = /_([0-9]+(?:\.[0-9]+)*)_/.exec(entry.name)?.[1] ?? "";
      return {
        name: entry.name,
        version: version ? version.split(".").map(Number) : [],
      };
    });
  // Newest package first; an older install may survive an upgrade and must not
  // shadow the current CLI.
  packages.sort((a, b) => {
    const length = Math.max(a.version.length, b.version.length);
    for (let index = 0; index < length; index += 1) {
      const diff = (b.version[index] ?? 0) - (a.version[index] ?? 0);
      if (diff !== 0) return diff;
    }
    return b.name.localeCompare(a.name);
  });
  return packages.map(({ name }) => path.join(root, name, "app", "resources", "codex.exe"));
}

/**
 * Places an Explorer-launched Gateway can still find the desktop app's CLI.
 * npm only installs `codex.cmd`/`codex.ps1` shims on Windows; Node's spawn()
 * cannot execute those, so they are never candidates.
 */
function windowsCodexFallbackCandidates(): string[] {
  const candidates: string[] = [];
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    candidates.push(path.join(localAppData, "Microsoft", "WindowsApps", "codex.exe"));
  }
  const appData = process.env.APPDATA;
  if (appData) candidates.push(path.join(appData, "npm", "codex.exe"));
  const userProfile = process.env.USERPROFILE;
  if (userProfile) candidates.push(path.join(userProfile, ".codex", "bin", "codex.exe"));
  candidates.push(...windowsAppsCodexCandidates());
  return candidates;
}

/**
 * Resolve the Gateway-local Codex CLI. This is deliberately a filesystem check
 * only: callers may ask for a descriptor without paying for a subprocess.
 */
export function resolveGatewayCodexBinary(
  binary: string | null | undefined,
): string | null {
  const trimmed = String(binary ?? "").trim();
  if (!trimmed) return null;
  const explicitPath =
    path.isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\");
  if (process.platform === "win32" && explicitPath && !/\.(exe|com)$/i.test(trimmed)) {
    return resolveWindowsNativeExecutable(trimmed);
  }
  const directories = explicitPath
    ? [path.dirname(trimmed)]
    : (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const names = explicitPath ? [path.basename(trimmed)] : executableNames(trimmed);
  if (names.length === 0) return null;
  for (const directory of directories) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (isRunnableFile(candidate)) return candidate;
    }
  }
  // PATH is not enough for an install-started Gateway: Explorer does not add the
  // packaged app or app-execution aliases. Keep POSIX lookup PATH-only.
  if (process.platform === "win32" && !explicitPath && isDefaultCodexCommand(trimmed)) {
    for (const candidate of windowsCodexFallbackCandidates()) {
      if (isRunnableFile(candidate)) return candidate;
    }
  }
  if (process.platform === "win32" && !explicitPath) {
    const unwrapped = resolveWindowsNativeExecutable(trimmed);
    if (unwrapped) return unwrapped;
  }
  return null;
}

/**
 * Probe the Gateway TUI binary that will connect to the remote app-server. The
 * version must be known; an unparseable or failed probe keeps SSH PTY closed.
 */
export function probeGatewayCodexVersion(binary: string): CodexVersionProbeResult {
  const resolved = resolveGatewayCodexBinary(binary);
  if (!resolved) {
    return { ok: false, version: null, error: "Gateway Codex CLI was not found" };
  }
  const spec = prepareWindowsSpawn(resolved, ["--version"]);
  const result = spawnSync(spec.command, spec.args, {
    shell: spec.shell,
    timeout: 5_000,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    return { ok: false, version: null, error: "Gateway Codex CLI version probe failed" };
  }
  const version = codexVersionFromOutput(result.stdout);
  if (!version) {
    return { ok: false, version: null, error: "Gateway Codex CLI version is unknown" };
  }
  return { ok: true, version, error: null };
}

const SSH_SPAWN_BASE = "codex-terminal-cwd";

/**
 * The remote app-server owns the real thread cwd. The Gateway TUI only needs a
 * dedicated empty directory so it never starts inside the Gateway user's home.
 */
export function createSshTerminalSpawnDir(): string {
  ensureDataDir();
  const base = path.join(env.dataDir, SSH_SPAWN_BASE);
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  return fs.mkdtempSync(path.join(base, "pty-"));
}

export function removeSshTerminalSpawnDir(directory: string | null | undefined): void {
  if (!directory) return;
  const base = path.resolve(env.dataDir, SSH_SPAWN_BASE);
  const target = path.resolve(directory);
  if (path.dirname(target) !== base) return;
  // Windows refuses to remove a directory that is still a live PTY host's
  // cwd. DELETE kills the PTY immediately before this call, so retry briefly
  // instead of silently leaking an empty spawn directory.
  let attempts = 0;
  const remove = (): void => {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      if (attempts++ >= 6) return;
      setTimeout(remove, 250);
    }
  };
  remove();
}
