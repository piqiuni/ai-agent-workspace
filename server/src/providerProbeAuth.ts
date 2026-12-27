import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderLoginStatus } from "./contracts.js";
import type { HostConfig } from "./db.js";
import type { RemoteAsyncResult } from "./rpc/host-remote-exec.js";

const AUTH_PROBE_TIMEOUT_MS = 5_000;

export type BoundAuthProbeRunner = (
  command: string[],
  timeoutMs: number,
) => Promise<RemoteAsyncResult>;

const UNSUPPORTED_CLI_SYNTAX_RE =
  /flag provided but not defined|unknown flag|unknown shorthand flag|unexpected argument|unknown command|unrecognized (?:option|flag|arguments?)|^usage:/im;

const AGY_NETWORK_FAILURE_RE =
  /could not verify saved credentials|context deadline exceeded|i\/o timeout|connection refused|network is unreachable|tls handshake timeout|dial tcp/i;

/**
 * Map a bounded `<cli> login status` / `<cli> auth status` onto a stable login
 * state. Raw output can contain account identifiers or keys, so it never leaves
 * this module.
 */
export function classifyLoginStatus(result: RemoteAsyncResult): ProviderLoginStatus {
  if (result.timedOut || result.code === null) return "unknown";
  const output = `${result.stdout}\n${result.stderr}`.toLowerCase();
  // Some CLI versions exit 0 even while printing a not-logged-in message, so
  // negative text is checked before the exit code is trusted.
  if (
    /not logged in|not authenticated|no credentials|not signed in|signed out|login required/i.test(
      output,
    )
  ) {
    return "unauthenticated";
  }
  if (result.code !== 0) return "unknown";
  if (
    /logged in|authenticated|signed in|using (chatgpt|api key)|api[ _-]?key\s+(?:is\s+)?configured/i.test(
      output,
    )
  ) {
    return "authenticated";
  }
  // A bare exit 0 is not positive evidence of a usable login.
  return "unknown";
}

export function classifyJsonAuthStatus(stdout: string): ProviderLoginStatus | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.loggedIn === "boolean") {
      return parsed.loggedIn ? "authenticated" : "unauthenticated";
    }
    if (typeof parsed.authenticated === "boolean") {
      return parsed.authenticated ? "authenticated" : "unauthenticated";
    }
    if (typeof parsed.signedIn === "boolean") {
      return parsed.signedIn ? "authenticated" : "unauthenticated";
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Classify `agy login --status` (AGY 1.6.4+):
 * Exit 0 (including empty stdout on headless builds) -> `authenticated`;
 * Exit 1 (when not an unsupported-flag/usage error) -> `unauthenticated`;
 * Unsupported flag/usage errors (typically exit 2) -> `unknown` so callers fall
 * back to filesystem auth markers. Raw stdout/stderr never leave this function.
 */
export function classifyAgyLoginStatusResult(result: RemoteAsyncResult): ProviderLoginStatus {
  if (result.timedOut || result.code === null) return "unknown";
  const fromJson = classifyJsonAuthStatus(result.stdout);
  if (fromJson) return fromJson;
  const fromText = classifyLoginStatus(result);
  if (fromText !== "unknown") return fromText;

  const combined = `${result.stdout}\n${result.stderr}`.trim();
  if (UNSUPPORTED_CLI_SYNTAX_RE.test(combined)) {
    return "unknown";
  }
  if (result.code === 1) {
    if (AGY_NETWORK_FAILURE_RE.test(combined)) {
      return "unknown";
    }
    return "unauthenticated";
  }
  const stdoutTrimmed = result.stdout.trim();
  if (result.ok && result.code === 0 && !/^error:/i.test(stdoutTrimmed)) {
    return "authenticated";
  }
  return "unknown";
}

export function classifyWhoamiStatus(result: RemoteAsyncResult): ProviderLoginStatus {
  if (result.timedOut || result.code === null) return "unknown";
  const fromJson = classifyJsonAuthStatus(result.stdout);
  if (fromJson) return fromJson;
  const fromText = classifyLoginStatus(result);
  if (fromText !== "unknown") return fromText;
  if (!result.ok || result.code !== 0) return "unknown";
  const trimmed = result.stdout.trim();
  if (!trimmed || UNSUPPORTED_CLI_SYNTAX_RE.test(trimmed) || /^error:/i.test(trimmed)) {
    return "unknown";
  }
  return "authenticated";
}

function resolveLocalHome(envMap: NodeJS.ProcessEnv): string {
  const explicit = envMap.USERPROFILE || envMap.HOME || "";
  if (explicit.trim()) return explicit.trim();
  return os.homedir();
}

function nonEmptyFileExists(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 2;
  } catch {
    return false;
  }
}

/**
 * Boolean-only check of whether a JSON file contains at least one truthy
 * identity/credential marker key. Never logs, caches, or returns any value.
 */
function jsonFileHasTruthyKey(filePath: string, keys: readonly string[]): boolean {
  if (!nonEmptyFileExists(filePath)) return false;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    return keys.some((key) => {
      const value = parsed[key];
      if (typeof value === "string") return value.trim().length > 0;
      if (typeof value === "boolean") return value;
      if (value && typeof value === "object") return Object.keys(value).length > 0;
      return false;
    });
  } catch {
    return false;
  }
}

/**
 * Local-only fallback for Claude Code auth status when CLI subcommands do not
 * report a definitive status. Strictly boolean existence — never reads or
 * exposes raw tokens or API keys.
 */
export function checkLocalClaudeAuthMarkers(envMap: NodeJS.ProcessEnv): ProviderLoginStatus {
  if (typeof envMap.ANTHROPIC_API_KEY === "string" && envMap.ANTHROPIC_API_KEY.trim().length > 0) {
    return "authenticated";
  }
  const home = resolveLocalHome(envMap);
  if (home) {
    const credentialsFile = path.join(home, ".claude", ".credentials.json");
    if (
      jsonFileHasTruthyKey(credentialsFile, [
        "claudeAiOauth",
        "oauthAccount",
        "apiKey",
        "accessToken",
      ])
    ) {
      return "authenticated";
    }
    const claudeStateFile = path.join(home, ".claude.json");
    if (jsonFileHasTruthyKey(claudeStateFile, ["oauthAccount", "primaryApiKey"])) {
      return "authenticated";
    }
  }
  return "unauthenticated";
}

function dirHasNonEmptyFile(dirPath: string): boolean {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries.some(
      (entry) => entry.isFile() && nonEmptyFileExists(path.join(dirPath, entry.name)),
    );
  } catch {
    return false;
  }
}

/**
 * Local-only fallback for AGY auth status when the CLI binary does not support
 * `login --status`. Checks file presence/size and env presence only, never
 * reading secret file contents.
 */
export function checkLocalAgyAuthMarkers(envMap: NodeJS.ProcessEnv): ProviderLoginStatus {
  const apiKeys = [envMap.GEMINI_API_KEY, envMap.GOOGLE_API_KEY, envMap.AGY_API_KEY];
  if (apiKeys.some((value) => typeof value === "string" && value.trim().length > 0)) {
    return "authenticated";
  }
  const home = resolveLocalHome(envMap);
  const localAppData = (envMap.LOCALAPPDATA || "").trim();
  const candidates: string[] = [];
  const authDirs: string[] = [];
  if (home) {
    candidates.push(
      path.join(home, ".gemini", "oauth_creds.json"),
      path.join(home, ".gemini", "google_accounts.json"),
      path.join(home, ".gemini", "antigravity-cli", "antigravity_state.pbtxt"),
      path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      path.join(home, ".gemini", "antigravity-cli", "jetski-standalone-oauth-token"),
      path.join(home, ".gemini", "antigravity-cli", "jetski_state.pbtxt"),
      path.join(home, ".gemini", "antigravity-cli", "auth", "antigravity-oauth-token"),
      path.join(home, ".gemini", "antigravity-cli", "auth", "jetski-standalone-oauth-token"),
      path.join(home, ".gemini", "antigravity", "antigravity_state.pbtxt"),
      path.join(home, ".gemini", "antigravity", "antigravity-oauth-token"),
      path.join(home, ".gemini", "antigravity", "jetski-standalone-oauth-token"),
      path.join(home, ".antigravity_tools", "accounts.json"),
      path.join(home, ".antigravity_tools", "agy-key.env"),
      path.join(home, ".agy", "auth.json"),
      path.join(home, ".agy", "credentials.json"),
    );
    authDirs.push(
      path.join(home, ".gemini", "antigravity-cli", "auth"),
      path.join(home, ".gemini", "antigravity", "auth"),
      path.join(home, ".agy", "auth"),
    );
    const xdgConfigHome = (envMap.XDG_CONFIG_HOME || "").trim() || path.join(home, ".config");
    try {
      const configEntries = fs.readdirSync(xdgConfigHome, { withFileTypes: true });
      for (const entry of configEntries) {
        if (!entry.name.startsWith("antigravity")) continue;
        const full = path.join(xdgConfigHome, entry.name);
        if (entry.isDirectory()) authDirs.push(full);
        else if (entry.isFile()) candidates.push(full);
      }
    } catch {
      /* XDG config dir may not exist */
    }
  }
  if (localAppData) {
    candidates.push(
      path.join(localAppData, "agy", "auth.json"),
      path.join(localAppData, "agy", "credentials.json"),
      path.join(localAppData, "agy", "state.json"),
    );
    authDirs.push(path.join(localAppData, "agy", "auth"));
  }
  if (candidates.some((candidate) => nonEmptyFileExists(candidate))) {
    return "authenticated";
  }
  return authDirs.some((dir) => dirHasNonEmptyFile(dir)) ? "authenticated" : "unauthenticated";
}

const SSH_POSIX_AGY_MARKER_SCRIPT = [
  'if [ -n "${GEMINI_API_KEY:-}${GOOGLE_API_KEY:-}${AGY_API_KEY:-}" ]; then printf "__SOVREL_AGY_AUTH__=ok\\n"; exit 0; fi;',
  'for p in "$HOME/.gemini/oauth_creds.json" "$HOME/.gemini/google_accounts.json"',
  '  "$HOME/.gemini/antigravity-cli/antigravity_state.pbtxt"',
  '  "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"',
  '  "$HOME/.gemini/antigravity-cli/jetski-standalone-oauth-token"',
  '  "$HOME/.gemini/antigravity-cli/jetski_state.pbtxt"',
  '  "$HOME/.gemini/antigravity-cli/auth"/*',
  '  "$HOME/.gemini/antigravity/antigravity_state.pbtxt"',
  '  "$HOME/.gemini/antigravity/antigravity-oauth-token"',
  '  "$HOME/.gemini/antigravity/jetski-standalone-oauth-token"',
  '  "$HOME/.gemini/antigravity/auth"/*',
  '  "$HOME/.antigravity_tools/accounts.json"',
  '  "$HOME/.antigravity_tools/agy-key.env"',
  '  "${XDG_CONFIG_HOME:-$HOME/.config}"/antigravity*/*',
  '  "$HOME/.agy/auth.json" "$HOME/.agy/credentials.json" "$HOME/.agy/auth"/*; do',
  '  [ -f "$p" ] || continue',
  '  sz=$(wc -c < "$p" 2>/dev/null || echo 0)',
  '  if [ "$sz" -gt 2 ] 2>/dev/null; then printf "__SOVREL_AGY_AUTH__=ok\\n"; exit 0; fi',
  "done",
  "exit 1",
].join(" ");

/**
 * Single boolean-only POSIX SSH check for non-empty AGY auth marker files
 * under `~/.gemini/antigravity*`, `~/.antigravity_tools/*`, XDG config, and
 * `~/.agy/*`, or configured Gemini/Google/AGY API key env vars. Never reads
 * or echoes file contents or key values back to the caller.
 */
export async function probeSshPosixAgyAuthMarkers(
  runCommand: BoundAuthProbeRunner,
): Promise<ProviderLoginStatus> {
  const result = await runCommand(
    ["sh", "-c", SSH_POSIX_AGY_MARKER_SCRIPT],
    AUTH_PROBE_TIMEOUT_MS,
  );
  if (result.timedOut || result.code === null) return "unknown";
  const lines = result.stdout.split(/\r?\n/).map((line) => line.trim());
  if (result.ok && result.code === 0 && lines.includes("__SOVREL_AGY_AUTH__=ok")) {
    return "authenticated";
  }
  if (result.code === 1) return "unauthenticated";
  return "unknown";
}

export async function probeClaudeLoginStatus(
  config: HostConfig,
  binary: string,
  runCommand: BoundAuthProbeRunner,
  envMap: NodeJS.ProcessEnv,
): Promise<ProviderLoginStatus> {
  const result = await runCommand([binary, "auth", "status", "--json"], AUTH_PROBE_TIMEOUT_MS);
  if (!result.timedOut && result.code !== null) {
    const fromJson = classifyJsonAuthStatus(result.stdout);
    if (fromJson) return fromJson;
    const fromText = classifyLoginStatus(result);
    if (fromText !== "unknown") return fromText;
  }
  if (config.kind === "local") {
    return checkLocalClaudeAuthMarkers(envMap);
  }
  return "unknown";
}

export async function probeAgyLoginStatus(
  config: HostConfig,
  binary: string,
  runCommand: BoundAuthProbeRunner,
  envMap: NodeJS.ProcessEnv,
): Promise<ProviderLoginStatus> {
  // AGY 1.6.4+ official status check. Clear DBUS_SESSION_BUS_ADDRESS on POSIX
  // SSH hosts so headless sessions never stall waiting on a keyring daemon.
  const loginCommand =
    config.kind === "ssh"
      ? ["env", "DBUS_SESSION_BUS_ADDRESS=", binary, "login", "--status"]
      : [binary, "login", "--status"];
  const loginStatusResult = await runCommand(loginCommand, AUTH_PROBE_TIMEOUT_MS);
  const fromLoginStatus = classifyAgyLoginStatusResult(loginStatusResult);
  if (fromLoginStatus !== "unknown") return fromLoginStatus;

  const combined = `${loginStatusResult.stdout}\n${loginStatusResult.stderr}`;
  if (UNSUPPORTED_CLI_SYNTAX_RE.test(combined)) {
    const whoamiCommand =
      config.kind === "ssh"
        ? ["env", "DBUS_SESSION_BUS_ADDRESS=", binary, "whoami"]
        : [binary, "whoami"];
    const whoamiResult = await runCommand(whoamiCommand, AUTH_PROBE_TIMEOUT_MS);
    const fromWhoami = classifyWhoamiStatus(whoamiResult);
    if (fromWhoami === "authenticated") return fromWhoami;
  }

  if (config.kind === "local") {
    return checkLocalAgyAuthMarkers(envMap);
  }
  if (config.kind === "ssh") {
    return probeSshPosixAgyAuthMarkers(runCommand);
  }
  return "unknown";
}
