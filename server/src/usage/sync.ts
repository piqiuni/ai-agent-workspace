import { getHost, listHosts, type HostRow } from "../db/hosts.js";
import type { AcpSessionState } from "../providers/acp/sessionStore.js";
import {
  collectAcpUsageForHost,
  collectDelegationUsage,
  collectLocalAgyUsage,
  collectLocalClaudeUsage,
  collectLocalCodexUsage,
  findLocalSessionLiveDetail,
} from "./collectorLocal.js";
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
  collectLocalSubscriptionQuotaUpserts,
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
  now?: () => number;
  listAcpSessions?: (userId: string, hostId: string) => AcpSessionState[];
  probeAgyQuota?: (host: HostRow, now: number) => Promise<AgyCliQuotaGroup[]>;
}

const inFlightByUser = new Map<string, Promise<UsageSyncResponse>>();
const dirtyUsers = new Set<string>();
const pendingNotifications = new Map<string, Set<Promise<void>>>();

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
): Promise<UsageSyncResponse> {
  const now = (deps.now ?? Date.now)();
  const remoteRunner = deps.remoteRunner ?? runRemoteInputAsync;
  const remoteTimeoutMs = deps.remoteTimeoutMs ?? REMOTE_USAGE_TIMEOUT_MS;

  const allSessions: UsageLedgerUpsert[] = [];
  const allQuotas: UsageQuotaUpsert[] = [];
  const warnings: UsageSyncWarning[] = [];
  let syncedHosts = 0;
  let skippedUnchanged = 0;

  for (const host of targetHosts) {
    const hostName = sanitizeUsageText(host.config.name, 80) || host.id;
    if (host.config.enabled === false) {
      warnings.push({
        hostId: host.id,
        hostName,
        code: "host_disabled",
        message: "Host is disabled and was skipped during usage sync",
      });
      continue;
    }

    const acpUpserts = collectAcpUsageForHost(
      userId,
      host,
      deps.listAcpSessions ? deps.listAcpSessions(userId, host.id) : undefined,
    );
    allSessions.push(...acpUpserts);

    if (host.config.kind === "local") {
      const emptyCursors: UsageCursorMap = {};
      const codexCursors = forceLocalRescan ? emptyCursors : getHostSessionCursors(userId, host.id, "codex");
      const claudeCursors = forceLocalRescan ? emptyCursors : getHostSessionCursors(userId, host.id, "claude-code");
      const agyCursors = forceLocalRescan ? emptyCursors : getHostSessionCursors(userId, host.id, "agy");
      const codexRes = collectLocalCodexUsage(host, codexCursors);
      const claudeRes = collectLocalClaudeUsage(host, claudeCursors);
      const agyRes = collectLocalAgyUsage(host, agyCursors);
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
      const sniffedQuotas = collectLocalSubscriptionQuotaUpserts(host, { now });
      const agyGroups = deps.probeAgyQuota
        ? await deps.probeAgyQuota(host, now)
        : await probeAgyCliSubscriptionQuota({ hostConfig: host.config, now });
      const agyCliQuotas = agyGroupsToQuotaUpserts(host.id, agyGroups);
      const filteredSniffed =
        agyCliQuotas.length > 0
          ? sniffedQuotas.filter((q) => q.provider !== "agy")
          : sniffedQuotas;
      allSessions.push(...codexRes.sessions, ...claudeRes.sessions, ...mergedAgy);
      allQuotas.push(
        ...codexRes.quotas,
        ...claudeRes.quotas,
        ...agyRes.quotas,
        ...filteredSniffed,
        ...agyCliQuotas,
      );
      skippedUnchanged +=
        codexRes.skippedUnchanged + claudeRes.skippedUnchanged + agyRes.skippedUnchanged;
      warnings.push(...codexRes.warnings, ...claudeRes.warnings, ...agyRes.warnings);
      syncedHosts += 1;
      continue;
    }

    if (host.config.kind === "ssh") {
      const codexCursors = getHostSessionCursors(userId, host.id, "codex");
      const claudeCursors = getHostSessionCursors(userId, host.id, "claude-code");
      const remoteRes = await collectRemoteSshUsage(
        host,
        codexCursors,
        claudeCursors,
        remoteRunner,
        remoteTimeoutMs,
      );
      allSessions.push(...remoteRes.sessions);
      allQuotas.push(...remoteRes.quotas);
      skippedUnchanged += remoteRes.skippedUnchanged;
      warnings.push(...remoteRes.warnings);
      const failedHard = remoteRes.warnings.some(
        (w) => w.code === "host_unreachable" || w.code === "timeout",
      );
      if (!failedHard) syncedHosts += 1;
      continue;
    }

    // ws / agent hosts do not expose direct filesystem scans yet
    warnings.push({
      hostId: host.id,
      hostName,
      code: "unsupported_host",
      message: "Direct session file usage scan is not supported for this host type",
    });
    if (acpUpserts.length > 0) syncedHosts += 1;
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
  options: { hostIds?: string[]; force?: boolean } = {},
  deps: UsageSyncDeps = {},
): Promise<UsageSyncResponse> {
  await settlePendingUsageNotifications(userId);
  const userHosts = listHosts(userId);
  const targetHosts = validateHostIds(userHosts, options.hostIds);
  const forceLocalRescan = Boolean(options.force) || dirtyUsers.delete(userId);

  const existing = inFlightByUser.get(userId);
  if (existing && !forceLocalRescan) {
    return existing;
  }
  if (existing) await existing;

  const task = runUserUsageSync(
    userId,
    targetHosts,
    userHosts,
    true,
    deps,
    forceLocalRescan,
  ).finally(() => {
    if (inFlightByUser.get(userId) === task) {
      inFlightByUser.delete(userId);
    }
  });

  inFlightByUser.set(userId, task);
  return task;
}
