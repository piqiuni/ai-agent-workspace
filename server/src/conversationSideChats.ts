import { createHash, randomUUID } from "node:crypto";
import { conversationIdentityKey, parseConversationIdentityKey, type ProviderId } from "./contracts.js";
import {
  SideChatError,
  type ConversationSideChatBoundary,
  type SideChatDirectModelSelection,
  type SideChatErrorCode,
  type SideChatExecutionMode,
  type SideChatModeRequest,
  type SideChatPermission,
  type SideChatStorage,
} from "./sideChatContract.js";
import {
  deleteEphemeralConversation, getConversationSideChat, getHost, getWorkspace,
  insertConversationSideChat, listConversationSideChats, listHosts, listWorkspaces,
  saveConversationState, updateConversationSideChat, type ConversationSideChatRow, type HostRow,
} from "./db.js";
import { WorkspaceScopeError, verifiedWorkspaceScope } from "./hostPathScope.js";
import { connectionFor } from "./hub.js";
import { cachedSummary, type SessionSummary, type TranscriptTurn } from "./sessions.js";
import { DIRECT_MODEL_HOST_ID, recordSovrelSessionTouch } from "./sessions/provenance.js";
import { isPaseoSessionId } from "./sessions/localPaseoSessions.js";
import type { UnifiedSessionProvider } from "./sessions/transcriptReaderTypes.js";
import { closeAcpSession } from "./providers/acp.js";
import {
  activeLocalClaudeTurns, interruptLocalClaudeResume, LocalClaudeResumeError, pendingLocalClaudeSessions,
} from "./providers/claude/localResume.js";
import {
  createAgySideChat, createClaudeSideChat, createCodexSideChat, evictNativeSideChatState,
  interruptNativeSideChat, providerSupportsNativeSideChat, sendNativeFollowUp,
  subscribeNativeSideChatStream, type NativeDispatchRuntime, type SideChatStreamListener,
} from "./sideChats/nativeDispatch.js";
import {
  closeContextSession, createContextSession, getContextSession, interruptContextSession,
  readParentRedactedSnapshot, resolveContextBackend, sendContextMessage, subscribeContextStream,
  type ContextRunnerRuntime,
} from "./sideChats/contextRunner.js";

export { SideChatError, type SideChatErrorCode } from "./sideChatContract.js";
export const MAX_OPEN_SIDE_CHATS_PER_PARENT = 12;

const MAX_TITLE_CHARS = 140;
const MAX_MODEL_CHARS = 128;
const MAX_EFFORT_CHARS = 32;
const MAX_MESSAGE_CHARS = 32_000;
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const SAFE_EFFORT = /^[A-Za-z0-9_-]{1,32}$/;

export interface CreateSideChatInput {
  parentConversationId: string;
  workspaceId?: string | null;
  storage?: SideChatStorage;
  mode?: SideChatModeRequest;
  hostId?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  initialMessage?: string | null;
  directModel?: SideChatDirectModelSelection | null;
  permission?: SideChatPermission;
}

export interface SideChatRuntime extends NativeDispatchRuntime, ContextRunnerRuntime {}

export interface SideChatCreation {
  sideChat: ConversationSideChatRow;
  session: SessionSummary & Record<string, unknown>;
}

interface ParsedParentTarget {
  rawId: string;
  provider: UnifiedSessionProvider;
  storageProvider: ProviderId;
  hostId: string;
  nativeId: string;
  sessionIdForReader: string;
}

function fail(status: number, code: SideChatErrorCode, message: string): never {
  throw new SideChatError(message, status, code);
}

function boundedPart(value: unknown, label: string, max = 500): string {
  const text = String(value ?? "").trim();
  if (!text || text.length > max || /[\u0000-\u001f\u007f]/.test(text)) {
    fail(400, "validation_failed", `${label} is invalid`);
  }
  return text;
}

function optionalModel(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  return SAFE_MODEL.test(text) ? text.slice(0, MAX_MODEL_CHARS) : fail(400, "validation_failed", "model is invalid");
}

function optionalEffort(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim().toLowerCase();
  return SAFE_EFFORT.test(text) ? text.slice(0, MAX_EFFORT_CHARS) : fail(400, "validation_failed", "reasoning effort is invalid");
}

function optionalMessage(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  return text && text.length <= MAX_MESSAGE_CHARS
    ? text
    : fail(400, "validation_failed", `message must be between 1 and ${MAX_MESSAGE_CHARS} characters`);
}

function parseDirectModelInput(value: unknown): SideChatDirectModelSelection | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object") fail(400, "validation_failed", "directModel is invalid");
  const c = value as Record<string, unknown>;
  return {
    endpointId: boundedPart(c.endpointId, "directModel.endpointId", 160),
    modelId: boundedPart(c.modelId, "directModel.modelId", 160),
  };
}

function parseParentTarget(userId: string, rawId: string, hostHint?: string | null): ParsedParentTarget {
  const identity = parseConversationIdentityKey(rawId);
  if (identity) {
    const readerId = identity.providerId === "agy"
      ? `agy:${identity.nativeId.replace(/^agy:/, "")}`
      : identity.providerId === "claude-code"
        ? `claude:${identity.nativeId.replace(/^claude:/, "")}`
        : identity.nativeId;
    return { rawId, provider: identity.providerId, storageProvider: identity.providerId, hostId: identity.hostId, nativeId: identity.nativeId, sessionIdForReader: readerId };
  }
  if (rawId.startsWith("direct-model:") || rawId.startsWith("dm:")) {
    const nativeId = rawId.replace(/^direct-model:/, "").replace(/^dm:/, "").trim();
    if (!nativeId || nativeId.length > 200) fail(400, "validation_failed", "direct-model parent ID is invalid");
    return { rawId, provider: "direct-model", storageProvider: "codex", hostId: DIRECT_MODEL_HOST_ID, nativeId, sessionIdForReader: `direct-model:${nativeId}` };
  }
  if (isPaseoSessionId(rawId)) {
    const hint = hostHint?.trim() || "";
    const host = hint ? getHost(userId, hint) : listHosts(userId).find((h) => h.config.kind === "local" && h.config.enabled !== false) ?? null;
    if (!host) fail(404, "not_found", "Paseo parent Host was not found");
    return { rawId, provider: "paseo", storageProvider: "codex", hostId: host.id, nativeId: rawId.slice("paseo:".length), sessionIdForReader: rawId };
  }
  fail(400, "validation_failed", "parent conversation identity is invalid");
}

function boundaryFor(
  parentConversationId: string, provider: string, hostId: string, workspaceId: string | null,
  sourceTurnId: string | null, sourceItems: number, now: number,
  extras: Partial<Pick<ConversationSideChatBoundary, "executionMode" | "fallbackReason" | "parentProvider" | "directModel" | "contextTurns">> = {},
): ConversationSideChatBoundary {
  const digest = createHash("sha256").update(JSON.stringify({
    parentConversationId, provider, hostId, workspaceId, sourceTurnId, sourceItems, at: now, executionMode: extras.executionMode ?? "native",
  })).digest("hex");
  return {
    at: now, sourceTurnId, sourceItems, digest,
    executionMode: extras.executionMode ?? "native",
    fallbackReason: extras.fallbackReason ?? null,
    parentProvider: extras.parentProvider ?? provider,
    ...(extras.directModel ? { directModel: extras.directModel } : {}),
    ...(extras.contextTurns !== undefined ? { contextTurns: extras.contextTurns } : {}),
  };
}

const sideTitle = (title: string | null): string => `Side · ${(title?.trim() || "parent").slice(0, MAX_TITLE_CHARS - 7)}`;

function fallbackCodeOf(error: unknown): string {
  if (error instanceof SideChatError || error instanceof LocalClaudeResumeError) {
    if (error.code === "conflict" || error.code === "session_busy_external") return "parent_busy";
    if (["path_unverified", "path_mapping_missing", "invalid_path"].includes(error.code)) return "workspace_unverified";
    return error.code;
  }
  const acpCode = (error as { code?: unknown } | null)?.code;
  if (typeof acpCode === "string" && acpCode.trim()) return acpCode.slice(0, 64);
  const msg = error instanceof Error ? error.message : String(error);
  return /not connected|offline|unreachable/i.test(msg) ? "host_offline" : "native_fork_failed";
}

function resolveWorkspaceRoot(
  userId: string, host: HostRow, workspaceId: string | null | undefined, required: boolean,
): { workspaceId: string | null; targetRoot: string | null } {
  const cleanId = workspaceId?.trim() || (!required ? listWorkspaces(userId).find((w) => w.hostId === host.id)?.id ?? "" : "");
  if (!cleanId) return required ? fail(400, "validation_failed", "workspace ID is invalid") : { workspaceId: null, targetRoot: null };
  const workspace = getWorkspace(userId, cleanId);
  if (!workspace || workspace.hostId !== host.id) {
    return required ? fail(404, "not_found", "parent Workspace was not found on this Host") : { workspaceId: null, targetRoot: null };
  }
  try {
    return { workspaceId: cleanId, targetRoot: verifiedWorkspaceScope(userId, host, cleanId).root };
  } catch (error) {
    if (error instanceof WorkspaceScopeError && !required) return { workspaceId: null, targetRoot: null };
    if (error instanceof WorkspaceScopeError) fail(error.status, error.code, error.message);
    throw error;
  }
}

async function createContextFallback(
  userId: string, relationId: string, target: ParsedParentTarget, workspaceId: string | null,
  model: string | null, effort: string | null, initialMessage: string | null,
  directModel: SideChatDirectModelSelection | null, fallbackReason: string, now: number, runtime: SideChatRuntime,
  permission: SideChatPermission = "readonly",
): Promise<SideChatCreation> {
  const backend = resolveContextBackend(userId, directModel, runtime);
  const snapshot = await readParentRedactedSnapshot(userId, { hostId: target.hostId, sessionId: target.sessionIdForReader, provider: target.provider }, runtime);
  const boundary = boundaryFor(target.rawId, target.provider, target.hostId, workspaceId, null, snapshot.turnCount, now, {
    executionMode: backend.executionMode, fallbackReason, parentProvider: target.provider, directModel: backend.directModel, contextTurns: snapshot.turnCount,
  });
  createContextSession({
    relationId, userId, parentConversationId: target.rawId, hostId: target.hostId, parentProvider: target.provider,
    parentTitle: snapshot.title, executionMode: backend.executionMode, fallbackReason, directModel: backend.directModel,
    contextSnapshot: snapshot.snapshot, contextTurnCount: snapshot.turnCount, cliHost: backend.cliHost, cliModel: model, permission, initialMessage,
  }, runtime);
  const ready = updateConversationSideChat(userId, relationId, {
    childConversationId: null, forkKind: "context", boundary, storage: "ephemeral", storageDowngraded: false, status: "ready", error: null, closedAt: null,
  });
  if (!ready) fail(502, "upstream_failed", "side-chat relation could not be completed");
  return {
    sideChat: ready,
    session: {
      id: `btw:${relationId}`, title: sideTitle(snapshot.title), cwd: null, nativeProjectId: null, projectId: null,
      source: target.storageProvider, updatedAt: now, createdAt: now, status: initialMessage ? "running" : "idle",
      model: backend.directModel?.modelId ?? model, reasoningEffort: effort, preview: null, liveOwner: "hub",
      ownership: "hub-owned", rolloutPath: null, provider: target.storageProvider, nativeId: `btw:${relationId}`,
      hostId: target.hostId, workspaceId, sideChatStorage: "ephemeral", executionMode: backend.executionMode,
      fallbackReason, sideChat: publicSideChat(ready),
    },
  };
}

export async function createConversationSideChat(
  userId: string, input: CreateSideChatInput, runtime: SideChatRuntime = {},
): Promise<SideChatCreation> {
  const mode: SideChatModeRequest = input.mode === undefined || input.mode === "native" ? "native" : input.mode === "auto" ? "auto" : fail(400, "validation_failed", "mode must be native or auto");
  const parentConversationId = boundedPart(input.parentConversationId, "parent conversation ID", 1_000);
  const target = parseParentTarget(userId, parentConversationId, input.hostId);
  const storage: SideChatStorage = input.storage === "ephemeral" || input.storage === "persistent"
    ? input.storage
    : mode === "auto" && input.storage === undefined ? "ephemeral" : fail(400, "validation_failed", "storage must be ephemeral or persistent");
  const model = optionalModel(input.model);
  const effort = optionalEffort(input.reasoningEffort);
  const initialMessage = optionalMessage(input.initialMessage);
  const directModel = parseDirectModelInput(input.directModel);
  const permission: SideChatPermission =
    input.permission === undefined || input.permission === "readonly"
      ? "readonly"
      : input.permission === "workspace-write"
        ? "workspace-write"
        : fail(400, "validation_failed", "permission must be readonly or workspace-write");
  const openCount = listConversationSideChats(userId, parentConversationId, 50).filter((e) => e.status === "creating" || e.status === "ready").length;
  if (openCount >= MAX_OPEN_SIDE_CHATS_PER_PARENT) {
    fail(409, "conflict", `A parent conversation can keep at most ${MAX_OPEN_SIDE_CHATS_PER_PARENT} open side chats`);
  }
  const now = runtime.now ?? Date.now();
  const isNativeProvider = target.provider === "codex" || target.provider === "claude-code" || target.provider === "agy";
  const host = isNativeProvider ? getHost(userId, target.hostId) : null;
  if (mode === "native") {
    if (!isNativeProvider) fail(409, "platform_unsupported", `${target.provider} does not support native side chats`);
    if (!host) fail(404, "not_found", "parent Host was not found");
    if (host.config.enabled === false) fail(409, "host_disabled", "parent Host is disabled");
    if (!providerSupportsNativeSideChat(host, target.storageProvider)) {
      fail(409, "platform_unsupported", `${target.provider} does not support native side chats on this Host`);
    }
  }
  const ws = host ? resolveWorkspaceRoot(userId, host, input.workspaceId, mode === "native") : { workspaceId: null, targetRoot: null };
  const relationId = randomUUID();
  const initialBoundary = boundaryFor(parentConversationId, target.provider, target.hostId, ws.workspaceId, null, 0, now, { executionMode: "native", parentProvider: target.provider });
  insertConversationSideChat({
    id: relationId, userId, parentConversationId, childConversationId: null, providerId: target.storageProvider,
    hostId: target.hostId, workspaceId: ws.workspaceId, forkKind: "native", storage, requestedStorage: storage,
    storageDowngraded: false, boundary: initialBoundary, status: "creating", model, reasoningEffort: effort, permission, error: null,
  });

  try {
    if (mode === "auto") {
      const immediate = target.provider === "direct-model" ? "direct_model_parent"
        : target.provider === "paseo" ? "paseo_readonly_parent"
        : directModel ? "explicit_direct_model"
        : !host ? "host_offline"
        : host.config.enabled === false ? "host_disabled"
        : !providerSupportsNativeSideChat(host, target.storageProvider) ? "platform_unsupported"
        : !ws.workspaceId || !ws.targetRoot ? "workspace_unverified" : null;
      if (immediate) return await createContextFallback(userId, relationId, target, ws.workspaceId, model, effort, initialMessage, directModel, immediate, now, runtime, permission);
    }
    const verifiedHost = host!, verifiedWsId = ws.workspaceId!, verifiedRoot = ws.targetRoot!;
    const identity = { nativeId: target.nativeId, providerId: target.storageProvider };
    let session: SessionSummary & Record<string, unknown>;
    let effectiveStorage: SideChatStorage = storage;
    let storageDowngraded = false;
    try {
      if (target.storageProvider === "codex") {
        session = await createCodexSideChat(relationId, userId, verifiedHost, identity, verifiedWsId, verifiedRoot, storage, model, effort, initialMessage, initialBoundary, runtime, permission);
      } else if (target.storageProvider === "claude-code") {
        session = await createClaudeSideChat(relationId, userId, verifiedHost, identity, verifiedWsId, verifiedRoot, storage, model, effort, initialMessage, initialBoundary, runtime, permission);
      } else {
        const agy = await createAgySideChat(relationId, userId, verifiedHost, identity, verifiedWsId, verifiedRoot, storage, initialMessage, initialBoundary, permission);
        session = agy.session;
        effectiveStorage = agy.storage;
        storageDowngraded = agy.storageDowngraded;
      }
    } catch (nativeError) {
      if (mode === "auto") {
        evictNativeSideChatState(userId, relationId);
        return await createContextFallback(userId, relationId, target, verifiedWsId, model, effort, initialMessage, directModel, fallbackCodeOf(nativeError), now, runtime, permission);
      }
      throw nativeError;
    }
    const parentSummary = cachedSummary(verifiedHost.id, target.nativeId) ?? null;
    const childNativeId = String(session.nativeId ?? session.id.replace(/^claude:|^agy:/g, ""));
    const childConversationId = conversationIdentityKey({ providerId: target.storageProvider, hostId: verifiedHost.id, nativeId: childNativeId });
    // Hide AGY side chats from lists, Quick Resume, and Recap even when downgraded to persistent.
    saveConversationState({
      userId, conversationId: childConversationId, provider: target.storageProvider, hostId: verifiedHost.id,
      nativeId: childNativeId, customTitle: sideTitle(parentSummary?.title ?? session.title),
      ephemeral: effectiveStorage === "ephemeral" || target.storageProvider === "agy",
    });
    recordSovrelSessionTouch({ userId, provider: target.storageProvider, hostId: verifiedHost.id, nativeId: childNativeId, sourceKind: "side_chat", at: now, metadata: { parentConversationId } }, runtime.database);
    const ready = updateConversationSideChat(userId, relationId, {
      childConversationId, forkKind: "native", boundary: { ...initialBoundary, executionMode: "native", fallbackReason: null },
      storage: effectiveStorage, storageDowngraded, status: "ready", error: null, closedAt: null,
    });
    if (!ready) fail(502, "upstream_failed", "side-chat relation could not be completed");
    return {
      sideChat: ready,
      session: {
        ...session,
        id: target.storageProvider === "agy" ? `agy:${childNativeId}` : target.storageProvider === "claude-code" ? `claude:${childNativeId}` : childNativeId,
        provider: target.storageProvider, nativeId: childNativeId, hostId: verifiedHost.id, workspaceId: verifiedWsId,
        identityKey: childConversationId, customTitle: sideTitle(parentSummary?.title ?? session.title),
        executionMode: "native" as SideChatExecutionMode, fallbackReason: null, sideChat: publicSideChat(ready),
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    updateConversationSideChat(userId, relationId, { status: "failed", error: message.slice(0, 1_000) });
    if (error instanceof SideChatError) throw error;
    if (error instanceof LocalClaudeResumeError) throw new SideChatError(error.message, error.status, error.code as SideChatErrorCode);
    const acpCode = (error as { code?: string }).code;
    if (typeof acpCode === "string") throw new SideChatError(message, Number((error as { status?: number }).status ?? 502), acpCode as SideChatErrorCode);
    throw new SideChatError(message, 502, "upstream_failed");
  }
}

export function publicSideChat(row: ConversationSideChatRow): Record<string, unknown> {
  const parentIdentity = parseConversationIdentityKey(row.parentConversationId);
  const childIdentity = row.childConversationId ? parseConversationIdentityKey(row.childConversationId) : null;
  const { userId: _userId, ...sideChat } = row;
  return {
    ...sideChat,
    parentStatus: parentIdentity ? cachedSummary(row.hostId, parentIdentity.nativeId)?.status ?? null : null,
    childStatus: childIdentity ? cachedSummary(row.hostId, childIdentity.nativeId)?.status ?? null : null,
  };
}

export const listPublicSideChats = (userId: string, parentConversationId: string): Record<string, unknown>[] =>
  listConversationSideChats(userId, parentConversationId).map(publicSideChat);

export async function sendSideChatMessage(
  userId: string, relationId: string, rawText: unknown,
  directModel?: SideChatDirectModelSelection | null, runtime: SideChatRuntime = {},
): Promise<{ messageId: string; sideChat: Record<string, unknown> }> {
  const text = optionalMessage(rawText) ?? fail(400, "validation_failed", "message text is required");
  const found = getConversationSideChat(userId, relationId) ?? fail(404, "not_found", "side-chat relation was not found");
  if (found.status === "closed") fail(409, "conflict", "side chat is closed");
  if (found.forkKind === "context") {
    return { messageId: sendContextMessage(userId, relationId, text, runtime).messageId, sideChat: publicSideChat(found) };
  }
  const host = getHost(userId, found.hostId) ?? fail(404, "not_found", "side-chat Host was not found");
  if (!found.childConversationId) fail(409, "conflict", "side-chat child session is not ready");
  const res = await sendNativeFollowUp(userId, host, relationId, found.providerId, found.parentConversationId, found.childConversationId, found.storage, found.boundary, text, runtime, found.permission);
  if (!res.busyFallbackReason) return { messageId: res.messageId, sideChat: publicSideChat(found) };
  const target = parseParentTarget(userId, found.parentConversationId, found.hostId);
  const backend = resolveContextBackend(userId, directModel ?? null, runtime);
  const snapshot = await readParentRedactedSnapshot(userId, { hostId: target.hostId, sessionId: target.sessionIdForReader, provider: target.provider }, runtime);
  createContextSession({
    relationId, userId, parentConversationId: found.parentConversationId, hostId: found.hostId, parentProvider: target.provider,
    parentTitle: snapshot.title, executionMode: backend.executionMode, fallbackReason: res.busyFallbackReason,
    directModel: backend.directModel, contextSnapshot: snapshot.snapshot, contextTurnCount: snapshot.turnCount,
    cliHost: backend.cliHost, permission: found.permission, priorMessages: res.priorMessages, initialMessage: text,
  }, runtime);
  const updated = updateConversationSideChat(userId, relationId, {
    forkKind: "context", storage: "ephemeral", status: "ready",
    boundary: { ...found.boundary, executionMode: backend.executionMode, fallbackReason: res.busyFallbackReason, directModel: backend.directModel, contextTurns: snapshot.turnCount },
  });
  return { messageId: res.messageId, sideChat: publicSideChat(updated ?? found) };
}

export function subscribeSideChatStream(userId: string, relationId: string, listener: SideChatStreamListener): () => void {
  const found = getConversationSideChat(userId, relationId) ?? fail(404, "not_found", "side-chat relation was not found");
  if (found.forkKind === "context" && getContextSession(userId, relationId)) return subscribeContextStream(userId, relationId, listener);
  return subscribeNativeSideChatStream(userId, relationId, listener, {
    relationId: found.id, forkKind: found.forkKind,
    executionMode: found.executionMode ?? (found.forkKind === "context" ? "context_direct_model" : "native"),
    fallbackReason: found.fallbackReason ?? null, directModel: found.boundary.directModel ?? null, contextTurnCount: found.boundary.contextTurns ?? 0,
  });
}

export async function interruptSideChat(
  userId: string, relationId: string, runtime: SideChatRuntime = {},
): Promise<{ ok: boolean; sideChat: Record<string, unknown> }> {
  const found = getConversationSideChat(userId, relationId) ?? fail(404, "not_found", "side-chat relation was not found");
  if (found.forkKind === "context") return { ok: interruptContextSession(userId, relationId), sideChat: publicSideChat(found) };
  const host = getHost(userId, found.hostId) ?? fail(404, "not_found", "side-chat Host was not found");
  return { ok: await interruptNativeSideChat(userId, host, relationId, found.providerId, found.childConversationId, runtime), sideChat: publicSideChat(found) };
}

export async function closeConversationSideChat(
  userId: string, relationId: string, runtime: SideChatRuntime = {},
): Promise<Record<string, unknown>> {
  const found = getConversationSideChat(userId, relationId) ?? fail(404, "not_found", "side-chat relation was not found");
  if (found.status === "closed") return publicSideChat(found);
  closeContextSession(userId, relationId);
  evictNativeSideChatState(userId, relationId);
  if (found.forkKind === "native" && found.childConversationId) {
    const host = getHost(userId, found.hostId);
    const childIdentity = parseConversationIdentityKey(found.childConversationId);
    if (host && childIdentity) {
      if (found.providerId === "codex" && found.storage === "ephemeral") {
        try { await (runtime.connection ?? connectionFor(userId, host)).request("thread/delete", { threadId: childIdentity.nativeId }, 20_000); } catch { /* ignore missing legacy thread */ }
        deleteEphemeralConversation(userId, found.childConversationId);
      } else if (found.providerId === "claude-code") {
        interruptLocalClaudeResume(childIdentity.nativeId);
        if (found.storage === "ephemeral") {
          pendingLocalClaudeSessions.delete(childIdentity.nativeId);
          activeLocalClaudeTurns.delete(childIdentity.nativeId);
          deleteEphemeralConversation(userId, found.childConversationId);
        }
      } else if (found.providerId === "agy" && found.storage === "ephemeral") {
        closeAcpSession(userId, found.hostId, `agy:${childIdentity.nativeId}`);
        deleteEphemeralConversation(userId, found.childConversationId);
      }
    }
  }
  const closed = updateConversationSideChat(userId, found.id, { status: "closed", closedAt: Date.now(), error: null });
  return closed ? publicSideChat(closed) : fail(502, "upstream_failed", "side-chat relation could not be closed");
}

export function reopenConversationSideChat(userId: string, relationId: string): Record<string, unknown> {
  const found = getConversationSideChat(userId, relationId) ?? fail(404, "not_found", "side-chat relation was not found");
  if (found.status !== "closed") fail(409, "conflict", "side chat is not closed");
  if (found.storage === "ephemeral") fail(409, "storage_unsupported", "Ephemeral side chats cannot be reopened after they are closed");
  const reopened = updateConversationSideChat(userId, relationId, { status: "ready", closedAt: null, error: null });
  return reopened ? publicSideChat(reopened) : fail(502, "upstream_failed", "side-chat relation could not be reopened");
}

export function saveConversationSideChat(userId: string, relationId: string): Record<string, unknown> {
  const found = getConversationSideChat(userId, relationId) ?? fail(404, "not_found", "side-chat relation was not found");
  return found.storage === "persistent" ? publicSideChat(found) : fail(409, "storage_unsupported", "This Provider cannot promote an ephemeral side thread into a persistent one");
}

export const sideChatTranscriptTurns = (turns: readonly TranscriptTurn[]): TranscriptTurn[] => turns.slice(-80);
