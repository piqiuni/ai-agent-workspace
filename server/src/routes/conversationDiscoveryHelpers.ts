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

interface InFlightIndexRequest {
  readonly promise: Promise<unknown>;
  readonly controller: AbortController;
  subscribers: number;
}

const inFlightIndexRequests = new Map<string, InFlightIndexRequest>();

/**
 * Coalesces concurrent identical discovery requests (e.g. multi-tab polls or
 * simultaneous rail + mention index refreshes) into a single in-flight promise.
 */
export function runSingleFlightDiscovery<T>(
  key: string,
  loader: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  let current = inFlightIndexRequests.get(key);
  if (!current) {
    const controller = new AbortController();
    const promise = loader(controller.signal).finally(() => {
      if (inFlightIndexRequests.get(key)?.controller === controller) {
        inFlightIndexRequests.delete(key);
      }
    });
    current = { promise, controller, subscribers: 0 };
    inFlightIndexRequests.set(key, current);
  }
  const entry = current;
  entry.subscribers += 1;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let onAbort: (() => void) | undefined;
    const detach = (): boolean => {
      if (settled) return false;
      settled = true;
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      entry.subscribers -= 1;
      return true;
    };
    if (signal) {
      onAbort = () => {
        if (!detach()) return;
        if (entry.subscribers === 0) {
          if (inFlightIndexRequests.get(key) === entry) {
            inFlightIndexRequests.delete(key);
          }
          entry.controller.abort(signal.reason);
        }
        reject(signal.reason ?? new Error("aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    void (entry.promise as Promise<T>).then(
      (value) => {
        if (detach()) resolve(value);
      },
      (error) => {
        if (detach()) reject(error);
      },
    );
  });
}

export function selectBalancedSessions<
  T extends { hostId: string; provider: ProviderId; updatedAt: number | null },
>(sortedDesc: readonly T[], limit: number): T[] {
  if (sortedDesc.length <= limit) return [...sortedDesc];
  const buckets = new Map<string, number[]>();
  for (let i = 0; i < sortedDesc.length; i += 1) {
    const item = sortedDesc[i]!;
    const key = `${item.hostId}\u0000${item.provider}`;
    const list = buckets.get(key);
    if (list) list.push(i);
    else buckets.set(key, [i]);
  }
  if (buckets.size <= 1) return sortedDesc.slice(0, limit);

  // Guarantee every reachable (host, provider) pair retains a newest floor
  // so high-volume providers (e.g. 200+ AGY chats) never starve Codex/Claude.
  const floor = Math.max(1, Math.min(25, Math.floor(limit / (buckets.size * 2))));
  const chosen = new Set<number>();
  for (const indices of buckets.values()) {
    for (let j = 0; j < Math.min(floor, indices.length); j += 1) {
      chosen.add(indices[j]!);
    }
  }
  for (let i = 0; i < sortedDesc.length && chosen.size < limit; i += 1) {
    chosen.add(i);
  }
  return [...chosen]
    .sort((a, b) => a - b)
    .slice(0, limit)
    .map((idx) => sortedDesc[idx]!)
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
}
