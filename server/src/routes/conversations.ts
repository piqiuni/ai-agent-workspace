import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  countTurnActivity,
  getConversationState,
  getHost,
  isConversationEffectivelyArchived,
  listHosts,
  listTurnActivity,
  listTurnFailures,
  listWorkspaces,
  saveConversationStateWithArchiveCascade,
  type HostRow,
  type WorkspaceRow,
} from "../db.js";
import {
  conversationIdentityKey,
  PROVIDER_IDS,
  type ProviderId,
} from "../contracts.js";
import { discoverClaudeSessions } from "../claude.js";
import { listAgyConversations, hostSupportsAgy } from "../agy.js";
import { latestProviderProbe } from "../provider-probe.js";
import { discoverLocalAgySessions } from "../sessions/localAgySessions.js";
import { discoverRemoteAgySessions } from "../sessions/remoteAgySessions.js";
import { classifyHostError } from "../probe.js";
import { listAllLocalPaseoSessions } from "../sessions/localPaseoSessions.js";
import { mergePaseoIntoNativeSessions } from "../sessions/paseoMerge.js";
import {
  acpSessionSummaryForHost,
  hostSupportsAcp,
} from "../providers/acp.js";
import { cachedSummary, listSessions } from "../sessions.js";
import { connectionFor } from "../hub.js";
import { BoundedCache } from "../boundedCache.js";
import { delegationActivityByBinding } from "../sessionRelations.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import {
  boundedMentionItemIds,
  boundedMentionTurns,
  buildMentionCitation,
  frozenMentionCitation,
  MentionRequestError,
  readMention,
  rememberMentionCitation,
} from "../mentions.js";
import {
  archivedByOf,
  formatDiscoveryWarning,
  isBenignCliMissingDiscoveryFailure,
  providerAvailable,
  runSingleFlightDiscovery,
  selectBalancedSessions,
  workspaceFor,
  type SessionDiscoveryWarning,
} from "./conversationDiscoveryHelpers.js";
import { stateOf, type IndexedSession } from "./conversationIndexState.js";
import {
  matchesEphemeralSessionFilter,
  parseConversationStatePatch,
  parseEphemeralSessionFilter,
  type EphemeralSessionFilter,
} from "./conversationStateHelpers.js";

export const conversationsRouter = express.Router();

const SESSION_INDEX_PROVIDER_TIMEOUT_MS = 15_000;
const SESSION_INDEX_SSH_PROVIDER_TIMEOUT_MS = 30_000;
const SESSION_INDEX_CACHE_TTL_MS = 10_000;
const SESSION_INDEX_STALE_TTL_MS = 2 * 60_000;
const sessionIndexSnapshots = new BoundedCache<
  string,
  {
    at: number;
    result: { sessions: IndexedSession[]; warnings: SessionDiscoveryWarning[] };
  }
>({ maxEntries: 128 });
const sessionIndexVersions = new Map<string, number>();

/** Bump the user's snapshot generation after conversation metadata changes. */
export function invalidateSessionIndexSnapshots(userId: string): void {
  sessionIndexVersions.set(userId, (sessionIndexVersions.get(userId) ?? 0) + 1);
}

async function discoverForHost(
  userId: string,
  host: HostRow,
  providers: ProviderId[],
  query: string,
  workspaces: WorkspaceRow[],
  warnings: SessionDiscoveryWarning[],
): Promise<IndexedSession[]> {
  const sessions: IndexedSession[] = [];
  await Promise.all(
    providers
      .filter((provider) => providerAvailable(host, provider))
      .map(async (provider) => {
        const providerTimeoutMs = host.config.kind === "ssh"
          ? SESSION_INDEX_SSH_PROVIDER_TIMEOUT_MS
          : SESSION_INDEX_PROVIDER_TIMEOUT_MS;
        let codexConnection: ReturnType<typeof connectionFor> | null = null;
        try {
          if (provider === "codex") {
            codexConnection = connectionFor(userId, host);
            const result = await listSessions(codexConnection, {
              limit: 150,
              search: query || null,
              requestTimeoutMs: providerTimeoutMs,
            });
            sessions.push(
              ...result.sessions.map((session) =>
                stateOf(userId, provider, host, session.id, session as unknown as Record<string, unknown>, workspaces),
              ),
            );
            return;
          }
          if (provider === "agy") {
            const seenAgyIds = new Set<string>();
            if (hostSupportsAgy(host)) {
              const result = await listAgyConversations(userId, host, {
                search: query,
                timeoutMs: providerTimeoutMs,
              });
              for (const session of result.conversations) {
                seenAgyIds.add(session.conversationId);
                sessions.push(
                  stateOf(
                    userId,
                    provider,
                    host,
                    session.conversationId,
                    session as unknown as Record<string, unknown>,
                    workspaces,
                  ),
                );
              }
              if (result.warning) {
                warnings.push({
                  hostId: host.id,
                  provider,
                  message:
                    "Showing cached AGY conversations; the latest list could not be refreshed.",
                });
              }
            }
            if (hostSupportsAcp(host)) {
              const needle = query.trim().toLowerCase();
              const acpSessions = acpSessionSummaryForHost(userId, host.id).filter(
                (session) =>
                  !needle ||
                  session.title.toLowerCase().includes(needle) ||
                  String(session.cwd ?? "").toLowerCase().includes(needle) ||
                  String(session.preview ?? "").toLowerCase().includes(needle),
              );
              for (const session of acpSessions) {
                seenAgyIds.add(session.conversationId);
                sessions.push(
                  stateOf(
                    userId,
                    provider,
                    host,
                    session.conversationId,
                    session as unknown as Record<string, unknown>,
                    workspaces,
                  ),
                );
              }
            }
            if (host.config.kind === "local") {
              const localAgy = discoverLocalAgySessions({ search: query, limit: 200 });
              for (const session of localAgy) {
                if (seenAgyIds.has(session.conversationId)) continue;
                seenAgyIds.add(session.conversationId);
                sessions.push(
                  stateOf(
                    userId,
                    provider,
                    host,
                    session.conversationId,
                    session as unknown as Record<string, unknown>,
                    workspaces,
                  ),
                );
              }
            } else if (host.config.kind === "ssh") {
              const remoteAgy = await discoverRemoteAgySessions(host.config, {
                search: query,
                limit: 200,
                timeoutMs: providerTimeoutMs,
              });
              for (const session of remoteAgy) {
                if (seenAgyIds.has(session.conversationId)) continue;
                seenAgyIds.add(session.conversationId);
                sessions.push(
                  stateOf(
                    userId,
                    provider,
                    host,
                    session.conversationId,
                    session as unknown as Record<string, unknown>,
                    workspaces,
                  ),
                );
              }
            }
            return;
          }
          const result = await discoverClaudeSessions(
            host.config,
            250,
            providerTimeoutMs,
          );
          sessions.push(
            ...result.map((session) =>
              stateOf(userId, provider, host, session.nativeId, session as unknown as Record<string, unknown>, workspaces),
            ),
          );
        } catch (error) {
          const snap = codexConnection?.state;
          const probe = latestProviderProbe(userId, host.id, provider);
          const classified = classifyHostError(error, snap?.status ?? "offline");
          if (
            isBenignCliMissingDiscoveryFailure({
              hostKind: host.config.kind,
              provider,
              error,
              connectionStatus: snap?.status,
              connectionErrorKind: snap?.errorKind,
              probeAvailability: probe?.availability,
              probeErrorKind: probe?.errorKind,
            })
          ) {
            return;
          }
          warnings.push({
            hostId: host.id,
            provider,
            kind: classified,
            message: formatDiscoveryWarning(error),
          });
        }
      }),
  );
  if (host.config.kind === "local") {
    try {
      const providerSet = new Set<ProviderId>(providers);
      const paseoSessions = listAllLocalPaseoSessions({ includeArchived: true }).filter(
        (entry) => providerSet.has(entry.underlyingProvider) || providerSet.has(entry.provider),
      );
      const { mergedNative, unmatchedPaseo } = mergePaseoIntoNativeSessions(
        sessions,
        paseoSessions,
        {
          getCustomTitle: (entry) => getConversationState(userId, entry.identityKey)?.customTitle ?? null,
          getUnarchivedAt: (entry) => getConversationState(userId, entry.identityKey)?.unarchivedAt ?? null,
          includeArchivedUnmatched: false,
        },
      );
      sessions.length = 0;
      sessions.push(...mergedNative);
      for (const session of unmatchedPaseo) {
        if (!providerSet.has(session.provider)) continue;
        sessions.push(
          stateOf(
            userId,
            session.provider,
            host,
            session.nativeId,
            session as unknown as Record<string, unknown>,
            workspaces,
          ),
        );
      }
    } catch {
      /* Paseo discovery is strictly optional and read-only */
    }
  }
  return sessions;
}

interface IndexedSessionFilters {
  providers: ProviderId[];
  hosts: HostRow[];
  workspaces: WorkspaceRow[];
  query: string;
  archiveFilter: string;
  statusFilter: string;
  projectFilter: string;
  ephemeralFilter?: EphemeralSessionFilter;
  limit: number;
  fresh?: boolean;
}

async function discoverIndexedSessions(
  userId: string,
  filters: IndexedSessionFilters,
): Promise<{
  sessions: IndexedSession[];
  warnings: SessionDiscoveryWarning[];
}> {
  const flightKey = JSON.stringify([
    userId,
    filters.hosts.map((h) => h.id),
    filters.providers,
    filters.query,
    filters.archiveFilter,
    filters.statusFilter,
    filters.projectFilter,
    filters.ephemeralFilter ?? "exclude",
    filters.limit,
    sessionIndexVersions.get(userId) ?? 0,
  ]);
  const cached = sessionIndexSnapshots.get(flightKey);
  if (!filters.fresh && cached && Date.now() - cached.at <= SESSION_INDEX_CACHE_TTL_MS) {
    return cached.result;
  }
  try {
    const result = await runSingleFlightDiscovery(flightKey, async () => {
    const warnings: SessionDiscoveryWarning[] = [];
    const groups = await Promise.all(
      filters.hosts.map((host) =>
        discoverForHost(
          userId,
          host,
          filters.providers,
          filters.query,
          filters.workspaces,
          warnings,
        ),
      ),
    );
    const normalizedQuery = filters.query.toLowerCase();
    const delegationActivity = delegationActivityByBinding(userId);
    const sorted = groups
      .flat()
      .map((session): IndexedSession => ({
        ...session,
        delegationCount: session.provider === "codex"
          ? delegationActivity.get(`${session.hostId}\u0000${session.nativeId}`)?.count ?? 0
          : 0,
        activeDelegationCount: session.provider === "codex"
          ? delegationActivity.get(`${session.hostId}\u0000${session.nativeId}`)?.activeCount ?? 0
          : 0,
      }))
      .filter((session) => {
        if (filters.archiveFilter === "0" && session.archived) return false;
        if (filters.archiveFilter === "1" && !session.archived) return false;
        // Side-chat children belong to their parent rail entry. They remain
        // discoverable only through the relation API or an explicit ephemeral
        // browse, never as ordinary top-level conversations.
        if (session.sideChat && filters.ephemeralFilter === "exclude") return false;
        if (!matchesEphemeralSessionFilter(Boolean(session.ephemeral), filters.ephemeralFilter ?? "exclude")) return false;
        if (filters.statusFilter && session.status !== filters.statusFilter) return false;
        if (filters.projectFilter && session.logicalProjectId !== filters.projectFilter) return false;
        if (!normalizedQuery) return true;
        return [
          session.title, session.customTitle, session.preview, session.cwd, session.nativeId, session.hostName,
          ...(Array.isArray(session.tags) ? session.tags : []),
        ].some((value) => typeof value === "string" && value.toLowerCase().includes(normalizedQuery));
      })
      .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
    const sessions = selectBalancedSessions(sorted, filters.limit);
      return { sessions, warnings };
    });
    sessionIndexSnapshots.set(flightKey, { at: Date.now(), result });
    return result;
  } catch (error) {
    if (cached && Date.now() - cached.at <= SESSION_INDEX_STALE_TTL_MS) {
      return {
        ...cached.result,
        warnings: [
          ...cached.result.warnings,
          {
            hostId: filters.hosts[0]?.id ?? "",
            provider: filters.providers[0] ?? "codex",
            message:
              "Showing the cached session index because the latest refresh failed.",
          },
        ],
      };
    }
    throw error;
  }
}

async function findDiscoverableSession(
  userId: string,
  host: HostRow,
  provider: ProviderId,
  nativeId: string,
): Promise<IndexedSession | null> {
  const warnings: Array<{ hostId: string; provider: ProviderId; message: string }> = [];
  const sessions = await discoverForHost(
    userId,
    host,
    [provider],
    "",
    listWorkspaces(userId),
    warnings,
  );
  return sessions.find((session) => session.nativeId === nativeId) ?? null;
}

conversationsRouter.get("/", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const providerFilter = String(req.query.provider ?? "");
  if (providerFilter && !PROVIDER_IDS.includes(providerFilter as ProviderId)) {
    res.status(400).json({ error: "provider is invalid", code: "validation_failed" });
    return;
  }
  const hostFilter = String(req.query.host ?? "");
  if (hostFilter && !getHost(user.id, hostFilter)) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  const projectFilter = String(req.query.project ?? "");
  const statusFilter = String(req.query.status ?? "");
  const statuses = new Set(["running", "waiting", "idle", "error", "unknown"]);
  if (statusFilter && !statuses.has(statusFilter)) {
    res.status(400).json({ error: "status is invalid", code: "validation_failed" });
    return;
  }
  const query = String(req.query.q ?? "").trim().slice(0, 160);
  const limit = Math.min(Math.max(Number(req.query.limit ?? 200) || 200, 1), 500);
  const fresh = String(req.query.fresh ?? "") === "1";
  const archiveFilter = String(req.query.archived ?? "0");
  if (!["0", "1", "all"].includes(archiveFilter)) {
    res.status(400).json({ error: "archived filter is invalid", code: "validation_failed" });
    return;
  }
  const ephemeralFilter = parseEphemeralSessionFilter(req.query.ephemeral);
  if (!ephemeralFilter) {
    res.status(400).json({ error: "ephemeral filter is invalid", code: "validation_failed" });
    return;
  }
  const hosts = listHosts(user.id).filter(
    (host) => host.config.enabled !== false && (!hostFilter || host.id === hostFilter),
  );
  const providers = providerFilter
    ? [providerFilter as ProviderId]
    : [...PROVIDER_IDS];
  const workspaces = listWorkspaces(user.id);
  const { sessions, warnings } = await discoverIndexedSessions(user.id, {
    providers, hosts, workspaces, query, archiveFilter, statusFilter, projectFilter,
    ephemeralFilter, limit, fresh,
  });
  res.json({ sessions, nextCursor: null, warnings });
});

/**
 * Read-only persisted Provider terminal turn failures. This route never reads a
 * session snapshot, probes a Host, or derives a failure from current status.
 */
conversationsRouter.get("/failures", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const hosts = listHosts(user.id);
  const byId = new Map(hosts.map((host) => [host.id, host]));
  const hostId = typeof req.query.hostId === "string" ? req.query.hostId : undefined;
  if (hostId && !byId.has(hostId)) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  const limitValue = Number(req.query.limit ?? 50);
  const limit = Number.isFinite(limitValue)
    ? Math.min(Math.max(Math.trunc(limitValue), 1), 100)
    : 50;
  const failures = listTurnFailures(user.id, { hostId, limit }).map((failure) => {
    const host = byId.get(failure.hostId);
    const summary = cachedSummary(failure.hostId, failure.threadId);
    return {
      id: failure.id,
      hostId: failure.hostId,
      hostName: host?.config.name ?? failure.hostId,
      hostKind: host?.config.kind ?? "unknown",
      threadId: failure.threadId,
      threadTitle: summary?.title ?? null,
      turnId: failure.turnId,
      status: failure.status,
      errorCode: failure.errorCode,
      error: failure.error,
      at: failure.at,
    };
  });
  res.json({ failures, generatedAt: Date.now() });
});

/**
 * Read-only explicit Codex turn activity. Running rows come from observed
 * `turn/started` notifications and completions from explicit `turn/completed`
 * with status `completed`; this route never infers either from a session index.
 */
conversationsRouter.get("/activity", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const hosts = listHosts(user.id);
  const byId = new Map(hosts.map((host) => [host.id, host]));
  const hostId = typeof req.query.hostId === "string" ? req.query.hostId : undefined;
  if (hostId && !byId.has(hostId)) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  const limitValue = Number(req.query.limit ?? 50);
  const completionLimit = Number.isFinite(limitValue)
    ? Math.min(Math.max(Math.trunc(limitValue), 1), 100)
    : 50;
  const decorate = (row: ReturnType<typeof listTurnActivity>[number]) => {
    const host = byId.get(row.hostId);
    const summary = cachedSummary(row.hostId, row.threadId);
    return {
      id: row.id,
      hostId: row.hostId,
      hostName: host?.config.name ?? row.hostId,
      hostKind: host?.config.kind ?? "unknown",
      threadId: row.threadId,
      threadTitle: summary?.title ?? null,
      turnId: row.turnId,
      status: row.status,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      at: row.updatedAt,
    };
  };
  const running = listTurnActivity(user.id, {
    hostId,
    status: "running",
    limit: 200,
  }).map(decorate);
  const runningCount = countTurnActivity(user.id, {
    hostId,
    status: "running",
  });
  const completions = listTurnActivity(user.id, {
    hostId,
    status: "completed",
    limit: completionLimit,
  }).map(decorate);
  res.json({ running, runningCount, completions, generatedAt: Date.now() });
});

/**
 * Read-only mention index. It shares the session discovery path so a mention
 * cannot name a conversation the user cannot already see.
 */
conversationsRouter.get("/mentions", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const providerFilter = String(req.query.provider ?? "");
  if (providerFilter && !PROVIDER_IDS.includes(providerFilter as ProviderId)) {
    res.status(400).json({ error: "provider is invalid", code: "validation_failed" });
    return;
  }
  const hostFilter = String(req.query.host ?? "");
  if (hostFilter && !getHost(user.id, hostFilter)) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  const projectFilter = String(req.query.project ?? "");
  const statusFilter = String(req.query.status ?? "");
  const statuses = new Set(["running", "waiting", "idle", "error", "unknown"]);
  if (statusFilter && !statuses.has(statusFilter)) {
    res.status(400).json({ error: "status is invalid", code: "validation_failed" });
    return;
  }
  const archiveFilter = String(req.query.archived ?? "0");
  if (!["0", "1", "all"].includes(archiveFilter)) {
    res.status(400).json({ error: "archived filter is invalid", code: "validation_failed" });
    return;
  }
  const query = String(req.query.q ?? "").trim().slice(0, 160);
  const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 100);
  const hosts = listHosts(user.id).filter(
    (host) => host.config.enabled !== false && (!hostFilter || host.id === hostFilter),
  );
  const providers = providerFilter ? [providerFilter as ProviderId] : [...PROVIDER_IDS];
  const { sessions, warnings } = await discoverIndexedSessions(user.id, {
    providers,
    hosts,
    workspaces: listWorkspaces(user.id),
    query,
    archiveFilter,
    statusFilter,
    projectFilter,
    limit,
  });
  res.json({
    mentions: sessions.map((session) => ({
      id: session.id,
      title: session.title,
      provider: session.provider,
      hostId: session.hostId,
      hostName: session.hostName,
      nativeId: session.nativeId,
      identityKey: session.identityKey,
      workspaceId: session.workspaceId,
      logicalProjectId: session.logicalProjectId,
      cwd: session.cwd,
      status: session.status,
      updatedAt: session.updatedAt,
      archived: session.archived,
    })),
    warnings,
  });
});

conversationsRouter.post("/mentions/resolve", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const provider = String(body.provider ?? "");
  const hostId = String(body.hostId ?? "");
  const nativeId = String(body.nativeId ?? "");
  if (
    !PROVIDER_IDS.includes(provider as ProviderId) ||
    !hostId ||
    hostId.length > 500 ||
    !nativeId ||
    nativeId.length > 500 ||
    /[\u0000-\u001f]/.test(hostId) ||
    /[\u0000-\u001f]/.test(nativeId)
  ) {
    res.status(400).json({ error: "mention identity is invalid", code: "validation_failed" });
    return;
  }
  const host = getHost(user.id, hostId);
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  const identityKey = conversationIdentityKey({
    providerId: provider as ProviderId,
    hostId,
    nativeId,
  });
  if (body.identityKey && String(body.identityKey) !== identityKey) {
    res.status(400).json({ error: "mention identity does not match", code: "validation_failed" });
    return;
  }

  try {
    const turns = boundedMentionTurns(body.turns);
    const itemIds = boundedMentionItemIds(body.itemIds);
    // A native ID is not authorization by itself. Resolve must name a session
    // the current user can already discover on this Host and Provider.
    const discoverable = await findDiscoverableSession(
      user.id,
      host,
      provider as ProviderId,
      nativeId,
    );
    if (!discoverable) {
      const frozen = frozenMentionCitation(user.id, identityKey);
      if (frozen) {
        res.json({ citation: frozen });
        return;
      }
      res.status(404).json({ error: "mention source was not found", code: "not_found" });
      return;
    }
    const source = await readMention(user.id, host, provider as ProviderId, nativeId, turns);
    const workspace = workspaceFor(host.id, source.summary.cwd, listWorkspaces(user.id));
    const citation = buildMentionCitation(source.identity, source.summary, source.turns, {
      itemIds,
      workspaceId: workspace?.id ?? null,
    });
    rememberMentionCitation(user.id, citation);
    res.json({ citation });
  } catch (error) {
    if (error instanceof MentionRequestError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    if (error instanceof Error && /host is disabled/.test(error.message)) {
      res.status(409).json(disabledHostPayload());
      return;
    }
    const frozen = frozenMentionCitation(user.id, identityKey);
    if (frozen) {
      res.json({ citation: frozen });
      return;
    }
    res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
  }
});

conversationsRouter.patch("/state", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const provider = String(body.provider ?? "");
  const hostId = String(body.hostId ?? "");
  const nativeId = String(body.nativeId ?? "");
  const host = getHost(user.id, hostId);
  if (!PROVIDER_IDS.includes(provider as ProviderId) || !host || !nativeId || nativeId.length > 500) {
    res.status(400).json({ error: "conversation identity is invalid", code: "validation_failed" });
    return;
  }
  if (/[\u0000-\u001f]/.test(nativeId)) {
    res.status(400).json({ error: "conversation identity is invalid", code: "validation_failed" });
    return;
  }
  const identityKey = conversationIdentityKey({
    providerId: provider as ProviderId,
    hostId,
    nativeId,
  });
  if (body.identityKey && body.identityKey !== identityKey) {
    res.status(400).json({ error: "conversation identity does not match", code: "validation_failed" });
    return;
  }
  const parsed = parseConversationStatePatch(body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error, code: "validation_failed" });
    return;
  }
  const state = saveConversationStateWithArchiveCascade({
    userId: user.id,
    conversationId: identityKey,
    provider,
    hostId,
    nativeId,
    ...parsed.patch,
  });
  invalidateSessionIndexSnapshots(user.id);
  const archivedBy = archivedByOf(user.id, identityKey);
  res.json({
    archived: isConversationEffectivelyArchived(user.id, identityKey),
    archivedBy: archivedBy.ancestors,
    archivedByUnresolved: archivedBy.unresolved,
    lastReadAt: state.lastReadAt,
    customTitle: state.customTitle,
    markedUnread: state.markedUnread,
    tags: state.tags,
    identityKey,
  });
});
