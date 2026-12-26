import { createHash, randomUUID } from "node:crypto";
import {
  conversationIdentityKey,
  parseConversationIdentityKey,
  type ProviderId,
} from "./contracts.js";
import {
  type ConversationSideChatBoundary,
  type SideChatStorage,
} from "./sideChatContract.js";
import {
  deleteEphemeralConversation,
  getConversationSideChat,
  getHost,
  getWorkspace,
  insertConversationSideChat,
  listConversationSideChats,
  saveConversationState,
  updateConversationSideChat,
  type ConversationSideChatRow,
  type HostRow,
} from "./db.js";
import {
  WorkspaceScopeError,
  verifiedWorkspaceScope,
} from "./hostPathScope.js";
import { connectionFor } from "./hub.js";
import { registerManagedCodexInput } from "./codexInput.js";
import {
  cachedSummary,
  mapThread,
  type SessionSummary,
  type TranscriptTurn,
} from "./sessions.js";
import {
  acpSessionSnapshot,
  closeAcpSession,
  forkAcpSession,
  hostSupportsAcp,
  startAcpPrompt,
} from "./providers/acp.js";
import {
  activeLocalClaudeTurns,
  interruptLocalClaudeResume,
  LocalClaudeResumeError,
  normalizeClaudeSessionId,
  pendingLocalClaudeSessions,
  sendLocalClaudeResumeMessage,
} from "./providers/claude/localResume.js";

export const MAX_OPEN_SIDE_CHATS_PER_PARENT = 12;
const MAX_TITLE_CHARS = 140;
const MAX_MODEL_CHARS = 128;
const MAX_EFFORT_CHARS = 32;
const MAX_INITIAL_MESSAGE_CHARS = 32_000;

const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const SAFE_EFFORT = /^[A-Za-z0-9_-]{1,32}$/;

const SIDE_CHAT_POLICY = [
  "Sovrel Side Chat boundary.",
  "Earlier messages and tool activity belong to the parent conversation and are reference only.",
  "Respond only to new user messages after this boundary.",
  "Do not continue the parent task, create worktrees, start sub-agents, change permissions, or write files unless the user explicitly asks in this side chat.",
  "This side chat is read-only; approvals and permissions must not be widened.",
].join("\n");

export type SideChatErrorCode =
  | "validation_failed"
  | "not_found"
  | "conflict"
  | "host_offline"
  | "host_disabled"
  | "platform_unsupported"
  | "platform_unknown"
  | "invalid_path"
  | "path_unverified"
  | "path_mapping_missing"
  | "path_outside_scope"
  | "permission_denied"
  | "host_auth_required"
  | "upstream_failed"
  | "initial_message_required"
  | "session_busy_external"
  | "storage_unsupported";

export class SideChatError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: SideChatErrorCode,
  ) {
    super(message);
    this.name = "SideChatError";
  }
}

export interface CreateSideChatInput {
  parentConversationId: string;
  workspaceId: string;
  storage: SideChatStorage;
  model?: string | null;
  reasoningEffort?: string | null;
  initialMessage?: string | null;
}

export interface SideChatRuntime {
  connection?: ReturnType<typeof connectionFor>;
  now?: number;
}

export interface SideChatCreation {
  sideChat: ConversationSideChatRow;
  session: SessionSummary & Record<string, unknown>;
}

function fail(
  status: number,
  code: SideChatErrorCode,
  message: string,
): never {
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
  if (!SAFE_MODEL.test(text)) {
    fail(400, "validation_failed", "model is invalid");
  }
  return text.slice(0, MAX_MODEL_CHARS);
}

function optionalEffort(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim().toLowerCase();
  if (!SAFE_EFFORT.test(text)) {
    fail(400, "validation_failed", "reasoning effort is invalid");
  }
  return text.slice(0, MAX_EFFORT_CHARS);
}

function optionalMessage(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  if (!text || text.length > MAX_INITIAL_MESSAGE_CHARS) {
    fail(
      400,
      "validation_failed",
      `initial message must be between 1 and ${MAX_INITIAL_MESSAGE_CHARS} characters`,
    );
  }
  return text;
}

function parseStorage(value: unknown): SideChatStorage {
  if (value === "ephemeral" || value === "persistent") return value;
  fail(400, "validation_failed", "storage must be ephemeral or persistent");
}

function providerAvailable(host: HostRow, provider: ProviderId): boolean {
  if (provider === "codex") {
    return (
      host.config.kind !== "agent" ||
      !Array.isArray(host.config.providers) ||
      host.config.providers.includes("codex")
    );
  }
  if (provider === "claude-code") {
    return (
      host.config.kind === "local" &&
      (!host.config.providers || host.config.providers.includes("claude-code"))
    );
  }
  // Native AGY side chats are ACP forks only. The legacy agent-host AGY
  // transport has no verified session/fork contract.
  return hostSupportsAcp(host);
}

function sidePolicy(
  providerId: ProviderId,
  boundary: ConversationSideChatBoundary,
): string {
  return `${SIDE_CHAT_POLICY}\nBoundary digest: ${boundary.digest}. Source turn: ${
    boundary.sourceTurnId ?? "unknown"
  }.`;
}

function boundaryFor(
  parentConversationId: string,
  providerId: ProviderId,
  hostId: string,
  workspaceId: string,
  sourceTurnId: string | null,
  sourceItems: number,
  now: number,
): ConversationSideChatBoundary {
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        parentConversationId,
        providerId,
        hostId,
        workspaceId,
        sourceTurnId,
        sourceItems,
        at: now,
      }),
    )
    .digest("hex");
  return { at: now, sourceTurnId, sourceItems, digest };
}

function sideTitle(parentTitle: string | null): string {
  return `Side · ${(parentTitle?.trim() || "parent").slice(0, MAX_TITLE_CHARS - 7)}`;
}

function parentCached(
  host: HostRow,
  identity: { nativeId: string; providerId: ProviderId },
): SessionSummary | null {
  return cachedSummary(host.id, identity.nativeId) ?? null;
}

async function lastCompletedCodexTurn(
  connection: ReturnType<typeof connectionFor>,
  threadId: string,
): Promise<{ turnId: string | null; running: boolean; sourceItems: number }> {
  try {
    const result = await connection.request<{ data?: unknown[] }>(
      "thread/turns/list",
      { threadId, limit: 20, sortDirection: "desc", itemsView: "summary" },
      12_000,
    );
    const turns = (result.data ?? []).filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry) && typeof entry === "object",
    );
    const running = turns.some((turn) => {
      const status = String(turn.status ?? "").toLowerCase().replaceAll("_", "");
      return ["inprogress", "running", "active"].includes(status);
    });
    const completed = turns.find((turn) => {
      const status = String(turn.status ?? "").toLowerCase().replaceAll("_", "");
      return ["completed", "interrupted", "failed", "cancelled", "canceled"].includes(status);
    });
    return {
      turnId: completed?.id ? String(completed.id) : null,
      running,
      sourceItems: turns.length,
    };
  } catch {
    return { turnId: null, running: false, sourceItems: 0 };
  }
}

async function createCodexSideChat(
  userId: string,
  host: HostRow,
  identity: { nativeId: string; providerId: ProviderId },
  workspaceId: string,
  targetRoot: string,
  storage: SideChatStorage,
  model: string | null,
  effort: string | null,
  boundary: ConversationSideChatBoundary,
  runtime: SideChatRuntime,
): Promise<SessionSummary & Record<string, unknown>> {
  const connection = runtime.connection ?? connectionFor(userId, host);
  const turn = await lastCompletedCodexTurn(connection, identity.nativeId);
  if (turn.running && !turn.turnId) {
    fail(
      409,
      "conflict",
      "The parent Codex turn has no completed turn to fork from yet",
    );
  }
  const params: Record<string, unknown> = {
    threadId: identity.nativeId,
    cwd: targetRoot,
    excludeTurns: false,
    ephemeral: storage === "ephemeral",
    threadSource: "tui_side_chat",
    developerInstructions: sidePolicy("codex", boundary),
    approvalPolicy: "on-request",
    sandbox: "read-only",
  };
  if (turn.turnId) params.lastTurnId = turn.turnId;
  if (model) params.model = model;
  const result = await connection.request<{ thread?: unknown }>(
    "thread/fork",
    params,
    90_000,
  );
  const thread = result.thread as Record<string, unknown> | undefined;
  const childNativeId = String(thread?.id ?? "").trim();
  if (!childNativeId) {
    fail(502, "upstream_failed", "Codex did not return the forked side thread ID");
  }
  registerManagedCodexInput(host, childNativeId);
  const mapped = mapThread(thread);
  return {
    ...mapped,
    id: childNativeId,
    provider: "codex",
    nativeId: childNativeId,
    hostId: host.id,
    workspaceId,
    identityKey: conversationIdentityKey({
      providerId: "codex",
      hostId: host.id,
      nativeId: childNativeId,
    }),
    sideChatStorage: storage,
  };
}

async function createClaudeSideChat(
  userId: string,
  host: HostRow,
  identity: { nativeId: string; providerId: ProviderId },
  workspaceId: string,
  storage: SideChatStorage,
  model: string | null,
  effort: string | null,
  message: string | null,
  boundary: ConversationSideChatBoundary,
): Promise<SessionSummary & Record<string, unknown>> {
  if (host.config.kind !== "local") {
    fail(
      409,
      "platform_unsupported",
      "Claude Code native side chat is currently available only on local Hosts",
    );
  }
  const parentNativeId = normalizeClaudeSessionId(identity.nativeId);
  if (!parentNativeId) {
    fail(400, "validation_failed", "Claude parent session ID is invalid");
  }
  if (!message) {
    fail(
      409,
      "initial_message_required",
      "Claude Code needs a first side-chat message to establish the native fork",
    );
  }
  const prompted = `${sidePolicy("claude-code", boundary)}\n\n---\n\n${message}`;
  const result = await sendLocalClaudeResumeMessage({
    userId,
    host,
    sessionId: parentNativeId,
    forkSession: true,
    persistSession: storage === "persistent",
    cwd: null,
    text: prompted,
    model,
    effort,
    permissionMode: "plan",
  });
  const childNativeId = normalizeClaudeSessionId(result.nativeId);
  if (!childNativeId) {
    fail(502, "upstream_failed", "Claude Code did not report the forked session ID");
  }
  const now = Date.now();
  return {
    id: `claude:${childNativeId}`,
    title: "Side · Claude Code",
    cwd: null,
    nativeProjectId: null,
    projectId: null,
    source: "claude-code",
    updatedAt: now,
    createdAt: now,
    status: "running",
    model,
    reasoningEffort: effort,
    preview: null,
    liveOwner: "hub",
    ownership: "hub-owned",
    rolloutPath: null,
    lastTurnStatus: "running",
    provider: "claude-code",
    nativeId: childNativeId,
    hostId: host.id,
    workspaceId,
    identityKey: conversationIdentityKey({
      providerId: "claude-code",
      hostId: host.id,
      nativeId: childNativeId,
    }),
    sideChatStorage: storage,
  };
}

async function createAgySideChat(
  userId: string,
  host: HostRow,
  identity: { nativeId: string; providerId: ProviderId },
  workspaceId: string,
  targetRoot: string,
  storage: SideChatStorage,
  message: string | null,
  boundary: ConversationSideChatBoundary,
): Promise<{
  session: SessionSummary & Record<string, unknown>;
  storage: SideChatStorage;
  storageDowngraded: boolean;
}> {
  const parentNativeId = identity.nativeId.startsWith("agy:")
    ? identity.nativeId.slice("agy:".length)
    : identity.nativeId;
  const state = await forkAcpSession(userId, host, parentNativeId, targetRoot);
  if (message) {
    await startAcpPrompt(
      userId,
      host.id,
      state.canonicalId,
      `${sidePolicy("agy", boundary)}\n\n---\n\n${message}`,
    );
  }
  const snapshot = acpSessionSnapshot(state);
  return {
    session: {
      ...snapshot.session,
      provider: "agy",
      nativeId: state.acpSessionId,
      hostId: host.id,
      workspaceId,
      identityKey: conversationIdentityKey({
        providerId: "agy",
        hostId: host.id,
        nativeId: state.acpSessionId,
      }),
      sideChatStorage: "persistent",
    },
    storage: "persistent",
    storageDowngraded: storage === "ephemeral",
  };
}

export async function createConversationSideChat(
  userId: string,
  input: CreateSideChatInput,
  runtime: SideChatRuntime = {},
): Promise<SideChatCreation> {
  const parentConversationId = boundedPart(
    input.parentConversationId,
    "parent conversation ID",
    1_000,
  );
  const identity = parseConversationIdentityKey(parentConversationId);
  if (!identity) {
    fail(400, "validation_failed", "parent conversation identity is invalid");
  }
  const host = getHost(userId, identity.hostId);
  if (!host) fail(404, "not_found", "parent Host was not found");
  if (host.config.enabled === false) {
    fail(409, "host_disabled", "parent Host is disabled");
  }
  if (!providerAvailable(host, identity.providerId)) {
    fail(
      409,
      "platform_unsupported",
      `${identity.providerId} does not support native side chats on this Host`,
    );
  }
  const workspaceId = boundedPart(input.workspaceId, "workspace ID", 500);
  const workspace = getWorkspace(userId, workspaceId);
  if (!workspace || workspace.hostId !== host.id) {
    fail(404, "not_found", "parent Workspace was not found on this Host");
  }
  let targetRoot: string;
  try {
    targetRoot = verifiedWorkspaceScope(userId, host, workspaceId).root;
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      fail(error.status, error.code, error.message);
    }
    throw error;
  }
  const storage = parseStorage(input.storage);
  const model = optionalModel(input.model);
  const effort = optionalEffort(input.reasoningEffort);
  const initialMessage = optionalMessage(input.initialMessage);
  if (listConversationSideChats(userId, parentConversationId, 50).filter(
    (entry) => entry.status === "creating" || entry.status === "ready",
  ).length >= MAX_OPEN_SIDE_CHATS_PER_PARENT) {
    fail(
      409,
      "conflict",
      `A parent conversation can keep at most ${MAX_OPEN_SIDE_CHATS_PER_PARENT} open side chats`,
    );
  }

  const now = runtime.now ?? Date.now();
  const parent = parentCached(host, identity);
  const boundary = boundaryFor(
    parentConversationId,
    identity.providerId,
    host.id,
    workspaceId,
    null,
    0,
    now,
  );
  const relation = insertConversationSideChat({
    id: cryptoRandomId(),
    userId,
    parentConversationId,
    childConversationId: null,
    providerId: identity.providerId,
    hostId: host.id,
    workspaceId,
    forkKind: "native",
    storage,
    requestedStorage: storage,
    storageDowngraded: false,
    boundary,
    status: "creating",
    model,
    reasoningEffort: effort,
    permission: "readonly",
    error: null,
  });

  try {
    let session: SessionSummary & Record<string, unknown>;
    let effectiveStorage = storage;
    let storageDowngraded = false;
    if (identity.providerId === "codex") {
      session = await createCodexSideChat(
        userId,
        host,
        identity,
        workspaceId,
        targetRoot,
        storage,
        model,
        effort,
        boundary,
        runtime,
      );
    } else if (identity.providerId === "claude-code") {
      session = await createClaudeSideChat(
        userId,
        host,
        identity,
        workspaceId,
        storage,
        model,
        effort,
        initialMessage,
        boundary,
      );
    } else {
      const agy = await createAgySideChat(
        userId,
        host,
        identity,
        workspaceId,
        targetRoot,
        storage,
        initialMessage,
        boundary,
      );
      session = agy.session;
      effectiveStorage = agy.storage;
      storageDowngraded = agy.storageDowngraded;
    }
    const childNativeId = String(
      session.nativeId ?? session.id.replace(/^claude:|^agy:/g, ""),
    );
    const childConversationId = conversationIdentityKey({
      providerId: identity.providerId,
      hostId: host.id,
      nativeId: childNativeId,
    });
    saveConversationState({
      userId,
      conversationId: childConversationId,
      provider: identity.providerId,
      hostId: host.id,
      nativeId: childNativeId,
      customTitle: sideTitle(parent?.title ?? session.title),
      ephemeral: effectiveStorage === "ephemeral",
    });
    const ready = updateConversationSideChat(userId, relation.id, {
      childConversationId,
      storage: effectiveStorage,
      storageDowngraded,
      status: "ready",
      error: null,
      closedAt: null,
    });
    if (!ready) fail(502, "upstream_failed", "side-chat relation could not be completed");
    return {
      sideChat: ready,
      session: {
        ...session,
        id:
          identity.providerId === "agy"
            ? `agy:${childNativeId}`
            : identity.providerId === "claude-code"
              ? `claude:${childNativeId}`
              : childNativeId,
        provider: identity.providerId,
        nativeId: childNativeId,
        hostId: host.id,
        workspaceId,
        identityKey: childConversationId,
        customTitle: sideTitle(parent?.title ?? session.title),
        sideChat: publicSideChat(ready),
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    updateConversationSideChat(userId, relation.id, {
      status: "failed",
      error: message.slice(0, 1_000),
    });
    if (error instanceof SideChatError) throw error;
    if (error instanceof LocalClaudeResumeError) {
      throw new SideChatError(error.message, error.status, error.code as SideChatErrorCode);
    }
    const acpCode = (error as { code?: string }).code;
    if (typeof acpCode === "string") {
      throw new SideChatError(message, Number((error as { status?: number }).status ?? 502), acpCode as SideChatErrorCode);
    }
    throw new SideChatError(message, 502, "upstream_failed");
  }
}

function cryptoRandomId(): string {
  return randomUUID();
}

export function publicSideChat(row: ConversationSideChatRow): Record<string, unknown> {
  const parentIdentity = parseConversationIdentityKey(row.parentConversationId);
  const childIdentity = row.childConversationId
    ? parseConversationIdentityKey(row.childConversationId)
    : null;
  const parent = parentIdentity ? cachedSummary(row.hostId, parentIdentity.nativeId) : null;
  const child = childIdentity ? cachedSummary(row.hostId, childIdentity.nativeId) : null;
  const {
    userId: _userId,
    ...sideChat
  } = row;
  return {
    ...sideChat,
    parentStatus: parent?.status ?? null,
    childStatus: child?.status ?? null,
  };
}

export function listPublicSideChats(
  userId: string,
  parentConversationId: string,
): Record<string, unknown>[] {
  return listConversationSideChats(userId, parentConversationId).map(publicSideChat);
}

export async function closeConversationSideChat(
  userId: string,
  relationId: string,
  runtime: SideChatRuntime = {},
): Promise<Record<string, unknown>> {
  const found = getConversationSideChat(userId, relationId);
  if (!found) fail(404, "not_found", "side-chat relation was not found");
  if (found.status === "closed") return publicSideChat(found);
  const identity = parseConversationIdentityKey(found.parentConversationId);
  if (!identity) fail(409, "conflict", "side-chat parent identity is invalid");
  const host = getHost(userId, found.hostId);
  if (!host) fail(404, "not_found", "side-chat Host was not found");
  const childIdentity = found.childConversationId
    ? parseConversationIdentityKey(found.childConversationId)
    : null;
  if (childIdentity) {
    if (found.providerId === "codex" && found.storage === "ephemeral") {
      try {
        const connection = runtime.connection ?? connectionFor(userId, host);
        await connection.request("thread/delete", { threadId: childIdentity.nativeId }, 20_000);
      } catch {
        /* The relation still closes; a missing legacy thread is not resurrected. */
      }
      deleteEphemeralConversation(userId, found.childConversationId!);
    } else if (found.providerId === "claude-code") {
      interruptLocalClaudeResume(childIdentity.nativeId);
      if (found.storage === "ephemeral") {
        pendingLocalClaudeSessions.delete(childIdentity.nativeId);
        activeLocalClaudeTurns.delete(childIdentity.nativeId);
        deleteEphemeralConversation(userId, found.childConversationId!);
      }
    } else if (found.providerId === "agy" && found.storage === "ephemeral") {
      closeAcpSession(userId, found.hostId, `agy:${childIdentity.nativeId}`);
      deleteEphemeralConversation(userId, found.childConversationId!);
    }
  }
  const closed = updateConversationSideChat(userId, found.id, {
    status: "closed",
    closedAt: Date.now(),
    error: null,
  });
  if (!closed) fail(502, "upstream_failed", "side-chat relation could not be closed");
  return publicSideChat(closed);
}

export function reopenConversationSideChat(
  userId: string,
  relationId: string,
): Record<string, unknown> {
  const found = getConversationSideChat(userId, relationId);
  if (!found) fail(404, "not_found", "side-chat relation was not found");
  if (found.status !== "closed") {
    fail(409, "conflict", "side chat is not closed");
  }
  if (found.storage === "ephemeral") {
    fail(
      409,
      "storage_unsupported",
      "Ephemeral side chats cannot be reopened after they are closed",
    );
  }
  const reopened = updateConversationSideChat(userId, relationId, {
    status: "ready",
    closedAt: null,
    error: null,
  });
  if (!reopened) fail(502, "upstream_failed", "side-chat relation could not be reopened");
  return publicSideChat(reopened);
}

export function saveConversationSideChat(
  userId: string,
  relationId: string,
): Record<string, unknown> {
  const found = getConversationSideChat(userId, relationId);
  if (!found) fail(404, "not_found", "side-chat relation was not found");
  if (found.storage === "persistent") return publicSideChat(found);
  fail(
    409,
    "storage_unsupported",
    "This Provider cannot promote an ephemeral side thread into a persistent one",
  );
}

export function sideChatTranscriptTurns(
  turns: readonly TranscriptTurn[],
): TranscriptTurn[] {
  return turns.slice(-80);
}
