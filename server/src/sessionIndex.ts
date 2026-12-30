import {
  getConversationState,
  listWorkspaces,
  type HostRow,
  type WorkspaceRow,
} from "./db.js";
import type { ProviderId } from "./contracts.js";
import { discoverClaudeSessions } from "./claude.js";
import { listAgyConversations, hostSupportsAgy } from "./agy.js";
import { latestProviderProbe } from "./provider-probe.js";
import { discoverLocalAgySessions } from "./sessions/localAgySessions.js";
import { discoverRemoteAgySessions } from "./sessions/remoteAgySessions.js";
import { classifyHostError } from "./probe.js";
import { listAllLocalPaseoSessions } from "./sessions/localPaseoSessions.js";
import { fetchRemotePaseoSnapshot } from "./sessions/remotePaseoSessions.js";
import {
  resolveAllowedProjectCwdsForHost,
  syncPaseoTaskWorkspacesFromSnapshot,
} from "./sessions/paseoTaskWorkspaceSync.js";
import { withTaskWorkspaceFence } from "./taskWorkspaceWorktrees.js";
import { mergePaseoIntoNativeSessions } from "./sessions/paseoMerge.js";
import {
  acpSessionSummaryForHost,
  hostSupportsAcp,
} from "./providers/acp.js";
import { listSessions } from "./sessions.js";
import { connectionFor } from "./hub.js";
import { BoundedCache } from "./boundedCache.js";
import { noteHostReachable } from "./workspaceAutoVerify.js";
import { delegationActivityByBinding } from "./sessionRelations.js";
import { listTurnLinkGroupsForUser } from "./db/turnLinks.js";
import {
  formatDiscoveryWarning,
  isBenignCliMissingDiscoveryFailure,
  providerAvailable,
  runSingleFlightDiscovery,
  selectBalancedSessions,
  type SessionDiscoveryWarning,
} from "./routes/conversationDiscoveryHelpers.js";
import {
  matchesEphemeralSessionFilter,
  type EphemeralSessionFilter,
} from "./routes/conversationStateHelpers.js";
import { stateOf, type IndexedSession } from "./routes/conversationIndexState.js";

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
>({ maxEntries: 48 });
const sessionIndexVersions = new Map<string, number>();

export function sessionIndexSnapshotStats(): { entries: number } {
  return { entries: sessionIndexSnapshots.size };
}

export function pruneSessionIndexSnapshots(
  now = Date.now(),
): { evicted: number; remaining: number } {
  let evicted = 0;
  for (const key of sessionIndexSnapshots.keys()) {
    const entry = sessionIndexSnapshots.get(key);
    if (!entry || now - entry.at > SESSION_INDEX_STALE_TTL_MS) {
      if (sessionIndexSnapshots.delete(key)) evicted += 1;
    }
  }
  return { evicted, remaining: sessionIndexSnapshots.size };
}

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
  signal?: AbortSignal,
): Promise<IndexedSession[]> {
  signal?.throwIfAborted();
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
              signal,
            });
            signal?.throwIfAborted();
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
                signal,
              });
              signal?.throwIfAborted();
              for (const session of result.conversations) {
                signal?.throwIfAborted();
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
              signal?.throwIfAborted();
              const needle = query.trim().toLowerCase();
              const acpSessions = acpSessionSummaryForHost(userId, host.id).filter(
                (session) =>
                  !needle ||
                  session.title.toLowerCase().includes(needle) ||
                  String(session.cwd ?? "").toLowerCase().includes(needle) ||
                  String(session.preview ?? "").toLowerCase().includes(needle),
              );
              for (const session of acpSessions) {
                signal?.throwIfAborted();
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
              signal?.throwIfAborted();
              for (const session of localAgy) {
                signal?.throwIfAborted();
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
                signal,
              });
              signal?.throwIfAborted();
              for (const session of remoteAgy) {
                signal?.throwIfAborted();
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
            signal,
          );
          signal?.throwIfAborted();
          sessions.push(
            ...result.map((session) =>
              stateOf(userId, provider, host, session.nativeId, session as unknown as Record<string, unknown>, workspaces),
            ),
          );
        } catch (error) {
          if (signal?.aborted) throw signal.reason ?? error;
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
  signal?.throwIfAborted();
  if (
    host.config.kind === "ssh" &&
    sessions.length > 0 &&
    !warnings.some((entry) => entry.hostId === host.id)
  ) {
    noteHostReachable(userId, host.id);
  }
  if (host.config.kind === "local" || host.config.kind === "ssh") {
    try {
      const providerSet = new Set<ProviderId>(providers);
      let allPaseo;
      if (host.config.kind === "local") {
        allPaseo = listAllLocalPaseoSessions({ includeArchived: true });
      } else {
        const snapshot = await fetchRemotePaseoSnapshot(host.config, {
          timeoutMs: SESSION_INDEX_SSH_PROVIDER_TIMEOUT_MS,
          signal,
        });
        allPaseo = snapshot.agents;
        if (snapshot.workspaces.length > 0 || snapshot.agents.length > 0) {
          // Incrementally bind remote Paseo subtasks & sessions on the same SSH round-trip.
          await withTaskWorkspaceFence(() => {
            syncPaseoTaskWorkspacesFromSnapshot(
              userId,
              host,
              {
                projects: snapshot.projects,
                workspaces: snapshot.workspaces,
                agents: snapshot.agents,
              },
              {
                allowedProjectCwds: resolveAllowedProjectCwdsForHost(userId, host.id),
                verifyExistsOnDisk: false,
              },
            );
          }).catch(() => {
            /* keep session indexing resilient if task-workspace sync fails */
          });
        }
      }
      const paseoSessions = allPaseo.filter(
        (entry) => providerSet.has(entry.underlyingProvider) || providerSet.has(entry.provider),
      );
      signal?.throwIfAborted();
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
        signal?.throwIfAborted();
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
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      /* Paseo discovery is strictly optional and read-only */
    }
  }
  return sessions;
}

export interface IndexedSessionFilters {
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
  signal?: AbortSignal;
}

export async function discoverIndexedSessions(
  userId: string,
  filters: IndexedSessionFilters,
): Promise<{
  sessions: IndexedSession[];
  total?: number;
  warnings: SessionDiscoveryWarning[];
}> {
  filters.signal?.throwIfAborted();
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
    filters.signal?.throwIfAborted();
    return cached.result;
  }
  try {
    const result = await runSingleFlightDiscovery(
      flightKey,
      async (signal) => {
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
              signal,
            ),
          ),
        );
        signal.throwIfAborted();
        const normalizedQuery = filters.query.toLowerCase();
        const delegationActivity = delegationActivityByBinding(userId);
        const turnLinkGroups = listTurnLinkGroupsForUser(userId);
        const sorted = groups
          .flat()
          .map((session): IndexedSession => {
            const linkMeta = turnLinkGroups.get(`${session.hostId}\u0000${session.nativeId}`)
              ?? turnLinkGroups.get(`${session.hostId}\u0000${session.id}`);
            return {
              ...session,
              delegationCount: session.provider === "codex"
                ? delegationActivity.get(`${session.hostId}\u0000${session.nativeId}`)?.count ?? 0
                : 0,
              activeDelegationCount: session.provider === "codex"
                ? delegationActivity.get(`${session.hostId}\u0000${session.nativeId}`)?.activeCount ?? 0
                : 0,
              turnLinkGroupId: linkMeta?.groupId ?? null,
              linkedProviders: linkMeta?.providers ?? [],
            };
          })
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
        const total = sorted.length;
        const sessions = selectBalancedSessions(sorted, filters.limit);
        return { sessions, total, warnings };
      },
      filters.signal,
    );
    filters.signal?.throwIfAborted();
    sessionIndexSnapshots.set(flightKey, { at: Date.now(), result });
    return result;
  } catch (error) {
    if (filters.signal?.aborted) throw filters.signal.reason ?? error;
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

export async function findDiscoverableSession(
  userId: string,
  host: HostRow,
  provider: ProviderId,
  nativeId: string,
): Promise<IndexedSession | null> {
  const warnings: SessionDiscoveryWarning[] = [];
  const sessions = await discoverForHost(
    userId,
    host,
    [provider],
    "",
    listWorkspaces(userId),
    warnings,
    undefined,
  );
  return sessions.find((session) => session.nativeId === nativeId) ?? null;
}
