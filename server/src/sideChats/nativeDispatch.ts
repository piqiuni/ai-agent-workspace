import { randomUUID } from "node:crypto";
import { conversationIdentityKey, parseConversationIdentityKey, type ProviderId } from "../contracts.js";
import type { HostRow } from "../db.js";
import type { HostEvent } from "../rpc/host-connection.js";
import {
  SideChatError,
  type ConversationSideChatBoundary,
  type SideChatPermission,
  type SideChatStorage,
  type SideChatStreamMessage,
} from "../sideChatContract.js";
import { connectionFor } from "../hub.js";
import { registerManagedCodexInput } from "../codexInput.js";
import {
  preflightCodexCommandRunner,
  type CodexRuntimePermission,
} from "../providers/codex/commandRunnerCapability.js";
import { mapThread, type SessionSummary } from "../sessions.js";
import {
  acpSessionFor,
  acpSessionSnapshot,
  cancelAcpPrompt,
  forkAcpSession,
  hostSupportsAcp,
  startAcpPrompt,
  subscribeAcpState,
} from "../providers/acp.js";
import {
  activeLocalClaudeTurns,
  inspectLocalClaudeSessionOccupancy,
  interruptLocalClaudeResume,
  normalizeClaudeSessionId,
  sendLocalClaudeResumeMessage,
  subscribeLocalClaudeStream,
  type LocalClaudeSpawnFn,
} from "../providers/claude/localResume.js";

export const SIDE_CHAT_POLICY = [
  "Sovrel Side Chat boundary.",
  "Earlier messages and tool activity belong to the parent conversation and are reference only.",
  "Respond only to new user messages after this boundary.",
  "Do not continue the parent task, create worktrees, start sub-agents, change permissions, or write files unless the user explicitly asks in this side chat.",
  "This side chat is read-only; approvals and permissions must not be widened.",
].join("\n");

export const SIDE_CHAT_RW_FIX_POLICY = [
  "Sovrel Side Chat boundary (read-write fix mode).",
  "Earlier messages and tool activity belong to the parent conversation and are reference only.",
  "Focus strictly on diagnosing and fixing the error reported after this boundary inside the current workspace.",
  "You are allowed to edit workspace files and run verification commands as needed to resolve the error.",
  "Do not create unrelated worktrees, start sub-agents, or continue unrelated parent tasks.",
].join("\n");

const MAX_NATIVE_STATES = 128;

function codexSideChatPermission(permission: SideChatPermission): CodexRuntimePermission {
  return permission === "workspace-write" ? "workspace" : "readonly";
}
const MAX_NATIVE_MESSAGES = 40;
const NATIVE_STATE_TTL_MS = 30 * 60_000;

export type SideChatStreamListener = (event: string, data: unknown) => void;

export interface NativeDispatchRuntime {
  connection?: ReturnType<typeof connectionFor>;
  now?: number;
  claudeSpawnFn?: LocalClaudeSpawnFn;
  claudeBinaryOverride?: string | null;
  paseoDir?: string;
}

interface NativeSideChatState {
  relationId: string;
  userId: string;
  hostId: string;
  providerId: ProviderId;
  parentNativeId: string;
  childNativeId: string;
  targetRoot: string | null;
  storage: SideChatStorage;
  model: string | null;
  effort: string | null;
  permission: SideChatPermission;
  boundary: ConversationSideChatBoundary;
  activeTurnId: string | null;
  status: "idle" | "running" | "error" | "closed";
  messages: SideChatStreamMessage[];
  listeners: Set<SideChatStreamListener>;
  upstreamUnsub: (() => void) | null;
  updatedAt: number;
}

const nativeStates = new Map<string, NativeSideChatState>();
const keyOf = (userId: string, relationId: string): string => `${userId}:${relationId}`;

function pruneNativeStates(now = Date.now()): void {
  for (const [key, state] of nativeStates) {
    if (now - state.updatedAt > NATIVE_STATE_TTL_MS && state.status !== "running") {
      state.upstreamUnsub?.();
      nativeStates.delete(key);
    }
  }
  while (nativeStates.size > MAX_NATIVE_STATES) {
    const oldest = nativeStates.keys().next().value;
    if (!oldest) break;
    nativeStates.get(oldest)?.upstreamUnsub?.();
    nativeStates.delete(oldest);
  }
}

function emit(state: NativeSideChatState, event: string, data: unknown): void {
  state.updatedAt = Date.now();
  for (const listener of state.listeners) {
    try { listener(event, data); } catch { /* ignore closed listener */ }
  }
}

function pushMessage(state: NativeSideChatState, msg: SideChatStreamMessage): void {
  state.messages.push(msg);
  if (state.messages.length > MAX_NATIVE_MESSAGES) {
    state.messages.splice(0, state.messages.length - MAX_NATIVE_MESSAGES);
  }
}

function appendDelta(
  state: NativeSideChatState,
  current: SideChatStreamMessage | null,
  delta: string,
): SideChatStreamMessage {
  const msg = current ?? {
    id: randomUUID(), role: "assistant" as const, text: "", createdAt: Date.now(), status: "streaming" as const,
  };
  if (!current) pushMessage(state, msg);
  msg.text += delta;
  emit(state, "assistant_delta", { messageId: msg.id, delta });
  return msg;
}

function finishMessage(
  state: NativeSideChatState,
  msg: SideChatStreamMessage | null,
  status: SideChatStreamMessage["status"],
  overrideText?: string,
): void {
  if (!msg) return;
  if (overrideText !== undefined) msg.text = overrideText;
  msg.status = status;
  emit(state, "assistant_done", { messageId: msg.id, text: msg.text, status });
}

function formatPriorQa(messages: readonly SideChatStreamMessage[]): string {
  const lines = messages
    .slice(-16)
    .filter((m) => m.text.trim())
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text.slice(0, 4_000)}`);
  return lines.length > 0 ? ["Prior side-chat exchanges (reference only):", ...lines].join("\n") : "";
}

export function sidePolicy(
  _providerId: ProviderId,
  boundary: ConversationSideChatBoundary,
  permission: SideChatPermission = "readonly",
): string {
  const base = permission === "workspace-write" ? SIDE_CHAT_RW_FIX_POLICY : SIDE_CHAT_POLICY;
  return `${base}\nBoundary digest: ${boundary.digest}. Source turn: ${boundary.sourceTurnId ?? "unknown"}.`;
}

export function providerSupportsNativeSideChat(host: HostRow, provider: ProviderId): boolean {
  if (provider === "codex") {
    return host.config.kind !== "agent" || !Array.isArray(host.config.providers) || host.config.providers.includes("codex");
  }
  if (provider === "claude-code") {
    return host.config.kind === "local" && (!host.config.providers || host.config.providers.includes("claude-code"));
  }
  return hostSupportsAcp(host);
}

export function isClaudeParentBusy(
  host: HostRow,
  parentNativeId: string,
  options: { paseoDir?: string; now?: number } = {},
): { busy: boolean; reason: "parent_running" | "session_busy_external" | null } {
  const clean = normalizeClaudeSessionId(parentNativeId);
  if (!clean) return { busy: false, reason: null };
  if (activeLocalClaudeTurns.has(clean)) return { busy: true, reason: "parent_running" };
  const occupancy = inspectLocalClaudeSessionOccupancy({
    claudeHome: host.config.claudeHome || "~/.claude",
    rawId: clean,
    inHubGrace: false,
    paseoDir: options.paseoDir,
    now: options.now,
  });
  return occupancy.externalBusy ? { busy: true, reason: "session_busy_external" } : { busy: false, reason: null };
}

export async function lastCompletedCodexTurn(
  connection: ReturnType<typeof connectionFor>,
  threadId: string,
): Promise<{ turnId: string | null; running: boolean; sourceItems: number }> {
  try {
    const result = await connection.request<{ data?: unknown[] }>(
      "thread/turns/list",
      { threadId, limit: 20, sortDirection: "desc", itemsView: "summary" },
      12_000,
    );
    const turns = (result.data ?? []).filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object");
    const norm = (t: Record<string, unknown>) => String(t.status ?? "").toLowerCase().replaceAll("_", "");
    const running = turns.some((t) => ["inprogress", "running", "active"].includes(norm(t)));
    const completed = turns.find((t) => ["completed", "interrupted", "failed", "cancelled", "canceled"].includes(norm(t)));
    return { turnId: completed?.id ? String(completed.id) : null, running, sourceItems: turns.length };
  } catch {
    return { turnId: null, running: false, sourceItems: 0 };
  }
}

export function getNativeSideChatState(userId: string, relationId: string): NativeSideChatState | null {
  const key = keyOf(userId, relationId);
  const state = nativeStates.get(key) ?? null;
  if (state) {
    nativeStates.delete(key);
    nativeStates.set(key, state);
  }
  return state;
}

function registerNativeState(state: NativeSideChatState): NativeSideChatState {
  pruneNativeStates();
  const key = keyOf(state.userId, state.relationId);
  nativeStates.get(key)?.upstreamUnsub?.();
  nativeStates.set(key, state);
  return state;
}

function attachCodexListener(
  state: NativeSideChatState,
  connection: ReturnType<typeof connectionFor>,
): void {
  if (typeof connection.subscribe !== "function") return;
  state.upstreamUnsub?.();
  let activeMsg: SideChatStreamMessage | null = null;
  state.upstreamUnsub = connection.subscribe((event: HostEvent) => {
    if (!("method" in event)) return;
    const { method, params = {} } = event as unknown as { method: string; params?: Record<string, unknown> };
    const touched =
      String(params.threadId ?? "") === state.childNativeId ||
      String((params.thread as Record<string, unknown> | undefined)?.id ?? "") === state.childNativeId;
    if (!touched) return;
    if (method === "turn/started") {
      const turnId = String((params.turn as Record<string, unknown> | undefined)?.id ?? params.turnId ?? "");
      if (turnId) state.activeTurnId = turnId;
      state.status = "running";
      emit(state, "status", { status: "running", turnId: state.activeTurnId });
      return;
    }
    if (method === "item/agentMessage/delta" || method === "item/delta") {
      const delta = typeof params.delta === "string"
        ? params.delta
        : typeof (params.delta as Record<string, unknown> | undefined)?.text === "string"
          ? String((params.delta as Record<string, unknown>).text)
          : "";
      if (delta) activeMsg = appendDelta(state, activeMsg, delta);
      return;
    }
    if (method === "item/completed") {
      const item = params.item as Record<string, unknown> | undefined;
      if (item && String(item.type ?? "") === "agentMessage") {
        const text = typeof item.text === "string" ? item.text : activeMsg?.text ?? "";
        if (!activeMsg) {
          activeMsg = { id: randomUUID(), role: "assistant", text, createdAt: Date.now(), status: "done" };
          pushMessage(state, activeMsg);
        }
        finishMessage(state, activeMsg, "done", text);
        activeMsg = null;
      }
      return;
    }
    if (method === "turn/completed" || method === "turn/interrupted" || method === "turn/failed") {
      const msgStatus = method === "turn/interrupted" ? "interrupted" : method === "turn/failed" ? "error" : "done";
      finishMessage(state, activeMsg, msgStatus);
      activeMsg = null;
      state.activeTurnId = null;
      state.status = method === "turn/failed" ? "error" : "idle";
      emit(state, "done", { status: state.status });
    }
  });
}

function attachClaudeListener(state: NativeSideChatState, nativeId: string): void {
  state.upstreamUnsub?.();
  let activeMsg: SideChatStreamMessage | null = null;
  state.upstreamUnsub = subscribeLocalClaudeStream(nativeId, (event, data) => {
    const payload = (data ?? {}) as Record<string, unknown>;
    if (event === "delta" && typeof payload.text === "string" && payload.text) {
      activeMsg = appendDelta(state, activeMsg, payload.text);
      return;
    }
    if (event === "patch" && Array.isArray(payload.turns)) {
      const lastTurn = payload.turns.at(-1) as Record<string, unknown> | undefined;
      const items = Array.isArray(lastTurn?.items) ? lastTurn.items : [];
      const agent = [...items].reverse().find((e) => (e as Record<string, unknown>)?.type === "agentMessage") as Record<string, unknown> | undefined;
      if (agent && typeof agent.text === "string" && agent.text) {
        if (!activeMsg) {
          activeMsg = { id: randomUUID(), role: "assistant", text: agent.text, createdAt: Date.now(), status: lastTurn?.status === "running" ? "streaming" : "done" };
          pushMessage(state, activeMsg);
        } else {
          activeMsg.text = agent.text;
        }
      }
      return;
    }
    if (event === "error") {
      finishMessage(state, activeMsg, "error");
      activeMsg = null;
      state.status = "error";
      emit(state, "error", { message: typeof payload.message === "string" ? payload.message : "Claude side chat error", code: "upstream_failed" });
      return;
    }
    if (event === "status" && payload.status === "idle") {
      finishMessage(state, activeMsg, "done");
      activeMsg = null;
      state.status = "idle";
      emit(state, "done", { status: "idle" });
    }
  });
}

function attachAgyListener(state: NativeSideChatState): void {
  const acpState = acpSessionFor(state.userId, state.hostId, `agy:${state.childNativeId}`);
  if (!acpState) return;
  state.upstreamUnsub?.();
  const lastTextByTurn = new Map<string, string>();
  const msgByTurn = new Map<string, SideChatStreamMessage>();
  state.upstreamUnsub = subscribeAcpState(acpState, (event, data) => {
    if (event !== "patch" && event !== "snapshot") return;
    const rawTurns = Array.isArray((data as Record<string, unknown> | undefined)?.turns)
      ? ((data as Record<string, unknown>).turns as unknown[])
      : [];
    const lastTurn = rawTurns.at(-1) as Record<string, unknown> | undefined;
    if (!lastTurn) return;
    const turnId = String(lastTurn.id ?? "");
    const items = Array.isArray(lastTurn.items) ? lastTurn.items : [];
    const text = items
      .filter((e) => (e as Record<string, unknown>)?.type === "agentMessage")
      .map((e) => String((e as Record<string, unknown>)?.text ?? ""))
      .join("");
    const prev = lastTextByTurn.get(turnId) ?? "";
    if (text.length > prev.length) {
      lastTextByTurn.set(turnId, text);
      msgByTurn.set(turnId, appendDelta(state, msgByTurn.get(turnId) ?? null, text.slice(prev.length)));
    }
    const status = String(lastTurn.status ?? "");
    if (["completed", "failed", "cancelled"].includes(status)) {
      finishMessage(state, msgByTurn.get(turnId) ?? null, status === "failed" ? "error" : status === "cancelled" ? "interrupted" : "done");
      state.status = status === "failed" ? "error" : "idle";
      emit(state, "done", { status: state.status });
    }
  });
}

export async function createCodexSideChat(
  relationId: string, userId: string, host: HostRow,
  identity: { nativeId: string; providerId: ProviderId },
  workspaceId: string, targetRoot: string, storage: SideChatStorage,
  model: string | null, effort: string | null, initialMessage: string | null,
  boundary: ConversationSideChatBoundary, runtime: NativeDispatchRuntime,
  permission: SideChatPermission = "readonly",
): Promise<SessionSummary & Record<string, unknown>> {
  const connection = runtime.connection ?? connectionFor(userId, host);
  const turn = await lastCompletedCodexTurn(connection, identity.nativeId);
  if (turn.running && !turn.turnId) {
    throw new SideChatError("The parent Codex turn has no completed turn to fork from yet", 409, "conflict");
  }
  await preflightCodexCommandRunner({
    request: connection,
    host,
    permission: codexSideChatPermission(permission),
    cwd: targetRoot,
  });
  const params: Record<string, unknown> = {
    threadId: identity.nativeId, cwd: targetRoot, excludeTurns: false,
    ephemeral: storage === "ephemeral", threadSource: "tui_side_chat",
    developerInstructions: sidePolicy("codex", boundary, permission),
    approvalPolicy: "on-request", sandbox: permission === "workspace-write" ? "workspace-write" : "read-only",
    ...(turn.turnId ? { lastTurnId: turn.turnId } : {}),
    ...(model ? { model } : {}),
  };
  const result = await connection.request<{ thread?: unknown }>("thread/fork", params, 90_000);
  const thread = result.thread as Record<string, unknown> | undefined;
  const childNativeId = String(thread?.id ?? "").trim();
  if (!childNativeId) throw new SideChatError("Codex did not return the forked side thread ID", 502, "upstream_failed");
  registerManagedCodexInput(host, childNativeId, codexSideChatPermission(permission));
  const state = registerNativeState({
    relationId, userId, hostId: host.id, providerId: "codex", parentNativeId: identity.nativeId,
    childNativeId, targetRoot, storage, model, effort, permission, boundary, activeTurnId: null,
    status: initialMessage ? "running" : "idle", messages: [], listeners: new Set(), upstreamUnsub: null, updatedAt: Date.now(),
  });
  attachCodexListener(state, connection);
  if (initialMessage) {
    pushMessage(state, { id: randomUUID(), role: "user", text: initialMessage, createdAt: Date.now(), status: "done" });
    const turnRes = await connection.request<{ turn?: { id?: string } }>("turn/start", {
      threadId: childNativeId, clientUserMessageId: randomUUID(), input: [{ type: "text", text: initialMessage }],
      ...(model ? { model } : {}), ...(effort ? { effort } : {}),
    }, 60_000);
    state.activeTurnId = turnRes?.turn?.id ? String(turnRes.turn.id) : null;
  }
  return {
    ...mapThread(thread), id: childNativeId, provider: "codex", nativeId: childNativeId, hostId: host.id, workspaceId,
    identityKey: conversationIdentityKey({ providerId: "codex", hostId: host.id, nativeId: childNativeId }),
    sideChatStorage: storage,
  };
}

export async function createClaudeSideChat(
  relationId: string, userId: string, host: HostRow,
  identity: { nativeId: string; providerId: ProviderId },
  workspaceId: string, targetRoot: string | null, storage: SideChatStorage,
  model: string | null, effort: string | null, message: string | null,
  boundary: ConversationSideChatBoundary, runtime: NativeDispatchRuntime = {},
  permission: SideChatPermission = "readonly",
): Promise<SessionSummary & Record<string, unknown>> {
  if (host.config.kind !== "local") {
    throw new SideChatError("Claude Code native side chat is currently available only on local Hosts", 409, "platform_unsupported");
  }
  const parentNativeId = normalizeClaudeSessionId(identity.nativeId);
  if (!parentNativeId) throw new SideChatError("Claude parent session ID is invalid", 400, "validation_failed");
  const busy = isClaudeParentBusy(host, parentNativeId, { paseoDir: runtime.paseoDir, now: runtime.now });
  if (busy.busy) {
    throw new SideChatError(
      busy.reason === "session_busy_external" ? "This Claude Code session is busy in an external process." : "Wait for the parent Claude Code turn to finish before starting a native side chat.",
      409, busy.reason === "session_busy_external" ? "session_busy_external" : "conflict",
    );
  }
  if (!message) throw new SideChatError("Claude Code needs a first side-chat message to establish the native fork", 409, "initial_message_required");
  const result = await sendLocalClaudeResumeMessage({
    userId, host, sessionId: parentNativeId, forkSession: true, persistSession: storage === "persistent",
    cwd: targetRoot, text: `${sidePolicy("claude-code", boundary, permission)}\n\n---\n\n${message}`, model, effort,
    permissionMode: permission === "workspace-write" ? "acceptEdits" : "plan", spawnFn: runtime.claudeSpawnFn, binaryOverride: runtime.claudeBinaryOverride,
    paseoDir: runtime.paseoDir, now: runtime.now,
  });
  const childNativeId = normalizeClaudeSessionId(result.nativeId);
  if (!childNativeId) throw new SideChatError("Claude Code did not report the forked session ID", 502, "upstream_failed");
  const now = Date.now();
  const state = registerNativeState({
    relationId, userId, hostId: host.id, providerId: "claude-code", parentNativeId, childNativeId,
    targetRoot, storage, model, effort, permission, boundary, activeTurnId: result.turnId, status: "running",
    messages: [{ id: randomUUID(), role: "user", text: message, createdAt: now, status: "done" }],
    listeners: new Set(), upstreamUnsub: null, updatedAt: now,
  });
  attachClaudeListener(state, childNativeId);
  return {
    id: `claude:${childNativeId}`, title: "Side · Claude Code", cwd: targetRoot, nativeProjectId: null, projectId: null,
    source: "claude-code", updatedAt: now, createdAt: now, status: "running", model, reasoningEffort: effort, preview: null,
    liveOwner: "hub", ownership: "hub-owned", rolloutPath: null, lastTurnStatus: "running",
    provider: "claude-code", nativeId: childNativeId, hostId: host.id, workspaceId,
    identityKey: conversationIdentityKey({ providerId: "claude-code", hostId: host.id, nativeId: childNativeId }),
    sideChatStorage: storage,
  };
}

export async function createAgySideChat(
  relationId: string, userId: string, host: HostRow,
  identity: { nativeId: string; providerId: ProviderId },
  workspaceId: string, targetRoot: string, storage: SideChatStorage,
  message: string | null, boundary: ConversationSideChatBoundary,
  permission: SideChatPermission = "readonly",
): Promise<{ session: SessionSummary & Record<string, unknown>; storage: SideChatStorage; storageDowngraded: boolean }> {
  const parentNativeId = identity.nativeId.replace(/^agy:/, "");
  const acpState = await forkAcpSession(userId, host, parentNativeId, targetRoot);
  const state = registerNativeState({
    relationId, userId, hostId: host.id, providerId: "agy", parentNativeId, childNativeId: acpState.acpSessionId,
    targetRoot, storage: "persistent", model: null, effort: null, permission, boundary, activeTurnId: null,
    status: message ? "running" : "idle",
    messages: message ? [{ id: randomUUID(), role: "user", text: message, createdAt: Date.now(), status: "done" }] : [],
    listeners: new Set(), upstreamUnsub: null, updatedAt: Date.now(),
  });
  attachAgyListener(state);
  if (message) {
    state.activeTurnId = (await startAcpPrompt(userId, host.id, acpState.canonicalId, `${sidePolicy("agy", boundary, permission)}\n\n---\n\n${message}`)).turnId;
  }
  return {
    session: {
      ...acpSessionSnapshot(acpState).session, provider: "agy", nativeId: acpState.acpSessionId, hostId: host.id, workspaceId,
      identityKey: conversationIdentityKey({ providerId: "agy", hostId: host.id, nativeId: acpState.acpSessionId }),
      sideChatStorage: "persistent",
    },
    storage: "persistent",
    storageDowngraded: storage === "ephemeral",
  };
}

export async function sendNativeFollowUp(
  userId: string, host: HostRow, relationId: string, providerId: ProviderId,
  parentConversationId: string, childConversationId: string, storage: SideChatStorage,
  boundary: ConversationSideChatBoundary, text: string, runtime: NativeDispatchRuntime = {},
  permission: SideChatPermission = "readonly",
): Promise<{ messageId: string; busyFallbackReason?: string; priorMessages?: SideChatStreamMessage[] }> {
  const parentIdentity = parseConversationIdentityKey(parentConversationId);
  const childIdentity = parseConversationIdentityKey(childConversationId);
  if (!parentIdentity || !childIdentity) throw new SideChatError("side-chat identity is invalid", 409, "conflict");
  const state = getNativeSideChatState(userId, relationId) ?? registerNativeState({
    relationId, userId, hostId: host.id, providerId, parentNativeId: parentIdentity.nativeId,
    childNativeId: childIdentity.nativeId, targetRoot: null, storage, model: null, effort: null,
    permission, boundary, activeTurnId: null, status: "idle", messages: [], listeners: new Set(), upstreamUnsub: null, updatedAt: Date.now(),
  });
  const effectivePermission = state.permission ?? permission;
  const messageId = randomUUID();
  const userMsg: SideChatStreamMessage = { id: messageId, role: "user", text, createdAt: Date.now(), status: "done" };
  const codexConnection =
    providerId === "codex" ? runtime.connection ?? connectionFor(userId, host) : null;
  if (codexConnection) {
    await preflightCodexCommandRunner({
      request: codexConnection,
      host,
      permission: codexSideChatPermission(effectivePermission),
      cwd: state.targetRoot,
    });
  }
  if (providerId === "claude-code") {
    const busy = isClaudeParentBusy(host, parentIdentity.nativeId, { paseoDir: runtime.paseoDir, now: runtime.now });
    if (busy.busy) return { messageId, busyFallbackReason: busy.reason ?? "parent_busy", priorMessages: [...state.messages] };
    const prior = formatPriorQa(state.messages);
    pushMessage(state, userMsg);
    state.status = "running";
    emit(state, "user_message", { message: userMsg });
    emit(state, "status", { status: "running" });
    const result = await sendLocalClaudeResumeMessage({
      userId, host, sessionId: storage === "ephemeral" ? parentIdentity.nativeId : childIdentity.nativeId,
      forkSession: storage === "ephemeral", persistSession: storage === "persistent", cwd: state.targetRoot,
      text: [sidePolicy("claude-code", boundary, effectivePermission), prior, `---\n\n${text}`].filter(Boolean).join("\n\n"),
      model: state.model, effort: state.effort, permissionMode: effectivePermission === "workspace-write" ? "acceptEdits" : "plan",
      spawnFn: runtime.claudeSpawnFn, binaryOverride: runtime.claudeBinaryOverride,
      paseoDir: runtime.paseoDir, now: runtime.now,
    });
    state.childNativeId = result.nativeId;
    state.activeTurnId = result.turnId;
    attachClaudeListener(state, result.nativeId);
    return { messageId };
  }
  pushMessage(state, userMsg);
  state.status = "running";
  emit(state, "user_message", { message: userMsg });
  emit(state, "status", { status: "running" });
  if (providerId === "codex") {
    const connection = codexConnection!;
    if (!state.upstreamUnsub) attachCodexListener(state, connection);
    const turnRes = await connection.request<{ turn?: { id?: string } }>("turn/start", {
      threadId: childIdentity.nativeId, clientUserMessageId: randomUUID(), input: [{ type: "text", text }],
      ...(state.model ? { model: state.model } : {}), ...(state.effort ? { effort: state.effort } : {}),
    }, 60_000);
    state.activeTurnId = turnRes?.turn?.id ? String(turnRes.turn.id) : null;
    return { messageId };
  }
  if (!state.upstreamUnsub) attachAgyListener(state);
  state.activeTurnId = (await startAcpPrompt(userId, host.id, `agy:${childIdentity.nativeId}`, text)).turnId;
  return { messageId };
}

export function subscribeNativeSideChatStream(
  userId: string, relationId: string, listener: SideChatStreamListener, meta: Record<string, unknown>,
): () => void {
  const state = getNativeSideChatState(userId, relationId);
  if (!state) {
    listener("meta", { ...meta, status: "idle", messages: [] });
    return () => {};
  }
  state.listeners.add(listener);
  listener("meta", { ...meta, status: state.status, messages: [...state.messages] });
  return () => { state.listeners.delete(listener); };
}

export async function interruptNativeSideChat(
  userId: string, host: HostRow, relationId: string, providerId: ProviderId,
  childConversationId: string | null, runtime: NativeDispatchRuntime = {},
): Promise<boolean> {
  const state = getNativeSideChatState(userId, relationId);
  const childNativeId = state?.childNativeId ?? (childConversationId ? parseConversationIdentityKey(childConversationId)?.nativeId ?? null : null);
  if (!childNativeId) return false;
  let ok = false;
  if (providerId === "codex") {
    const connection = runtime.connection ?? connectionFor(userId, host);
    await connection.request("turn/interrupt", { threadId: childNativeId, ...(state?.activeTurnId ? { turnId: state.activeTurnId } : {}) }, 20_000);
    ok = true;
  } else if (providerId === "claude-code") {
    ok = interruptLocalClaudeResume(childNativeId).ok;
  } else {
    try { ok = cancelAcpPrompt(userId, host.id, `agy:${childNativeId}`).ok; } catch { ok = false; }
  }
  if (state && ok) {
    state.status = "idle";
    emit(state, "done", { status: "interrupted" });
  }
  return ok;
}

export function evictNativeSideChatState(userId: string, relationId: string): void {
  const key = keyOf(userId, relationId);
  const state = nativeStates.get(key);
  if (!state) return;
  state.status = "closed";
  state.upstreamUnsub?.();
  emit(state, "done", { status: "closed" });
  state.listeners.clear();
  nativeStates.delete(key);
}
