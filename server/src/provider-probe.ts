import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PROVIDER_IDS,
  type ProviderId,
  type ProviderLoginStatus,
  type ProviderProbe,
  type ProviderProbeAvailability,
  type ProviderProbeErrorKind,
} from "./contracts.js";
import { db, type HostConfig, type HostRow } from "./db.js";
import {
  deletePersistedProviderProbes,
  getPersistedProviderProbe,
  upsertPersistedProviderProbe,
} from "./db/providerProbeSchema.js";
import { runRemoteAsync, type RemoteAsyncResult } from "./rpc/host-remote-exec.js";
import { wrapRemoteShellCommand } from "./rpc/remotePathBootstrap.js";
import { quote, remoteCommand } from "./rpc/ssh.js";
import { getCachedSshShellPlatform, looksLikeWindowsShellFailure, setCachedSshShellPlatform } from "./rpc/windowsSsh.js";
import { runWindowsSshProviderProbe } from "./windowsSshProbe.js";
import { resolveProviderBinary } from "./providerBinaries.js";
import { classifySshFailure, sshFailureMessage } from "./sshFailure.js";
import { enabledHostProviders, hostProviderEnabled } from "./hostProviderEnablement.js";
import { HostProbeTimeoutError, runHostProbeTask } from "./hostProbeScheduler.js";
import {
  observeSharedAbortableTask,
  type SharedAbortableTask,
} from "./sharedAbortableTask.js";

export const PROVIDER_PROBE_TTL_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 8_000;
const AUTH_PROBE_TIMEOUT_MS = 5_000;
const LOGIN_SHELL_PROBE_TIMEOUT_MS = 4_000;
const PROBE_OVERALL_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_CACHE_MS = 60_000;
const PROBE_CONNECT_TIMEOUT_SECONDS = 5;
const REMOTE_LOGIN_SHELLS: readonly string[] = ["bash", "sh"];
const REMOTE_LOGIN_SHELL_PATH_MARKER = "__SOVREL_PROVIDER_BINARY__=";

/** Test hook; product probes use the shared non-blocking `runRemoteAsync` path. */
export type ProviderProbeRunner = (
  config: HostConfig,
  command: string[],
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<RemoteAsyncResult>;

const defaultRunner: ProviderProbeRunner = (config, command, timeoutMs, signal) =>
  runRemoteAsync(config, command, timeoutMs, PROBE_CONNECT_TIMEOUT_SECONDS, signal);

/** Format the exact POSIX-bootstrapped SSH command used to probe a remote CLI. */
export function buildRemoteProbeShellCommand(config: HostConfig, command: string[]): string {
  return wrapRemoteShellCommand(remoteCommand(config, command));
}

interface CachedProbe {
  value: ProviderProbe;
  expiresAt: number;
  epoch: number;
  // Runtime evidence stays off the public probe and out of SQLite.
  sshCodex?: { binary: string; configured: string; target?: string; port?: number };
}

export interface ProviderProbeOptions {
  now?: number;
  runner?: ProviderProbeRunner;
  force?: boolean;
  overallTimeoutMs?: number;
  signal?: AbortSignal;
  /** Test seam: override environment used for local boolean auth marker checks. */
  envMap?: NodeJS.ProcessEnv;
}

type BoundProbeRunner = (
  command: string[],
  timeoutMs: number,
) => Promise<RemoteAsyncResult>;

const cache = new Map<string, CachedProbe>();
const inFlight = new Map<string, SharedAbortableTask<ProviderProbe>>();
/**
 * Bumped whenever a Host's configuration changes. Cache and in-flight keys
 * carry the epoch so a probe started against an old binary or SSH target can
 * never be joined or persisted after the Host is edited.
 */
const hostEpochs = new Map<string, number>();

function hostKey(userId: string, hostId: string): string {
  return `${userId}:${hostId}`;
}

function currentEpoch(userId: string, hostId: string): number {
  return hostEpochs.get(hostKey(userId, hostId)) ?? 0;
}

export function providerProbeCacheKey(userId: string, hostId: string, provider: ProviderId): string {
  return `${userId}:${hostId}:${provider}:${currentEpoch(userId, hostId)}`;
}

export function resetInMemoryProviderProbeCacheForTests(): void {
  cache.clear();
  inFlight.clear();
}

export function clearProviderProbes(userId: string, hostId: string): void {
  hostEpochs.set(hostKey(userId, hostId), currentEpoch(userId, hostId) + 1);
  const prefix = `${userId}:${hostId}:`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
  // A newer probe must not join a subprocess launched against the old config.
  for (const key of inFlight.keys()) {
    if (key.startsWith(prefix)) inFlight.delete(key);
  }
  try {
    deletePersistedProviderProbes(db, userId, hostId);
  } catch {
    /* best-effort persistence cleanup when DB is closed during test teardown */
  }
}

function persistProbeSafely(userId: string, hostId: string, value: ProviderProbe): void {
  try {
    upsertPersistedProviderProbe(db, userId, hostId, value);
  } catch {
    /* persistence is best-effort; never fail a live probe on DB teardown */
  }
}

function hydrateProbeFromDb(
  userId: string,
  hostId: string,
  provider: ProviderId,
): CachedProbe | null {
  const key = providerProbeCacheKey(userId, hostId, provider);
  const existing = cache.get(key);
  const epoch = currentEpoch(userId, hostId);
  if (existing && existing.epoch === epoch) return existing;

  let persisted: ProviderProbe | null = null;
  try {
    persisted = getPersistedProviderProbe(db, userId, hostId, provider);
  } catch {
    return null;
  }
  if (!persisted) return null;
  const entry: CachedProbe = {
    value: persisted,
    expiresAt: persisted.expiresAt,
    epoch,
  };
  cache.set(key, entry);
  return entry;
}

function providerBinary(config: HostConfig, provider: ProviderId): string | null {
  return resolveProviderBinary(config, provider);
}

function versionOf(stdout: string): string | null {
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)/.exec(stdout);
  return match?.[1] ?? null;
}

function remoteExecutablePath(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith(REMOTE_LOGIN_SHELL_PATH_MARKER)) continue;
    const candidate = line.slice(REMOTE_LOGIN_SHELL_PATH_MARKER.length).trim();
    if (
      candidate.length > 4_096 ||
      !candidate.startsWith("/") ||
      /[\u0000-\u001f\u007f]/.test(candidate)
    ) {
      continue;
    }
    return candidate;
  }
  return null;
}

/**
 * Non-login SSH commands often miss a user's shell-profile PATH even after the
 * standard bootstrap directories. Only after a direct probe reports a missing
 * CLI, ask a login shell to resolve the same binary and validate its absolute
 * executable path. Authentication and transport failures never reach here.
 */
async function resolveSshBinaryFromLoginShell(
  config: HostConfig,
  binary: string,
  runCommand: BoundProbeRunner,
): Promise<string | null> {
  if (config.kind !== "ssh") return null;
  for (const shell of REMOTE_LOGIN_SHELLS) {
    const resolved = await runCommand(
      [
        shell,
        "-lc",
        'p=$(command -v "$1") && printf "__SOVREL_PROVIDER_BINARY__=%s\\n" "$p"',
        "sovrel-provider-probe",
        binary,
      ],
      LOGIN_SHELL_PROBE_TIMEOUT_MS,
    );
    if (resolved.timedOut) continue;
    const candidate = remoteExecutablePath(resolved.stdout);
    if (resolved.code === 0 && candidate) return candidate;
  }
  return null;
}

/**
 * Map a bounded probe onto a stable availability value. Raw stderr can contain
 * server-side paths or credentials, so only fixed summaries leave this module.
 */
function classifyProbe(
  result: RemoteAsyncResult,
  config: HostConfig,
): {
  availability: ProviderProbeAvailability;
  error: string | null;
  errorKind: ProviderProbeErrorKind | null;
} {
  if (result.timedOut) {
    return {
      availability: "unknown",
      error: "provider probe timed out",
      errorKind: "timeout",
    };
  }

  const output = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (
    config.kind === "ssh" &&
    result.code === null &&
    /spawn\s+ssh\b.*\b(?:enoent|eacces)\b/i.test(output)
  ) {
    return {
      availability: "unknown",
      error: "SSH transport could not start on the Gateway",
      errorKind: "internal",
    };
  }
  if (config.kind === "ssh") {
    const sshFailure = classifySshFailure(result.stderr);
    if (sshFailure) {
      return {
        availability: "unknown",
        error: sshFailureMessage(sshFailure),
        errorKind: sshFailure,
      };
    }
  }
  if (
    result.code === 126 ||
    /eacces|not executable|cannot execute|text file busy/.test(output)
  ) {
    return {
      availability: "missing",
      error: "provider CLI is not executable",
      errorKind: "cli-not-executable",
    };
  }
  if (
    result.code === 127
    || /command not found|not recognized as an internal|enoent|no such file|cannot find/.test(output)
  ) {
    return {
      availability: "missing",
      error: "provider CLI was not found on the host",
      errorKind: "cli-missing",
    };
  }
  if (
    result.code === 255
    || /permission denied|host key verification failed|could not resolve hostname|connection refused|connection timed out|no route to host|network is unreachable/.test(
      output,
    )
  ) {
    return {
      availability: "unknown",
      error: "host could not be reached",
      errorKind: "unreachable",
    };
  }
  if (result.code === null) {
    return {
      availability: "unknown",
      error: "provider probe could not start",
      errorKind: "failed",
    };
  }
  if (result.ok) return { availability: "available", error: null, errorKind: null };
  return {
    availability: "unknown",
    error: "provider CLI probe failed",
    errorKind: "failed",
  };
}

/**
 * Map a bounded `<cli> login status` / `<cli> auth status` onto a stable login
 * state. Raw output can contain account identifiers or keys, so it never leaves
 * this module.
 */
function classifyLoginStatus(result: RemoteAsyncResult): ProviderLoginStatus {
  if (result.timedOut || result.code === null) return "unknown";
  const output = `${result.stdout}\n${result.stderr}`.toLowerCase();
  // Some CLI versions exit 0 even while printing a not-logged-in message, so
  // negative text is checked before the exit code is trusted.
  if (/not logged in|not authenticated|no credentials|not signed in|login required/i.test(output)) {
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

function classifyJsonAuthStatus(stdout: string): ProviderLoginStatus | null {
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

function classifyWhoamiStatus(result: RemoteAsyncResult): ProviderLoginStatus {
  if (result.timedOut || result.code === null) return "unknown";
  const fromJson = classifyJsonAuthStatus(result.stdout);
  if (fromJson) return fromJson;
  const fromText = classifyLoginStatus(result);
  if (fromText !== "unknown") return fromText;
  if (!result.ok || result.code !== 0) return "unknown";
  const trimmed = result.stdout.trim();
  if (!trimmed || /^usage:|unknown command|unexpected argument|error:/i.test(trimmed)) {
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
function checkLocalClaudeAuthMarkers(envMap: NodeJS.ProcessEnv): ProviderLoginStatus {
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

/**
 * Local-only fallback for AGY auth status when the CLI binary does not support
 * `auth status` or `whoami`. Checks file presence/size and env presence only,
 * never reading secret file contents.
 */
function checkLocalAgyAuthMarkers(envMap: NodeJS.ProcessEnv): ProviderLoginStatus {
  const apiKeys = [envMap.GEMINI_API_KEY, envMap.GOOGLE_API_KEY, envMap.AGY_API_KEY];
  if (apiKeys.some((value) => typeof value === "string" && value.trim().length > 0)) {
    return "authenticated";
  }
  const home = resolveLocalHome(envMap);
  const localAppData = (envMap.LOCALAPPDATA || "").trim();
  const candidates: string[] = [];
  if (home) {
    candidates.push(
      path.join(home, ".gemini", "oauth_creds.json"),
      path.join(home, ".gemini", "google_accounts.json"),
      path.join(home, ".gemini", "antigravity-cli", "jetski_state.pbtxt"),
      path.join(home, ".gemini", "antigravity", "antigravity_state.pbtxt"),
      path.join(home, ".agy", "auth.json"),
      path.join(home, ".agy", "credentials.json"),
    );
  }
  if (localAppData) {
    candidates.push(
      path.join(localAppData, "agy", "auth.json"),
      path.join(localAppData, "agy", "credentials.json"),
      path.join(localAppData, "agy", "state.json"),
    );
  }
  return candidates.some((candidate) => nonEmptyFileExists(candidate))
    ? "authenticated"
    : "unauthenticated";
}

async function probeClaudeLoginStatus(
  config: HostConfig,
  binary: string,
  runCommand: BoundProbeRunner,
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

async function probeAgyLoginStatus(
  config: HostConfig,
  binary: string,
  runCommand: BoundProbeRunner,
  envMap: NodeJS.ProcessEnv,
): Promise<ProviderLoginStatus> {
  const authResult = await runCommand([binary, "auth", "status"], AUTH_PROBE_TIMEOUT_MS);
  if (!authResult.timedOut && authResult.code !== null) {
    const fromJson = classifyJsonAuthStatus(authResult.stdout);
    if (fromJson) return fromJson;
    const fromText = classifyLoginStatus(authResult);
    if (fromText !== "unknown") return fromText;
  }

  const whoamiResult = await runCommand([binary, "whoami"], AUTH_PROBE_TIMEOUT_MS);
  const fromWhoami = classifyWhoamiStatus(whoamiResult);
  if (fromWhoami !== "unknown") return fromWhoami;

  if (config.kind === "local") {
    return checkLocalAgyAuthMarkers(envMap);
  }
  return "unknown";
}

async function probeUncached(
  config: HostConfig,
  provider: ProviderId,
  now: number,
  runner: ProviderProbeRunner,
  envMap: NodeJS.ProcessEnv,
  onSshCodex: (binary: string, configured: string) => void,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<ProviderProbe> {
  const expiresAt = now + PROVIDER_PROBE_TTL_MS;
  if (config.kind !== "local" && config.kind !== "ssh") {
    return {
      provider,
      availability: "unsupported",
      version: null,
      loginStatus: null,
      probedAt: now,
      expiresAt,
      error: "provider probing is available only for local and SSH hosts",
      errorKind: "unsupported-host",
    };
  }

  const binary = providerBinary(config, provider);
  if (!binary) {
    return {
      provider,
      availability: "unsupported",
      version: null,
      loginStatus: null,
      probedAt: now,
      expiresAt,
      error: "provider CLI is not configured for this Host",
      errorKind: "not-configured",
    };
  }

  let probeBinary = binary;
  const runCommand: BoundProbeRunner = async (command, timeoutMs) => {
    const remainingMs = deadlineAt - Date.now();
    if (signal.aborted || remainingMs <= 0) {
      return {
        ok: false,
        stdout: "",
        stderr: "provider probe timed out",
        code: null,
        timedOut: true,
      };
    }
    return runner(config, command, Math.max(1, Math.min(timeoutMs, remainingMs)), signal);
  };

  const winProbe = async () => {
    const rem = deadlineAt - Date.now();
    if (rem <= 0) return { provider, availability: "unknown" as const, version: null, loginStatus: null, error: "provider probe timed out", errorKind: "timeout" as const, probedAt: now, expiresAt };
    const winRunner = runner === defaultRunner ? undefined : (c: HostConfig, cmd: string[], t?: number, _ct?: number, sig?: AbortSignal) => runner(c, cmd, t ?? PROBE_TIMEOUT_MS, sig);
    const out = await runWindowsSshProviderProbe(config, provider, binary, Math.min(PROBE_TIMEOUT_MS, rem), signal, winRunner);
    if (out.availability === "available" || out.availability === "missing") setCachedSshShellPlatform(config, "win32");
    return { provider, ...out, probedAt: now, expiresAt };
  };
  if (config.kind === "ssh" && getCachedSshShellPlatform(config) === "win32") return winProbe();
  let result = await runCommand([binary, "--version"], PROBE_TIMEOUT_MS);
  if (config.kind === "ssh" && looksLikeWindowsShellFailure(result)) return winProbe();
  let classified = classifyProbe(result, config);
  if (classified.availability === "missing" && config.kind === "ssh") {
    const loginShellBinary = await resolveSshBinaryFromLoginShell(config, binary, runCommand);
    if (loginShellBinary && loginShellBinary !== binary) {
      probeBinary = loginShellBinary;
      result = await runCommand([probeBinary, "--version"], PROBE_TIMEOUT_MS);
      classified = classifyProbe(result, config);
    }
  }
  const { availability, error, errorKind } = classified;
  let loginStatus: ProviderLoginStatus | null = null;
  if (availability === "available") {
    if (config.kind === "ssh") setCachedSshShellPlatform(config, "posix");
    if (provider === "codex") {
      if (config.kind === "ssh" && probeBinary !== binary) onSshCodex(probeBinary, binary);
      loginStatus = classifyLoginStatus(await runCommand([probeBinary, "login", "status"], PROBE_TIMEOUT_MS));
    } else if (provider === "claude-code") {
      loginStatus = await probeClaudeLoginStatus(config, probeBinary, runCommand, envMap);
    } else if (provider === "agy") {
      loginStatus = await probeAgyLoginStatus(config, probeBinary, runCommand, envMap);
    }
  }
  return { provider, availability, version: availability === "available" ? versionOf(result.stdout) : null, loginStatus, probedAt: now, expiresAt, error, errorKind };
}

export function resolveSshCodexBinary(host: HostRow, now = Date.now()): string {
  const config = host.config;
  const configured = resolveProviderBinary(config, "codex");
  if (!configured) throw new Error("Codex CLI is not configured for this Host");
  const cached = cache.get(providerProbeCacheKey(host.userId, host.id, "codex"));
  const resolved = cached?.sshCodex;
  if (resolved && cached.expiresAt > now && resolved.configured === configured &&
      resolved.target === config.sshTarget && resolved.port === config.sshPort) {
    return resolved.binary;
  }
  return configured;
}

/** A cold Gateway has only public probe metadata. Resolve a missing bare name
 * inside the existing SSH session and keep login banners off the RPC stream. */
export function withSshCodexLookup(binary: string, command: string): string {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(binary)) return command;
  const lookup = quote(`p=$(command -v "$1") && printf "\\n${REMOTE_LOGIN_SHELL_PATH_MARKER}%s\\n" "$p"`);
  return [
    `if ! command -v ${quote(binary)} >/dev/null 2>&1; then`,
    `  for shell in ${REMOTE_LOGIN_SHELLS.join(" ")}; do`,
    `    p=$("$shell" -lc ${lookup} sovrel-provider-probe ${quote(binary)} </dev/null 2>/dev/null | sed -n 's/^${REMOTE_LOGIN_SHELL_PATH_MARKER}//p' | tail -n 1)`,
    `    case "$p" in */*:*) continue ;; /*/${binary}) if [ -f "$p" ] && [ -x "$p" ]; then`,
    '      PATH="${p%/*}:$PATH"; export PATH; break',
    '    fi ;; esac',
    '  done',
    'fi',
    command,
  ].join("\n");
}

export function cachedProviderProbe(
  userId: string,
  hostId: string,
  provider: ProviderId,
  now = Date.now(),
): ProviderProbe | null {
  const cached = hydrateProbeFromDb(userId, hostId, provider);
  if (!cached || cached.expiresAt <= now) return null;
  return cached.value;
}

/**
 * Last known probe for a Host/Provider, including an entry whose cache window
 * has expired or was persisted in SQLite before a Gateway restart.
 * Configuration epochs still apply, so an edited Host never surfaces a result
 * measured against its previous binary or SSH target.
 */
export function latestProviderProbe(
  userId: string,
  hostId: string,
  provider: ProviderId,
): ProviderProbe | null {
  const cached = hydrateProbeFromDb(userId, hostId, provider);
  if (!cached) return null;
  return cached.value;
}

function startProbeTask(
  userId: string,
  host: HostRow,
  provider: ProviderId,
  now: number,
  runner: ProviderProbeRunner,
  envMap: NodeJS.ProcessEnv,
  overallTimeoutMs = PROBE_OVERALL_TIMEOUT_MS,
): SharedAbortableTask<ProviderProbe> {
  const key = providerProbeCacheKey(userId, host.id, provider);
  const pending = inFlight.get(key);
  if (pending) return pending;

  const epoch = currentEpoch(userId, host.id);
  const controller = new AbortController();
  let sshCodex: CachedProbe["sshCodex"];
  const work = runHostProbeTask(
    "provider-cli",
    (laneSignal) =>
      probeUncached(
        host.config,
        provider,
        now,
        runner,
        envMap,
        (binary, configured) => {
          sshCodex = {
            binary,
            configured,
            target: host.config.sshTarget,
            port: host.config.sshPort,
          };
        },
        laneSignal,
        Date.now() + Math.max(1, overallTimeoutMs),
      ),
    { timeoutMs: overallTimeoutMs, signal: controller.signal },
  ).catch((error: unknown) => {
    if (!(error instanceof HostProbeTimeoutError)) throw error;
    return {
        provider, availability: "unknown", version: null, loginStatus: null,
        probedAt: now, expiresAt: now + PROBE_TIMEOUT_CACHE_MS,
        error: "provider probe timed out", errorKind: "timeout",
      } satisfies ProviderProbe;
  });
  const task = work
    .then((value) => {
      // A configuration change during the probe makes this result stale; do not
      // overwrite the fresh cache entry a later request may already have filled.
      if (currentEpoch(userId, host.id) === epoch) {
        cache.set(key, {
          value,
          expiresAt: value.expiresAt,
          epoch,
          sshCodex: value.errorKind === "timeout" ? undefined : sshCodex,
        });
        persistProbeSafely(userId, host.id, value);
      }
      return value;
    })
    .finally(() => {
      shared.settled = true;
      if (inFlight.get(key) === shared) inFlight.delete(key);
    });
  const shared: SharedAbortableTask<ProviderProbe> = {
    promise: task,
    controller,
    consumers: 0,
    settled: false,
  };
  inFlight.set(key, shared);
  return shared;
}

/**
 * Probe one Provider on a local or SSH Host. Repeated reads share the cache for
 * one minute; persisted results from SQLite return immediately on cold start
 * and refresh non-blockingly in the background when expired. An explicit probe
 * (`force: true`) always awaits a fresh probe.
 */
export async function probeProvider(
  userId: string,
  host: HostRow,
  provider: ProviderId,
  options: ProviderProbeOptions = {},
): Promise<ProviderProbe> {
  if (!hostProviderEnabled(host.config, provider)) {
    const now = options.now ?? Date.now();
    return {
      provider,
      availability: "unsupported",
      version: null,
      loginStatus: null,
      probedAt: now,
      expiresAt: now + PROVIDER_PROBE_TTL_MS,
      error: "provider is disabled for this Host",
      errorKind: "not-configured",
    };
  }
  const now = options.now ?? Date.now();
  const runner = options.runner ?? defaultRunner;
  const envMap = options.envMap ?? process.env;
  const overallTimeoutMs = options.overallTimeoutMs ?? PROBE_OVERALL_TIMEOUT_MS;

  if (!options.force) {
    const cached = hydrateProbeFromDb(userId, host.id, provider);
    const staleLegacyUnconfigured =
      cached?.value.errorKind === "not-configured" &&
      (host.config.kind === "local" || host.config.kind === "ssh");
    if (cached && !staleLegacyUnconfigured) {
      if (cached.expiresAt > now) return cached.value;
      // Stale-while-revalidate: surface last persisted probe immediately and
      // refresh in the background without blocking the caller.
      const shared = startProbeTask(userId, host, provider, now, runner, envMap, overallTimeoutMs);
      void observeSharedAbortableTask(shared, "provider probe").catch(() => undefined);
      return cached.value;
    }
  }

  const shared = startProbeTask(
    userId,
    host,
    provider,
    now,
    runner,
    envMap,
    overallTimeoutMs,
  );
  return observeSharedAbortableTask(shared, "provider probe", options.signal);
}

export async function probeHostProviders(
  userId: string,
  host: HostRow,
  options: ProviderProbeOptions = {},
): Promise<ProviderProbe[]> {
  return Promise.all(
    enabledHostProviders(host.config).map((provider) =>
      probeProvider(userId, host, provider, options),
    ),
  );
}
