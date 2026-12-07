import {
  parseConversationIdentityKey,
  type ConversationArchiveAncestor,
  type ProviderId,
} from "../contracts.js";
import {
  listConversationArchiveAncestors,
  type HostRow,
  type WorkspaceRow,
} from "../db.js";
import { hostSupportsAgy } from "../agy.js";
import { hostSupportsAcp } from "../providers/acp.js";
import { classifyHostError, type HostErrorKind } from "../probe.js";

export function normalizePath(value: string): { value: string; insensitive: boolean } {
  const slashed = value.replace(/[\\/]+/g, "/").replace(/\/$/, "") || "/";
  return {
    value: /^[A-Za-z]:\//.test(slashed) ? slashed.toLowerCase() : slashed,
    insensitive: /^[A-Za-z]:\//.test(slashed),
  };
}

export function workspaceFor(
  hostId: string,
  cwd: string | null,
  workspaces: WorkspaceRow[],
): WorkspaceRow | null {
  if (!cwd) return null;
  const target = normalizePath(cwd);
  return workspaces
    .filter((workspace) => {
      if (workspace.hostId !== hostId) return false;
      const root = normalizePath(workspace.cwd);
      const value = target.insensitive ? target.value.toLowerCase() : target.value;
      const base = target.insensitive ? root.value.toLowerCase() : root.value;
      return value === base || value.startsWith(`${base}/`);
    })
    .sort((left, right) => right.cwd.length - left.cwd.length)[0] ?? null;
}

export function providerAvailable(host: HostRow, provider: ProviderId): boolean {
  if (provider === "agy") return hostSupportsAgy(host) || hostSupportsAcp(host);
  if (provider === "claude-code") {
    return (
      (host.config.kind === "local" || host.config.kind === "ssh") &&
      (!host.config.providers || host.config.providers.includes("claude-code"))
    );
  }
  return (
    host.config.kind !== "agent" ||
    !Array.isArray(host.config.providers) ||
    host.config.providers.includes("codex")
  );
}

export function archivedByOf(
  userId: string,
  identityKey: string,
): { ancestors: ConversationArchiveAncestor[]; unresolved: boolean } {
  let unresolved = false;
  const ancestors = listConversationArchiveAncestors(userId, identityKey).flatMap((ancestorId) => {
    const identity = parseConversationIdentityKey(ancestorId);
    if (!identity) {
      unresolved = true;
      return [];
    }
    return [
      {
        identityKey: ancestorId,
        providerId: identity.providerId,
        hostId: identity.hostId,
        nativeId: identity.nativeId,
      },
    ];
  });
  return { ancestors, unresolved };
}

export interface SessionDiscoveryWarning {
  hostId: string;
  provider: ProviderId;
  message: string;
  kind?: HostErrorKind | null;
}

const CLI_MISSING_RE =
  /codex cli was not found|provider cli was not found|claude(?: code)? cli was not found|command not found|exited (?:with )?\(?code[= ]127\b|cli-missing/i;

/**
 * Returns true when a provider discovery error only means the target host does
 * not have that optional CLI installed (for example an SSH host that is online
 * at the OS/SSH layer with `error_kind === "cli-missing"` / degraded status).
 * Real network, timeout, host-key, or authentication failures return false so
 * the sidebar retry banner remains visible.
 */
export function isBenignCliMissingDiscoveryFailure(options: {
  hostKind: HostRow["config"]["kind"];
  provider: ProviderId;
  error: unknown;
  connectionStatus?: string | null;
  connectionErrorKind?: HostErrorKind | null;
  probeAvailability?: string | null;
  probeErrorKind?: string | null;
}): boolean {
  const {
    hostKind,
    provider,
    error,
    connectionStatus,
    connectionErrorKind,
    probeAvailability,
    probeErrorKind,
  } = options;
  const message = error instanceof Error ? error.message : String(error ?? "");
  const classified = classifyHostError(error, connectionStatus ?? "offline");

  // Never suppress explicit network, timeout, host-key, or auth failures.
  if (
    classified === "auth-required" ||
    classified === "host-key" ||
    classified === "timeout"
  ) {
    return false;
  }

  if (classified === "cli-missing" || CLI_MISSING_RE.test(message)) {
    return true;
  }

  // An SSH host whose Codex connection is already classified as `cli-missing`
  // (or whose cached probe confirmed the CLI is missing) stays SSH-reachable
  // in degraded mode; subsequent reconnect-backoff errors like "Host is offline"
  // must not trigger a scary sidebar retry banner.
  if (
    hostKind === "ssh" &&
    (provider === "codex" || provider === "claude-code") &&
    (connectionErrorKind === "cli-missing" ||
      probeAvailability === "missing" ||
      probeErrorKind === "cli-missing")
  ) {
    return true;
  }

  return false;
}

export function formatDiscoveryWarning(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (/timed? ?out/i.test(message)) {
    return "Session discovery timed out. Try again or filter by host/provider.";
  }
  if (/not connected|offline|closed/i.test(message)) {
    return "Host is disconnected. Its sessions could not be refreshed.";
  }
  return "Session discovery failed. Other available results are still shown.";
}

const inFlightIndexRequests = new Map<string, Promise<unknown>>();

/**
 * Coalesces concurrent identical discovery requests (e.g. multi-tab polls or
 * simultaneous rail + mention index refreshes) into a single in-flight promise.
 */
export function runSingleFlightDiscovery<T>(
  key: string,
  loader: () => Promise<T>,
): Promise<T> {
  const existing = inFlightIndexRequests.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = loader().finally(() => {
    if (inFlightIndexRequests.get(key) === promise) {
      inFlightIndexRequests.delete(key);
    }
  });
  inFlightIndexRequests.set(key, promise);
  return promise;
}
