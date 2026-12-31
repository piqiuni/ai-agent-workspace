import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  countTurnActivity,
  getHost,
  isConversationEffectivelyArchived,
  listHosts,
  listProjects,
  listTurnActivity,
  listTurnFailures,
  listWorkspaces,
  saveConversationStateWithArchiveCascade,
} from "../db.js";
import {
  conversationIdentityKey,
  PROVIDER_IDS,
  type ProviderId,
} from "../contracts.js";
import { cachedSummary } from "../sessions.js";
import { disabledHostPayload, HostDisabledError, isHostDisabled } from "../hostDisabled.js";
import { RecapDomainError } from "../recap/types.js";
import {
  listAggregateMentionCandidates,
  resolveAggregateMention,
  type AggregateMentionKind,
} from "../mentions/aggregateResolver.js";
import { db as coreDb } from "../db/core.js";
import {
  boundedMentionItemIds,
  boundedMentionTurns,
  buildMentionCitation,
  frozenMentionCitation,
  MENTION_PROVIDER_IDS,
  mentionIdentityKey,
  MentionRequestError,
  readMention,
  rememberMentionCitation,
  type MentionProviderId,
} from "../mentions.js";
import {
  isPaseoSessionId,
  listAllLocalPaseoSessions,
} from "../sessions/localPaseoSessions.js";
import { listDirectModelChats } from "../sessions/transcriptReaderAdapters.js";
import {
  archivedByOf,
  workspaceFor,
} from "./conversationDiscoveryHelpers.js";
import {
  discoverIndexedSessions,
  findDiscoverableSession,
  invalidateSessionIndexSnapshots,
} from "../sessionIndex.js";
export { invalidateSessionIndexSnapshots } from "../sessionIndex.js";
import {
  parseConversationStatePatch,
  parseEphemeralSessionFilter,
} from "./conversationStateHelpers.js";
import { conversationNamingRouter } from "./conversationNaming.js";
import { searchSessionsDeep } from "../sessionSearch.js";

export const conversationsRouter = express.Router();

conversationsRouter.use("/naming", conversationNamingRouter);

conversationsRouter.get("/search", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const providerRaw = String(req.query.provider ?? "");
  if (providerRaw && !PROVIDER_IDS.includes(providerRaw as ProviderId)) {
    res.status(400).json({ error: "provider is invalid", code: "validation_failed" });
    return;
  }
  const archiveRaw = String(req.query.archived ?? "0");
  if (!["0", "1", "all"].includes(archiveRaw)) {
    res.status(400).json({ error: "archived filter is invalid", code: "validation_failed" });
    return;
  }
  const hosts = listHosts(user.id).filter((h) => h.config.enabled !== false);
  const projectNamesById = new Map<string, string>(
    listProjects(user.id).map((p) => [p.id, p.name]),
  );
  const result = await searchSessionsDeep(user.id, {
    hosts,
    workspaces: listWorkspaces(user.id),
    projectNamesById,
    query: String(req.query.q ?? ""),
    hostFilter: String(req.query.host ?? "") || undefined,
    projectFilter: String(req.query.project ?? "") || undefined,
    providerFilter: (providerRaw || null) as ProviderId | null,
    statusFilter: String(req.query.status ?? "") || undefined,
    archiveFilter: archiveRaw as "0" | "1" | "all",
    includeContent: String(req.query.includeContent ?? "") === "1",
    limit: Number(req.query.limit ?? 80) || 80,
    fresh: String(req.query.fresh ?? "") === "1",
  });
  res.json(result);
});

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
  const { sessions, total, warnings } = await discoverIndexedSessions(user.id, {
    providers, hosts, workspaces, query, archiveFilter, statusFilter, projectFilter,
    ephemeralFilter, limit, fresh,
  });
  res.json({ sessions, total, nextCursor: null, warnings });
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

const PROVIDER_QUERY_ALIASES = new Set([
  "codex",
  "agy",
  "antigravity",
  "claude",
  "claude-code",
  "claude code",
  "paseo",
  "direct",
  "direct-model",
  "direct model",
  "model",
]);

function matchesMentionQuery(
  query: string,
  fields: ReadonlyArray<string | null | undefined>,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((value) => typeof value === "string" && value.toLowerCase().includes(needle));
}

/**
 * Read-only mention index. It shares the session discovery path and merges
 * optional user-scoped Direct Model Gateway chats so a mention cannot name a
 * conversation the user cannot already see.
 */
conversationsRouter.get("/mentions", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const providerFilter = String(req.query.provider ?? "");
  if (providerFilter && !(MENTION_PROVIDER_IDS as readonly string[]).includes(providerFilter)) {
    res.status(400).json({ error: "provider is invalid", code: "validation_failed" });
    return;
  }
  const hostFilter = String(req.query.host ?? "");
  const hostRowForFilter = hostFilter && hostFilter !== "gateway" ? getHost(user.id, hostFilter) : null;
  if (hostFilter && hostFilter !== "gateway" && !hostRowForFilter) {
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
  const allEnabledHosts = listHosts(user.id).filter((host) => host.config.enabled !== false);
  const lowerQuery = query.toLowerCase();
  const queryMatchesProviderOrHost =
    PROVIDER_QUERY_ALIASES.has(lowerQuery) ||
    Boolean(
      lowerQuery &&
        allEnabledHosts.some(
          (host) =>
            host.id.toLowerCase().includes(lowerQuery) ||
            String(host.config.name ?? "").toLowerCase().includes(lowerQuery),
        ),
    );
  const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 100);
  const hosts = allEnabledHosts.filter((host) => !hostFilter || host.id === hostFilter);
  const mentions: Array<{
    id: string;
    title: string;
    provider: MentionProviderId;
    hostId: string;
    hostName: string;
    nativeId: string;
    identityKey: string;
    workspaceId: string | null;
    logicalProjectId: string | null;
    cwd: string | null;
    status: string;
    updatedAt: number | null;
    archived: boolean;
  }> = [];
  let warnings: Array<{ hostId: string; provider: ProviderId; message: string }> = [];

  if (providerFilter !== "direct-model" && hostFilter !== "gateway") {
    const providers =
      providerFilter && providerFilter !== "paseo"
        ? [providerFilter as ProviderId]
        : [...PROVIDER_IDS];
    const discovered = await discoverIndexedSessions(user.id, {
      providers,
      hosts,
      workspaces: listWorkspaces(user.id),
      query: queryMatchesProviderOrHost ? "" : query,
      archiveFilter,
      statusFilter,
      projectFilter,
      limit: queryMatchesProviderOrHost ? Math.max(limit, 100) : limit,
    });
    warnings = discovered.warnings;
    for (const session of discovered.sessions) {
      const isPaseo = isPaseoSessionId(session.nativeId);
      const effectiveProvider: MentionProviderId = isPaseo ? "paseo" : session.provider;
      if (providerFilter === "paseo" && !isPaseo) continue;
      const providerAlias =
        effectiveProvider === "agy"
          ? "antigravity"
          : effectiveProvider === "claude-code"
            ? "claude code"
            : "";
      if (
        !matchesMentionQuery(query, [
          session.title,
          session.customTitle,
          typeof session.preview === "string" ? session.preview : null,
          session.cwd,
          session.nativeId,
          session.hostName,
          session.hostId,
          effectiveProvider,
          providerAlias,
          ...(Array.isArray(session.tags) ? session.tags : []),
        ])
      ) {
        continue;
      }
      mentions.push({
        id: session.id,
        title: session.title,
        provider: effectiveProvider,
        hostId: session.hostId,
        hostName: session.hostName,
        nativeId: session.nativeId,
        identityKey: isPaseo
          ? mentionIdentityKey({
              providerId: "paseo",
              hostId: session.hostId,
              nativeId: session.nativeId,
            })
          : session.identityKey,
        workspaceId: session.workspaceId,
        logicalProjectId: session.logicalProjectId,
        cwd: session.cwd,
        status: session.status,
        updatedAt: session.updatedAt,
        archived: session.archived,
      });
    }
  }

  if (
    (!providerFilter || providerFilter === "direct-model") &&
    (!statusFilter || statusFilter === "idle") &&
    archiveFilter !== "1" &&
    !projectFilter
  ) {
    try {
      const dmHost =
        hostRowForFilter ??
        allEnabledHosts.find((host) => host.config.kind === "local") ??
        allEnabledHosts[0] ??
        null;
      const dmHostId = hostFilter === "gateway" ? "gateway" : (dmHost?.id ?? "gateway");
      const dmHostName = dmHostId === "gateway" ? "Gateway" : (dmHost?.config.name ?? dmHostId);
      for (const chat of listDirectModelChats(coreDb, user.id, dmHostId, limit)) {
        if (
          !matchesMentionQuery(query, [
            chat.title,
            chat.preview,
            chat.nativeId,
            "direct-model",
            "direct model",
            "direct",
            "model",
            dmHostName,
            dmHostId,
          ])
        ) {
          continue;
        }
        mentions.push({
          id: chat.id,
          title: chat.title,
          provider: "direct-model",
          hostId: dmHostId,
          hostName: dmHostName,
          nativeId: chat.nativeId,
          identityKey: mentionIdentityKey({
            providerId: "direct-model",
            hostId: dmHostId,
            nativeId: chat.nativeId,
          }),
          workspaceId: null,
          logicalProjectId: null,
          cwd: null,
          status: chat.status,
          updatedAt: chat.updatedAt,
          archived: false,
        });
      }
    } catch {
      /* Direct Model Gateway tables are optional until initialized. */
    }
  }

  mentions.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
  res.json({
    mentions: mentions.slice(0, limit),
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
    !(MENTION_PROVIDER_IDS as readonly string[]).includes(provider) ||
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
  const mentionProvider = provider as MentionProviderId;
  const host =
    mentionProvider === "direct-model" && hostId === "gateway"
      ? null
      : getHost(user.id, hostId);
  if (mentionProvider !== "direct-model" && !host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  if (mentionProvider === "direct-model" && hostId !== "gateway" && !host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  const identityKey = mentionIdentityKey({
    providerId: mentionProvider,
    hostId,
    nativeId,
  });
  if (body.identityKey && String(body.identityKey) !== identityKey) {
    res.status(400).json({ error: "mention identity does not match", code: "validation_failed" });
    return;
  }
  if (host && isHostDisabled(host.config)) {
    const frozen = frozenMentionCitation(user.id, identityKey);
    if (frozen) {
      res.json({ citation: frozen });
      return;
    }
    res.status(409).json(disabledHostPayload());
    return;
  }

  let sourceReadSucceeded = false;
  try {
    const turns = boundedMentionTurns(body.turns);
    const itemIds = boundedMentionItemIds(body.itemIds);
    // A native ID is not authorization by itself. Resolve must name a session
    // the current user can already discover on this Host and Provider.
    let discoverable = true;
    if (mentionProvider === "direct-model") {
      // `readDirectModelChat` enforces strict `user_id = ? AND id = ?` ownership.
      discoverable = true;
    } else if (mentionProvider === "paseo" || isPaseoSessionId(nativeId)) {
      if (!host || host.config.kind !== "local") {
        discoverable = false;
      } else {
        const bare = nativeId.replace(/^paseo:/, "");
        const canonical = isPaseoSessionId(nativeId) ? nativeId : `paseo:${nativeId}`;
        discoverable = listAllLocalPaseoSessions({ includeArchived: true }).some(
          (entry) => entry.nativeId === canonical || entry.agentId === bare,
        );
      }
    } else {
      discoverable = Boolean(
        await findDiscoverableSession(user.id, host!, mentionProvider, nativeId),
      );
    }
    if (!discoverable) {
      const frozen = frozenMentionCitation(user.id, identityKey);
      if (frozen) {
        res.json({ citation: frozen });
        return;
      }
      res.status(404).json({ error: "mention source was not found", code: "not_found" });
      return;
    }
    const source = await readMention(user.id, host, mentionProvider, nativeId, turns);
    sourceReadSucceeded = true;
    const workspace = host ? workspaceFor(host.id, source.summary.cwd, listWorkspaces(user.id)) : null;
    const citation = buildMentionCitation(source.identity, source.summary, source.turns, {
      itemIds,
      workspaceId: workspace?.id ?? null,
      hostName: host?.config.name ?? "Gateway",
    });
    rememberMentionCitation(user.id, citation);
    res.json({ citation });
  } catch (error) {
    if (error instanceof MentionRequestError) {
      if (!sourceReadSucceeded && (error.code === "conflict" || error.code === "upstream_failed")) {
        const frozen = frozenMentionCitation(user.id, identityKey);
        if (frozen) {
          res.json({ citation: frozen });
          return;
        }
      }
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    if (!sourceReadSucceeded && error instanceof Error && /host is disabled/.test(error.message)) {
      const frozen = frozenMentionCitation(user.id, identityKey);
      if (frozen) {
        res.json({ citation: frozen });
        return;
      }
      res.status(409).json(disabledHostPayload());
      return;
    }
    if (!sourceReadSucceeded) {
      const frozen = frozenMentionCitation(user.id, identityKey);
      if (frozen) {
        res.json({ citation: frozen });
        return;
      }
    }
    res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
  }
});

const AGGREGATE_KINDS = new Set<AggregateMentionKind>(["host", "date", "recap"]);

conversationsRouter.get("/mentions/aggregates", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const kindRaw = String(req.query.kind ?? "").trim();
  if (kindRaw && !AGGREGATE_KINDS.has(kindRaw as AggregateMentionKind)) {
    res.status(400).json({ error: "aggregate kind is invalid", code: "validation_failed" });
    return;
  }
  const query = String(req.query.q ?? "").trim().slice(0, 160);
  const limitValue = Number(req.query.limit ?? 40);
  const limit = Number.isFinite(limitValue) ? Math.min(Math.max(Math.trunc(limitValue), 1), 80) : 40;
  try {
    const result = listAggregateMentionCandidates(user.id, query, {
      ...(kindRaw ? { kind: kindRaw as AggregateMentionKind } : {}),
      limit,
    });
    res.json(result);
  } catch (error) {
    if (error instanceof RecapDomainError || error instanceof MentionRequestError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
  }
});

conversationsRouter.post("/mentions/aggregates/resolve", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const kind = String(body.kind ?? "").trim();
  if (!AGGREGATE_KINDS.has(kind as AggregateMentionKind)) {
    res.status(400).json({ error: "aggregate mention kind is invalid", code: "validation_failed" });
    return;
  }
  if (typeof body.ref !== "string" || !body.ref.trim() || body.ref.length > 200 || /[\u0000-\u001f\u007f]/.test(body.ref)) {
    res.status(400).json({ error: "aggregate mention ref is invalid", code: "validation_failed" });
    return;
  }
  try {
    const citation = await resolveAggregateMention(user.id, {
      kind: kind as AggregateMentionKind,
      ref: body.ref.trim(),
      ...(body.timeZone !== undefined ? { timeZone: String(body.timeZone) } : {}),
      ...(body.cutoverHour !== undefined ? { cutoverHour: Number(body.cutoverHour) } : {}),
    });
    res.json({ citation });
  } catch (error) {
    if (error instanceof HostDisabledError) {
      res.status(409).json(disabledHostPayload());
      return;
    }
    if (error instanceof MentionRequestError || error instanceof RecapDomainError) {
      res.status(error.status).json({ error: error.message, code: error.code });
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
    pinned: state.pinned,
    tags: state.tags,
    identityKey,
  });
});
