import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  getConversationForkByTarget,
  getConversationState,
  getHost,
  isConversationEffectivelyArchived,
  listHosts,
  listWorkspaces,
  saveConversationStateWithArchiveCascade,
  type HostRow,
  type WorkspaceRow,
} from "../db.js";
import { conversationIdentityKey, PROVIDER_IDS, type ProviderId } from "../contracts.js";
import { discoverClaudeSessions } from "../claude.js";
import { listAgyConversations, hostSupportsAgy } from "../agy.js";
import { listSessions } from "../sessions.js";
import { connectionFor } from "../hub.js";

export const conversationsRouter = express.Router();

interface IndexedSession extends Record<string, unknown> {
  id: string;
  title: string;
  cwd: string | null;
  updatedAt: number | null;
  status: string;
  provider: ProviderId;
  hostId: string;
  hostName: string;
  nativeId: string;
  identityKey: string;
  workspaceId: string | null;
  logicalProjectId: string | null;
  archived: boolean;
  unread: boolean;
  forkOrigin?: {
    id: string;
    sourceConversationId: string;
    sourceProviderId: ProviderId;
    sourceHostId: string;
    sourceNativeId: string;
    sourceTitle: string;
    kind: "native" | "context";
    state: "creating" | "ready" | "failed";
  } | null;
}

function normalizePath(value: string): { value: string; insensitive: boolean } {
  const slashed = value.replace(/[\\/]+/g, "/").replace(/\/$/, "") || "/";
  return {
    value: /^[A-Za-z]:\//.test(slashed) ? slashed.toLowerCase() : slashed,
    insensitive: /^[A-Za-z]:\//.test(slashed),
  };
}

function workspaceFor(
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

function providerAvailable(host: HostRow, provider: ProviderId): boolean {
  if (provider === "agy") return hostSupportsAgy(host);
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

function stateOf(
  userId: string,
  provider: ProviderId,
  host: HostRow,
  nativeId: string,
  session: Record<string, unknown>,
  workspaces: WorkspaceRow[],
): IndexedSession {
  const identityKey = conversationIdentityKey({
    providerId: provider,
    hostId: host.id,
    nativeId,
  });
  const saved = getConversationState(userId, identityKey);
  const fork = getConversationForkByTarget(userId, identityKey);
  const cwd = typeof session.cwd === "string" ? session.cwd : null;
  const workspace = workspaceFor(host.id, cwd, workspaces);
  const updatedAt = typeof session.updatedAt === "number" ? session.updatedAt : null;
  return {
    ...session,
    provider,
    hostId: host.id,
    hostName: host.config.name,
    nativeId,
    identityKey,
    cwd,
    workspaceId: workspace?.id ?? null,
    logicalProjectId: workspace?.projectId ?? null,
    archived: isConversationEffectivelyArchived(userId, identityKey),
    unread: updatedAt !== null && updatedAt > (saved?.lastReadAt ?? 0),
    forkOrigin: fork
      ? {
          id: fork.id,
          sourceConversationId: fork.sourceConversationId,
          sourceProviderId: fork.sourceProviderId,
          sourceHostId: fork.sourceHostId,
          sourceNativeId: fork.sourceNativeId,
          sourceTitle: fork.sourceTitle,
          kind: fork.kind,
          state: fork.state,
        }
      : null,
  } as IndexedSession;
}

async function discoverForHost(
  userId: string,
  host: HostRow,
  providers: ProviderId[],
  query: string,
  workspaces: WorkspaceRow[],
  warnings: Array<{ hostId: string; provider: ProviderId; message: string }>,
): Promise<IndexedSession[]> {
  const sessions: IndexedSession[] = [];
  await Promise.all(
    providers
      .filter((provider) => providerAvailable(host, provider))
      .map(async (provider) => {
        try {
          if (provider === "codex") {
            const result = await listSessions(connectionFor(userId, host), {
              limit: 150,
              search: query || null,
            });
            sessions.push(
              ...result.sessions.map((session) =>
                stateOf(userId, provider, host, session.id, session as unknown as Record<string, unknown>, workspaces),
              ),
            );
            return;
          }
          if (provider === "agy") {
            const result = await listAgyConversations(userId, host, { search: query });
            sessions.push(
              ...result.conversations.map((session) =>
                stateOf(
                  userId,
                  provider,
                  host,
                  session.conversationId,
                  session as unknown as Record<string, unknown>,
                  workspaces,
                ),
              ),
            );
            if (result.warning) warnings.push({ hostId: host.id, provider, message: result.warning });
            return;
          }
          const result = await discoverClaudeSessions(host.config, 250);
          sessions.push(
            ...result.map((session) =>
              stateOf(userId, provider, host, session.nativeId, session as unknown as Record<string, unknown>, workspaces),
            ),
          );
        } catch (error) {
          warnings.push({ hostId: host.id, provider, message: (error as Error).message });
        }
      }),
  );
  return sessions;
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
  const archiveFilter = String(req.query.archived ?? "0");
  if (!["0", "1", "all"].includes(archiveFilter)) {
    res.status(400).json({ error: "archived filter is invalid", code: "validation_failed" });
    return;
  }
  const hosts = listHosts(user.id).filter(
    (host) => host.config.enabled !== false && (!hostFilter || host.id === hostFilter),
  );
  const providers = providerFilter
    ? [providerFilter as ProviderId]
    : [...PROVIDER_IDS];
  const workspaces = listWorkspaces(user.id);
  const warnings: Array<{ hostId: string; provider: ProviderId; message: string }> = [];
  const groups = await Promise.all(
    hosts.map((host) =>
      discoverForHost(user.id, host, providers, query, workspaces, warnings),
    ),
  );
  const normalizedQuery = query.toLowerCase();
  const sessions = groups
    .flat()
    .filter((session) => {
      if (archiveFilter === "0" && session.archived) return false;
      if (archiveFilter === "1" && !session.archived) return false;
      if (statusFilter && session.status !== statusFilter) return false;
      if (projectFilter && session.logicalProjectId !== projectFilter) return false;
      if (!normalizedQuery) return true;
      return [
        session.title,
        session.preview,
        session.cwd,
        session.nativeId,
        session.hostName,
      ].some((value) => typeof value === "string" && value.toLowerCase().includes(normalizedQuery));
    })
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
    .slice(0, limit);
  res.json({ sessions, nextCursor: null, warnings });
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
  const hasArchived = typeof body.archived === "boolean";
  const hasReadTime = body.readThroughAt !== undefined;
  if (!hasArchived && !hasReadTime) {
    res.status(400).json({ error: "conversation state is empty", code: "validation_failed" });
    return;
  }
  let lastReadAt: number | undefined;
  if (hasReadTime) {
    const value = Number(body.readThroughAt);
    if (!Number.isFinite(value) || value < 0) {
      res.status(400).json({ error: "readThroughAt is invalid", code: "validation_failed" });
      return;
    }
    lastReadAt = Math.min(Math.trunc(value), Date.now() + 60_000);
  }
  const state = saveConversationStateWithArchiveCascade({
    userId: user.id,
    conversationId: identityKey,
    provider,
    hostId,
    nativeId,
    ...(hasArchived ? { archived: body.archived as boolean } : {}),
    ...(lastReadAt === undefined ? {} : { lastReadAt }),
  });
  res.json({
    archived: isConversationEffectivelyArchived(user.id, identityKey),
    lastReadAt: state.lastReadAt,
    identityKey,
  });
});
