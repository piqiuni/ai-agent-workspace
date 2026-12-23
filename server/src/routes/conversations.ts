import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  countTurnActivity,
  getHost,
  isConversationEffectivelyArchived,
  listHosts,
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

export const conversationsRouter = express.Router();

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
