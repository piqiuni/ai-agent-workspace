import {
  getConversationForkByTarget,
  getConversationSideChatByChild,
  getConversationState,
  isConversationEffectivelyArchived,
  type HostRow,
  type WorkspaceRow,
} from "../db.js";
import {
  conversationIdentityKey,
  type ConversationArchiveAncestor,
  type ProviderId,
} from "../contracts.js";
import type { SessionSummary } from "../sessions.js";
import { normalizeExternalActivity } from "../sessions/ownershipEvidence.js";
import {
  archivedByOf,
  workspaceFor,
} from "./conversationDiscoveryHelpers.js";
import { resolveConversationMetadata } from "./conversationStateHelpers.js";

export interface IndexedSession extends Record<string, unknown> {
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
  archivedBy: ConversationArchiveAncestor[];
  archivedByUnresolved: boolean;
  delegationCount?: number;
  activeDelegationCount?: number;
  turnLinkGroupId?: string | null;
  linkedProviders?: ProviderId[];
  unread: boolean;
  customTitle?: string | null;
  markedUnread?: boolean;
  pinned?: boolean;
  tags?: string[];
  ephemeral?: boolean;
  promotedWorkspaceId?: string | null;
  promotedProjectId?: string | null;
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
  sideChat?: {
    id: string;
    parentConversationId: string;
    forkKind: "native" | "context";
    storage: "ephemeral" | "persistent";
    requestedStorage: "ephemeral" | "persistent";
    storageDowngraded: boolean;
    status: "creating" | "ready" | "failed" | "closed";
    permission: "readonly" | "workspace-write";
  } | null;
}

export function stateOf(
  userId: string,
  provider: ProviderId,
  host: HostRow,
  nativeId: string,
  session: Record<string, unknown>,
  workspaces: WorkspaceRow[],
): IndexedSession {
  const ownedSession = normalizeExternalActivity(
    session as unknown as SessionSummary,
  );
  const identityKey = conversationIdentityKey({
    providerId: provider,
    hostId: host.id,
    nativeId,
  });
  const saved = getConversationState(userId, identityKey);
  const fork = getConversationForkByTarget(userId, identityKey);
  const sideChat = getConversationSideChatByChild(userId, identityKey);
  const archivedBy = archivedByOf(userId, identityKey);
  const cwd = typeof ownedSession.cwd === "string" ? ownedSession.cwd : null;
  const workspace = workspaceFor(host.id, cwd, workspaces);
  const updatedAt =
    typeof ownedSession.updatedAt === "number" ? ownedSession.updatedAt : null;
  const meta = resolveConversationMetadata(
    String(ownedSession.title ?? ""),
    updatedAt,
    saved,
  );
  const isExternalLive =
    ownedSession.externalBusy === true && ownedSession.liveOwner === "external";
  const isHubLive = ownedSession.liveOwner === "hub";
  const isStaticReadonly =
    !isExternalLive && !isHubLive &&
    (ownedSession.ownership === "linked-readonly" ||
      ownedSession.source === "paseo" ||
      ownedSession.source === "agy-local");
  const demoteGhostRunning =
    isStaticReadonly &&
    (ownedSession.status === "running" || ownedSession.status === "waiting");
  const nativeArchived = session.archived === true;
  const nativeUnarchivedInHub = Boolean(
    saved?.unarchivedAt && !saved.archived && saved.unarchivedAt >= (updatedAt ?? 0),
  );
  return {
    ...ownedSession,
    status: demoteGhostRunning ? "idle" : ownedSession.status,
    ...meta,
    provider,
    hostId: host.id,
    hostName: host.config.name,
    nativeId,
    identityKey,
    cwd,
    workspaceId: workspace?.id ?? null,
    logicalProjectId: workspace?.projectId ?? null,
    archived:
      isConversationEffectivelyArchived(userId, identityKey) ||
      (nativeArchived && !nativeUnarchivedInHub),
    archivedBy: archivedBy.ancestors,
    archivedByUnresolved: archivedBy.unresolved,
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
    sideChat: sideChat
      ? {
          id: sideChat.id,
          parentConversationId: sideChat.parentConversationId,
          forkKind: sideChat.forkKind,
          storage: sideChat.storage,
          requestedStorage: sideChat.requestedStorage,
          storageDowngraded: sideChat.storageDowngraded,
          status: sideChat.status,
          permission: sideChat.permission,
        }
      : null,
  } as IndexedSession;
}
