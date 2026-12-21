import { getHost, listHosts, type HostRow } from "../db/hosts.js";
import { HostProbeTimeoutError, runHostProbeTask, waitForSharedTask } from "../hostProbeScheduler.js";
import type { AcpSessionState } from "../providers/acp/sessionStore.js";
import {
  collectAcpUsageForHost,
  collectDelegationUsage,
  findLocalSessionLiveDetail,
} from "./collectorLocal.js";
import { collectLocalUsageInWorker } from "./localUsageCollector.js";
import {
  collectRemoteSshUsage,
  REMOTE_USAGE_TIMEOUT_MS,
  runRemoteInputAsync,
  type RemoteUsageRunner,
} from "./collectorRemote.js";
import { sanitizeUsageText } from "./pricing.js";
import {
  getHostSessionCursors,
  listUserSessionIdsForDedup,
  repriceUnpricedLedgerForUser,
  upsertUsageLedgerAndQuotas,
} from "./store.js";
import {
  agyGroupsToQuotaUpserts,
  collectLocalSubscriptionQuotaUpsertsAsync,
  probeAgyCliSubscriptionQuota,
  type AgyCliQuotaGroup,
} from "./subscriptionQuota.js";
import {
  UsageApiError,
  type UsageCursorMap,
  type UsageLedgerUpsert,
  type UsageProviderId,
  type UsageQuotaUpsert,
  type UsageSyncResponse,
  type UsageSyncWarning,
} from "./types.js";

export interface UsageSyncDeps {
  remoteRunner?: RemoteUsageRunner;
  remoteTimeoutMs?: number;
  localCollectorTimeoutMs?: number;
  now?: () => number;
  listAcpSessions?: (userId: string, hostId: string) => AcpSessionState[];
  probeAgyQuota?: (
    host: HostRow,
    now: number,
    signal?: AbortSignal,
  ) => Promise<AgyCliQuotaGroup[]>;
}

interface SharedUsageSync {
  promise: Promise<UsageSyncResponse>;
  controller: AbortController;
  consumers: number;
  settled: boolean;
}

const inFlightByUser = new Map<string, SharedUsageSync>();
const dirtyUsers = new Set<string>();
const pendingNotifications = new Map<string, Set<Promise<void>>>();

function observeSharedUsageSync(
  shared: SharedUsageSync,
  signal?: AbortSignal,
): Promise<UsageSyncResponse> {
  shared.consumers += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    shared.consumers = Math.max(0, shared.consumers - 1);
    if (shared.consumers === 0 && !shared.settled) shared.controller.abort();
  };
  if (!signal) {
    void shared.promise.then(release, release);
    return shared.promise;
  }
  return new Promise<UsageSyncResponse>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      release();
      reject(
        signal.reason ??
          Object.assign(new Error("usage sync cancelled"), { name: "AbortError" }),
      );
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    shared.promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        release();
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        release();
        reject(error);
      },
    );
  });
}

export function hasPendingDirtyUsage(userId: string): boolean {
  return dirtyUsers.has(userId);
}

export async function settlePendingUsageNotifications(userId: string): Promise<void> {
  const pending = pendingNotifications.get(userId);
  if (!pending || pending.size === 0) return;
  await Promise.allSettled([...pending]);
}

/**
 * Marks a user's usage ledger as freshly mutated and immediately performs a
 * lightweight single-session local ledger upsert (avoiding cold directory scans)
 * so completed turns appear in Usage Analytics right away.
 */
export function notifySessionUsageChanged(input: {
  userId: string;
  hostId: string;
  provider: UsageProviderId;
  sessionId: string;
}): Promise<void> {
  if (!input.userId || !input.hostId || !input.sessionId) return Promise.resolve();
  dirtyUsers.add(input.userId);

  const task = Promise.resolve().then(() => {
    try {
      const host = getHost(input.userId, input.hostId);
      if (!host || host.config.kind !== "local" || input.provider === "delegation") return;
      const detail = findLocalSessionLiveDetail(host, input.provider, input.sessionId);
      if (!detail) return;
      const now = Date.now();
      const quotas = detail.quota ? [detail.quota] : [];
      upsertUsageLedgerAndQuotas(input.userId, [detail.upsert], quotas, now);
      repriceUnpricedLedgerForUser(input.userId, now);
      dirtyUsers.delete(input.userId);
    } catch {
      /* best-effort immediate upsert; sync fallback covers retry */
    }
  });

  let set = pendingNotifications.get(input.userId);
  if (!set) {
    set = new Set();
    pendingNotifications.set(input.userId, set);
  }
  const tracked = task.finally(() => {
    const current = pendingNotifications.get(input.userId);
    if (!current) return;
    current.delete(tracked);
    if (current.size === 0) pendingNotifications.delete(input.userId);
  });
  set.add(tracked);
  return tracked;
}

function validateHostIds(
  userHosts: HostRow[],
  requestedHostIds?: string[],
): HostRow[] {
  if (!requestedHostIds) return userHosts;
  const byId = new Map(userHosts.map((h) => [h.id, h]));
  const seen = new Set<string>();
  const selected: HostRow[] = [];
  for (const id of requestedHostIds) {
    if (!byId.has(id)) {
      throw new UsageApiError(400, "unknown_host", `Unknown hostId "${sanitizeUsageText(id, 64)}"`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      selected.push(byId.get(id)!);
    }
  }
  return selected;
}

async function runUserUsageSync(
  userId: string,
  targetHosts: HostRow[],
  allUserHosts: HostRow[],
  includeDelegations: boolean,
  deps: UsageSyncDeps,
  forceLocalRescan = false,
  signal?: AbortSignal,
): Promise<UsageSyncResponse> {
  const now = (deps.now ?? Date.now)();
  const remoteRunner = deps.remoteRunner ?? runRemoteInputAsync;
  const remoteTimeoutMs = deps.remoteTimeoutMs ?? REMOTE_USAGE_TIMEOUT_MS;

  const allSessions: UsageLedgerUpsert[] = [];
  const allQuotas: UsageQuotaUpsert[] = [];
  const warnings: UsageSyncWarning[] = [];
  let syncedHosts = 0;
  let skippedUnchanged = 0;

  const syncHost = async (host: HostRow) => {
    const sessions: UsageLedgerUpsert[] = [];
    const quotas: UsageQuotaUpsert[] = [];
    const hostWarnings: UsageSyncWarning[] = [];
    let hostSynced = 0;
    let hostSkippedUnchanged = 0;
    const hostName = sanitizeUsageText(host.config.name, 80) || host.id;
    if (host.config.enabled === false) {
      hostWarnings.push({
        hostId: host.id,
        hostName,
        code: "host_disabled",
        message: "Host is disabled and was skipped during usage sync",
      });
      return { sessions, quotas, warnings: hostWarnings, syncedHosts: hostSynced, skippedUnchanged: hostSkippedUnchanged };
    }

    const acpUpserts = collectAcpUsageForHost(
      userId,
      host,
      deps.listAcpSessions ? deps.listAcpSessions(userId, host.id) : undefined,
    );
    sessions.push(...acpUpserts);

    if (host.config.kind === "local") {
      const emptyCursors: UsageCursorMap = {};
      const codexCursors = forceLocalRescan ? emptyCursors : getHostSessionCursors(userId, host.id, "codex");
      const claudeCursors = forceLocalRescan ? emptyCursors : getHostSessionCursors(userId, host.id, "claude-code");
      const agyCursors = forceLocalRescan ? emptyCursors : getHostSessionCursors(userId, host.id, "agy");
      const collect = async (
        provider: "codex" | "claude-code" | "agy",
        cursors: UsageCursorMap,
      ) => {
        try {
          return await collectLocalUsageInWorker(provider, host, cursors, {
            signal,
            timeoutMs: deps.localCollectorTimeoutMs,
          });
        } catch (error) {
          if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
            throw error;
          }
          if (error instanceof HostProbeTimeoutError) {
            hostWarnings.push({
              hostId: host.id,
              hostName,
              code: "timeout",
              message: `${provider} local usage scan exceeded its independent timeout`,
            });
            return { sessions: [], quotas: [], skippedUnchanged: 0, warnings: [] };
          }
          throw error;
        }
      };
      const [codexRes, claudeRes, agyRes] = await Promise.all([
        collect("codex", codexCursors),
        collect("claude-code", claudeCursors),
        collect("agy", agyCursors),
      ]);
      // Preserve nativeCostUsd if an ACP session overlaps a local AGY transcript
      const acpNativeById = new Map(
        acpUpserts
          .filter((u) => u.nativeCostUsd !== null)
          .map((u) => [u.sessionId, u.nativeCostUsd]),
      );
      const mergedAgy = agyRes.sessions.map((item) => {
        const nativeCost = acpNativeById.get(item.sessionId);
        return nativeCost !== undefined ? { ...item, nativeCostUsd: nativeCost } : item;
      });
      const quotaTimeoutMs = deps.localCollectorTimeoutMs ?? 8_000;
      const collectQuota = async <T>(
        label: string,
        run: (laneSignal: AbortSignal) => Promise<T>,
        fallback: T,
      ): Promise<T> => {
        try {
          return await runHostProbeTask("usage-quota", run, {
            timeoutMs: quotaTimeoutMs,
            signal,
          });
        } catch (error) {
          if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
            throw error;
          }
          if (!(error instanceof HostProbeTimeoutError)) throw error;
          hostWarnings.push({
            hostId: host.id,
            hostName,
            code: "timeout",
            message: `${label} exceeded its independent timeout`,
          });
          return fallback;
        }
      };
      const [sniffedQuotas, agyGroups] = await Promise.all([
        collectQuota(
          "local subscription quota scan",
          (laneSignal) =>
            collectLocalSubscriptionQuotaUpsertsAsync(host, {
              now,
              allowStale: !forceLocalRescan,
              bypassCache: forceLocalRescan,
              waitMs: Math.min(1_000, quotaTimeoutMs),
              signal: laneSignal,
            }),
          [],
        ),
        collectQuota(
          "AGY CLI quota probe",
          (laneSignal) =>
            deps.probeAgyQuota
              ? deps.probeAgyQuota(host, now, laneSignal)
              : probeAgyCliSubscriptionQuota({
                  hostConfig: host.config,
                  now,
                  staleWhileRevalidate: true,
                  waitMs: Math.min(1_000, quotaTimeoutMs),
                  signal: laneSignal,
                }),
          [] as AgyCliQuotaGroup[],
        ),
      ]);
      const agyCliQuotas = agyGroupsToQuotaUpserts(host.id, agyGroups);
      const filteredSniffed =
        agyCliQuotas.length > 0
          ? sniffedQuotas.filter((q) => q.provider !== "agy")
          : sniffedQuotas;
      sessions.push(...codexRes.sessions, ...claudeRes.sessions, ...mergedAgy);
      quotas.push(
        ...codexRes.quotas,
        ...claudeRes.quotas,
        ...agyRes.quotas,
        ...filteredSniffed,
        ...agyCliQuotas,
      );
      hostSkippedUnchanged +=
        codexRes.skippedUnchanged + claudeRes.skippedUnchanged + agyRes.skippedUnchanged;
      hostWarnings.push(...codexRes.warnings, ...claudeRes.warnings, ...agyRes.warnings);
      hostSynced += 1;
      return { sessions, quotas, warnings: hostWarnings, syncedHosts: hostSynced, skippedUnchanged: hostSkippedUnchanged };
    }

    if (host.config.kind === "ssh") {
      const codexCursors = getHostSessionCursors(userId, host.id, "codex");
      const claudeCursors = getHostSessionCursors(userId, host.id, "claude-code");
      let remoteRes: Awaited<ReturnType<typeof collectRemoteSshUsage>>;
      try {
        remoteRes = await runHostProbeTask(
          "usage-quota",
          (laneSignal) =>
            collectRemoteSshUsage(
              host,
              codexCursors,
              claudeCursors,
              remoteRunner,
              remoteTimeoutMs,
              laneSignal,
            ),
          { timeoutMs: remoteTimeoutMs, signal },
        );
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw error;
        }
        if (!(error instanceof HostProbeTimeoutError)) throw error;
        hostWarnings.push({
          hostId: host.id,
          hostName,
          code: "timeout",
          message: "Host usage scan exceeded its independent timeout",
        });
        return { sessions, quotas, warnings: hostWarnings, syncedHosts: hostSynced, skippedUnchanged: hostSkippedUnchanged };
      }
      sessions.push(...remoteRes.sessions);
      quotas.push(...remoteRes.quotas);
      hostSkippedUnchanged += remoteRes.skippedUnchanged;
      hostWarnings.push(...remoteRes.warnings);
      const failedHard = remoteRes.warnings.some(
        (w) => w.code === "host_unreachable" || w.code === "timeout",
      );
      if (!failedHard) hostSynced += 1;
      return { sessions, quotas, warnings: hostWarnings, syncedHosts: hostSynced, skippedUnchanged: hostSkippedUnchanged };
    }

    // ws / agent hosts do not expose direct filesystem scans yet
    hostWarnings.push({
      hostId: host.id,
      hostName,
      code: "unsupported_host",
      message: "Direct session file usage scan is not supported for this host type",
    });
    if (acpUpserts.length > 0) hostSynced += 1;
    return { sessions, quotas, warnings: hostWarnings, syncedHosts: hostSynced, skippedUnchanged: hostSkippedUnchanged };
  };

  const hostParts = await Promise.all(targetHosts.map((host) => syncHost(host)));
  if (signal?.aborted) {
    throw signal.reason ?? Object.assign(new Error("usage sync cancelled"), { name: "AbortError" });
  }
  for (const part of hostParts) {
    allSessions.push(...part.sessions);
    allQuotas.push(...part.quotas);
    warnings.push(...part.warnings);
    syncedHosts += part.syncedHosts;
    skippedUnchanged += part.skippedUnchanged;
  }

  // Persist provider sessions first so delegation dedup sees freshly discovered IDs
  const knownSessionIds = listUserSessionIdsForDedup(userId);
  for (const s of allSessions) knownSessionIds.add(s.sessionId);

  if (includeDelegations) {
    const hostsById = new Map(allUserHosts.map((h) => [h.id, h]));
    const targetIdSet = new Set(targetHosts.map((h) => h.id));
    const delegationUpserts = collectDelegationUsage(userId, hostsById, knownSessionIds).filter(
      (item) => targetHosts.length === allUserHosts.length || targetIdSet.has(item.hostId),
    );
    allSessions.push(...delegationUpserts);
  }

  const { updatedSessions } = upsertUsageLedgerAndQuotas(userId, allSessions, allQuotas, now);
  const repriced = repriceUnpricedLedgerForUser(userId, now);

  return {
    syncedHosts,
    updatedSessions: updatedSessions + repriced,
    skippedUnchanged,
    syncedAt: now,
    warnings,
  };
}

/**
 * ADR 0028 §3.5: Synchronize usage across a user's hosts with per-user
 * in-flight concurrency protection (concurrent calls wait and share the active
 * sync result instead of spawning parallel SSH scan storms).
 */
export async function syncUsageForUser(
  userId: string,
  options: { hostIds?: string[]; force?: boolean; signal?: AbortSignal } = {},
  deps: UsageSyncDeps = {},
): Promise<UsageSyncResponse> {
  if (options.signal?.aborted) {
    throw options.signal.reason ?? Object.assign(new Error("usage sync cancelled"), { name: "AbortError" });
  }
  await waitForSharedTask(settlePendingUsageNotifications(userId), options.signal);
  const userHosts = listHosts(userId);
  const targetHosts = validateHostIds(userHosts, options.hostIds);
  const forceLocalRescan = Boolean(options.force) || dirtyUsers.delete(userId);

  const existing = inFlightByUser.get(userId);
  if (existing && !forceLocalRescan) {
    return observeSharedUsageSync(existing, options.signal);
  }
  if (existing) {
    await observeSharedUsageSync(existing, options.signal);
  }

  const controller = new AbortController();
  const task = runUserUsageSync(
    userId,
    targetHosts,
    userHosts,
    true,
    deps,
    forceLocalRescan,
    controller.signal,
  ).finally(() => {
    shared.settled = true;
    if (inFlightByUser.get(userId) === shared) {
      inFlightByUser.delete(userId);
    }
  });

  const shared: SharedUsageSync = {
    promise: task,
    controller,
    consumers: 0,
    settled: false,
  };
  inFlightByUser.set(userId, shared);
  return observeSharedUsageSync(shared, options.signal);
}
