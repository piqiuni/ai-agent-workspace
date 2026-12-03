import {
  PROVIDER_IDS,
  type ProviderId,
  type ProviderLoginStatus,
  type ProviderProbe,
  type ProviderProbeAvailability,
  type ProviderProbeErrorKind,
} from "./contracts.js";
import type { HostConfig, HostRow } from "./db.js";
import { env } from "./env.js";
import { runRemoteAsync, type RemoteAsyncResult } from "./rpc/host-connection.js";
import { resolveGatewayCodexBinary } from "./codexTerminalPrereq.js";
import { classifySshFailure, sshFailureMessage } from "./sshFailure.js";

export const PROVIDER_PROBE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 8_000;
const PROBE_CONNECT_TIMEOUT_SECONDS = 5;

/**
 * Test hook: replaces the bounded `--version` runner. The product path uses
 * `runRemoteAsync` so local and SSH Hosts share one non-blocking probe.
 */
export type ProviderProbeRunner = (
  config: HostConfig,
  command: string[],
  timeoutMs: number,
) => Promise<RemoteAsyncResult>;

const defaultRunner: ProviderProbeRunner = (config, command, timeoutMs) =>
  runRemoteAsync(config, command, timeoutMs, PROBE_CONNECT_TIMEOUT_SECONDS);

interface CachedProbe {
  value: ProviderProbe;
  expiresAt: number;
  epoch: number;
}

export interface ProviderProbeOptions {
  now?: number;
  runner?: ProviderProbeRunner;
  force?: boolean;
}

const cache = new Map<string, CachedProbe>();
const inFlight = new Map<string, Promise<ProviderProbe>>();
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
}

function providerBinary(config: HostConfig, provider: ProviderId): string | null {
  const binary =
    provider === "codex"
      ? config.codexBin || env.codexBin
      : provider === "claude-code"
        ? config.claudeBin || env.claudeBin
        : provider === "agy"
          ? config.agyBin || env.agyBin
          : null;
  const trimmed = binary?.trim();
  if (!trimmed) return null;
  // A local Codex probe must launch the same absolute binary the managed
  // app-server uses; PATH-only `codex` is npm's non-executable .cmd shim.
  if (provider === "codex" && config.kind === "local") {
    return resolveGatewayCodexBinary(trimmed) ?? trimmed;
  }
  return trimmed;
}

function versionOf(stdout: string): string | null {
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)/.exec(stdout);
  return match?.[1] ?? null;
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
  // On an SSH Host the Gateway spawns `ssh`; ENOENT/EACCES here describes the
  // Gateway transport, not the remote Codex CLI, so do not send the user to
  // install Codex on the wrong machine.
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
  // OpenSSH authenticates before the remote command runs, so an auth or host-key
  // rejection is not a network failure. Classify it from a bounded stderr tail
  // and return only a fixed sentence; raw diagnostics never leave this module.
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
    /command not found|not recognized as an internal|enoent|no such file|cannot find/.test(output)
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
 * Map a bounded `<cli> login status` onto a stable login state. Raw output can
 * contain account identifiers, so it never leaves this module.
 */
function classifyLoginStatus(result: RemoteAsyncResult): ProviderLoginStatus {
  if (result.timedOut || result.code === null) return "unknown";
  const output = `${result.stdout}\n${result.stderr}`.toLowerCase();
  // Some CLI versions exit 0 even while printing a not-logged-in message, so
  // the output is checked before the exit code is trusted.
  if (/not logged in|not authenticated|no credentials|not signed in|login required/i.test(output)) {
    return "unauthenticated";
  }
  if (result.code !== 0) return "unknown";
  // Current CLIs report API-key auth as "API key configured" and exit 0; older
  // token wording and interactive logins stay supported beside it.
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

async function probeUncached(
  config: HostConfig,
  provider: ProviderId,
  now: number,
  runner: ProviderProbeRunner,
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

  const result = await runner(config, [binary, "--version"], PROBE_TIMEOUT_MS);
  const { availability, error, errorKind } = classifyProbe(result, config);
  let loginStatus: ProviderLoginStatus | null = null;
  if (provider === "codex" && availability === "available") {
    const loginResult = await runner(config, [binary, "login", "status"], PROBE_TIMEOUT_MS);
    loginStatus = classifyLoginStatus(loginResult);
  }
  return {
    provider,
    availability,
    version: availability === "available" ? versionOf(result.stdout) : null,
    loginStatus,
    probedAt: now,
    expiresAt,
    error,
    errorKind,
  };
}

export function cachedProviderProbe(
  userId: string,
  hostId: string,
  provider: ProviderId,
  now = Date.now(),
): ProviderProbe | null {
  const cached = cache.get(providerProbeCacheKey(userId, hostId, provider));
  const epoch = currentEpoch(userId, hostId);
  if (!cached || cached.epoch !== epoch || cached.expiresAt <= now) return null;
  return cached.value;
}

/**
 * Last known probe for a Host/Provider, including an entry whose cache window
 * has expired. Configuration epochs still apply, so an edited Host can never
 * surface a result measured against its previous binary or SSH target. Callers
 * that need "fresh only" semantics keep using `cachedProviderProbe`.
 */
export function latestProviderProbe(
  userId: string,
  hostId: string,
  provider: ProviderId,
): ProviderProbe | null {
  const cached = cache.get(providerProbeCacheKey(userId, hostId, provider));
  if (!cached || cached.epoch !== currentEpoch(userId, hostId)) return null;
  return cached.value;
}

/**
 * Probe one Provider on a local or SSH Host. Repeated reads share the cache for
 * one minute; an explicit probe can force a refresh. Concurrent probes of the
 * same Host/Provider share one subprocess instead of launching a second SSH
 * session.
 */
export async function probeProvider(
  userId: string,
  host: HostRow,
  provider: ProviderId,
  options: ProviderProbeOptions = {},
): Promise<ProviderProbe> {
  const now = options.now ?? Date.now();
  const key = providerProbeCacheKey(userId, host.id, provider);
  if (!options.force) {
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now) return cached.value;
  }

  const pending = inFlight.get(key);
  if (pending) return pending;

  const epoch = currentEpoch(userId, host.id);
  const runner = options.runner ?? defaultRunner;
  const task = probeUncached(host.config, provider, now, runner)
    .then((value) => {
      // A configuration change during the probe makes this result stale; do not
      // overwrite the fresh cache entry a later request may already have filled.
      if (currentEpoch(userId, host.id) === epoch) {
        cache.set(key, { value, expiresAt: value.expiresAt, epoch });
      }
      return value;
    })
    .finally(() => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    });
  inFlight.set(key, task);
  return task;
}

export async function probeHostProviders(
  userId: string,
  host: HostRow,
  options: ProviderProbeOptions = {},
): Promise<ProviderProbe[]> {
  return Promise.all(
    PROVIDER_IDS.map((provider) => probeProvider(userId, host, provider, options)),
  );
}
