import crypto from "node:crypto";
import type { HostRow } from "./db.js";
import {
  agentAgy,
  agentSessionFor,
  subscribeAgentAgy,
  type AgentSession,
} from "./agents.js";
import type { SessionSummary, TranscriptItem, TranscriptTurn } from "./sessions.js";
import { ensureHostEnabled } from "./hostDisabled.js";
import { BoundedCache } from "./boundedCache.js";
import {
  getAgySwarmSnapshot,
  sanitizeAgySwarmSummary,
  type AgySwarmQueryOptions,
  type AgySwarmResponse,
  type AgySwarmSummary,
  type CollectAgySwarmDeps,
} from "./agySwarm/index.js";
import { selectCachedAgySwarmCandidates } from "./agySwarm/cacheCandidates.js";

export interface AgyConversation {
  id: string;
  conversationId: string;
  title: string;
  preview: string;
  workspace: string | null;
  workspaces: string[];
  updatedAt: number | null;
  numSteps: number;
  internal: boolean;
  archived: boolean;
  nativeProjectId: string | null;
  /** @deprecated Provider-native project ID; use nativeProjectId. */
  projectId: string | null;
  dbBytes: number;
  status: "running" | "idle";
  provider: "agy";
  swarmSummary?: AgySwarmSummary | null;
}

export interface AgySessionSummary extends SessionSummary {
  provider: "agy";
  conversationId: string;
  archived: boolean;
  internal: boolean;
  numSteps: number;
  swarmSummary?: AgySwarmSummary | null;
}

interface AgyListener {
  (event: string, data: unknown): void;
}

interface AgyState {
  userId: string;
  hostId: string;
  host: HostRow;
  conversationId: string;
  session: AgySessionSummary;
  turns: TranscriptTurn[];
  listeners: Set<AgyListener>;
  running: boolean;
  loadStartedAt: number;
  startAt: number;
  pendingText: string[];
  liveItems: Map<string, TranscriptItem>;
  agentUnsubscribe: (() => void) | null;
  agentSession: AgentSession | null;
  stopTimer: NodeJS.Timeout | null;
  updatedAt: number;
  warning: string | null;
}

const states = new Map<string, AgyState>();
const listCache = new BoundedCache<string, { at: number; conversations: AgyConversation[] }>({
  maxEntries: 128,
});
const swarmListCache = new BoundedCache<
  string,
  { at: number; conversations: readonly AgyConversation[]; totalCandidates: number }
>({ maxEntries: 128 });
export const AGY_LIST_CACHE_TTL_MS = 30_000;
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const AGY_ID_PREFIX = "agy:";

export function bareAgyId(raw: string): string {
  const value = raw.startsWith(AGY_ID_PREFIX) ? raw.slice(AGY_ID_PREFIX.length) : raw;
  if (!CONVERSATION_ID.test(value)) throw new Error("invalid AGY conversation id");
  return value;
}

export function agySessionId(conversationId: string): string {
  return `${AGY_ID_PREFIX}${conversationId}`;
}

export function isAgySessionId(id: string): boolean {
  return id.startsWith(AGY_ID_PREFIX);
}

export function hostSupportsAgy(host: HostRow): boolean {
  return (
    host.config.kind === "agent" &&
    Array.isArray(host.config.providers) &&
    host.config.providers.includes("agy")
  );
}

export function cachedAgyConversations(
  userId: string,
  hostId: string,
  now = Date.now(),
): {
  readonly conversations: readonly AgyConversation[];
  readonly cachedAt: number;
  readonly fresh: boolean;
  readonly totalCandidates: number;
} | null {
  const cached = swarmListCache.get(`${userId}:${hostId}`);
  if (!cached) return null;
  return Object.freeze({
    conversations: cached.conversations,
    cachedAt: cached.at,
    fresh: now - cached.at >= 0 && now - cached.at < AGY_LIST_CACHE_TTL_MS,
    totalCandidates: cached.totalCandidates,
  });
}

function stateKey(userId: string, hostId: string, conversationId: string): string {
  return `${userId}:${hostId}:${conversationId}`;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberOrNull(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function conversationFromRow(row: Record<string, unknown>): AgyConversation {
  const conversationId = String(row.id ?? "");
  const nativeProjectId = textOf(row.nativeProjectId) || textOf(row.projectId) || null;
  return {
    id: agySessionId(conversationId),
    conversationId,
    title: textOf(row.title) || "Untitled AGY conversation",
    preview: textOf(row.preview),
    workspace: textOf(row.workspace) || null,
    workspaces: Array.isArray(row.workspaces) ? row.workspaces.map(String) : [],
    updatedAt: numberOrNull(row.updatedAt),
    numSteps: Number(row.numSteps ?? 0),
    internal: row.internal === true,
    archived: row.archived === true,
    nativeProjectId,
    projectId: nativeProjectId,
    dbBytes: Number(row.dbBytes ?? 0),
    status: row.running === true ? "running" : "idle",
    provider: "agy",
    swarmSummary: sanitizeAgySwarmSummary(row.swarmSummary),
  };
}

function summaryOf(row: Record<string, unknown>, hostId: string): SessionSummary {
  const conversation = conversationFromRow(row);
  return {
    id: conversation.id,
    title: conversation.title,
    cwd: conversation.workspace,
    nativeProjectId: conversation.nativeProjectId,
    projectId: conversation.projectId,
    source: "agy",
    updatedAt: conversation.updatedAt,
    createdAt: null,
    status: conversation.status,
    model: null,
    reasoningEffort: null,
    preview: conversation.preview,
    liveOwner: conversation.status === "running" ? "hub" : null,
    ownership: conversation.status === "running" ? "hub-owned" : "unknown",
    rolloutPath: null,
  };
}

function agySummary(row: Record<string, unknown>, hostId: string): AgySessionSummary {
  const conversation = conversationFromRow(row);
  return {
    ...summaryOf(row, hostId),
    provider: "agy",
    conversationId: conversation.conversationId,
    archived: conversation.archived,
    internal: conversation.internal,
    numSteps: conversation.numSteps,
    swarmSummary: conversation.swarmSummary ?? null,
  };
}

function summaryFromConversation(conversation: AgyConversation): AgySessionSummary {
  return {
    id: conversation.id,
    title: conversation.title,
    cwd: conversation.workspace,
    nativeProjectId: conversation.nativeProjectId,
    projectId: conversation.projectId,
    source: "agy",
    updatedAt: conversation.updatedAt,
    createdAt: null,
    status: conversation.status,
    model: null,
    reasoningEffort: null,
    preview: conversation.preview,
    liveOwner: conversation.status === "running" ? "hub" : null,
    ownership: conversation.status === "running" ? "hub-owned" : "unknown",
    rolloutPath: null,
    provider: "agy",
    conversationId: conversation.conversationId,
    archived: conversation.archived,
    internal: conversation.internal,
    numSteps: conversation.numSteps,
    swarmSummary: conversation.swarmSummary ?? null,
  };
}

export async function readAgySwarm(
  userId: string,
  host: HostRow,
  rawConversationId: string,
  options: AgySwarmQueryOptions = {},
  deps?: CollectAgySwarmDeps,
): Promise<AgySwarmResponse> {
  return getAgySwarmSnapshot(userId, host, rawConversationId, options, deps);
}

export async function listAgyConversations(
  userId: string,
  host: HostRow,
  options: {
    force?: boolean;
    search?: string;
    includeInternal?: boolean;
    includeEmpty?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{ conversations: AgyConversation[]; warning: string | null }> {
  options.signal?.throwIfAborted();
  ensureHostEnabled(host.config);
  if (!hostSupportsAgy(host)) throw new Error("AGY is not available on this host");
  const session = agentSessionFor(userId, host.id);
  if (!session) throw new Error("the agent is not connected");
  const cacheKey = `${userId}:${host.id}`;
  const cached = listCache.get(cacheKey);
  const search = options.search?.trim().toLowerCase() ?? "";
  if (
    !options.force &&
    !search &&
    cached &&
    Date.now() - cached.at < AGY_LIST_CACHE_TTL_MS
  ) {
    return { conversations: cached.conversations, warning: null };
  }
  try {
    const result = (await abortableAgy(
      agentAgy(
        session,
        host.id,
        "list",
        {},
        options.timeoutMs ?? 30_000,
      ),
      options.signal,
    )) as {
      conversations?: Record<string, unknown>[];
    };
    options.signal?.throwIfAborted();
    const conversations = (result?.conversations ?? [])
      .map((row) => conversationFromRow(row))
      .filter(
        (row) =>
          row.conversationId &&
          (options.includeInternal || !row.internal) &&
          (options.includeEmpty || row.numSteps > 0),
      );
    if (!search) {
      const at = Date.now();
      listCache.set(cacheKey, { at, conversations });
      swarmListCache.set(cacheKey, {
        at,
        ...selectCachedAgySwarmCandidates(conversations),
      });
    }
    const filtered = search
      ? conversations.filter(
          (row) =>
            row.title.toLowerCase().includes(search) ||
            row.preview.toLowerCase().includes(search) ||
            (row.workspace ?? "").toLowerCase().includes(search),
        )
      : conversations;
    return { conversations: filtered, warning: null };
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    if (cached) {
      return { conversations: cached.conversations, warning: "stale cache" };
    }
    throw error;
  }
}

async function abortableAgy<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function normalizeTurn(raw: Record<string, unknown>): TranscriptTurn {
  const items = Array.isArray(raw.items) ? raw.items : [];
  const mapped: TranscriptItem[] = [];
  for (const entry of items) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const type = textOf(record.type);
    if (!type) continue;
    mapped.push({
      id: textOf(record.id) || crypto.randomUUID(),
      type,
      text: typeof record.text === "string" ? record.text : null,
      media: Array.isArray(record.media)
        ? (record.media as TranscriptItem["media"])
        : [],
      raw: record.raw ?? record,
    });
  }
  const startedAt = numberOrNull(raw.startedAt);
  const completedAt = numberOrNull(raw.completedAt);
  return {
    id: textOf(raw.id) || crypto.randomUUID(),
    status: textOf(raw.status) || "completed",
    startedAt,
    completedAt,
    durationMs: startedAt && completedAt ? Math.max(0, completedAt - startedAt) : null,
    items: mapped,
    error: null,
  };
}

function emit(state: AgyState, event: string, data: unknown): void {
  for (const listener of state.listeners) listener(event, data);
}

function emitMeta(state: AgyState): void {
  emit(state, "meta", { session: state.session });
}

function emitStatus(state: AgyState, status: "running" | "idle"): void {
  state.session.status = status;
  state.session.liveOwner = status === "running" ? "hub" : null;
  state.session.ownership = status === "running" ? "hub-owned" : "unknown";
  if (status === "running") state.session.updatedAt = Date.now();
  emit(state, "status", { threadId: state.session.id, status });
}

function emitItem(state: AgyState, turnId: string, item: TranscriptItem): void {
  state.liveItems.set(item.id, item);
  emit(state, "item", { turnId, item });
}

function scheduleIdleStop(state: AgyState, delayMs = 20_000): void {
  if (state.listeners.size > 0 || state.stopTimer) return;
  state.stopTimer = setTimeout(() => {
    state.stopTimer = null;
    if (state.listeners.size > 0) return;
    const session = agentSessionFor(state.userId, state.hostId);
    if (!session) return;
    void agentAgy(session, state.hostId, "stop", { conversationId: state.conversationId }, 20_000)
      .catch(() => undefined);
    state.running = false;
    state.session.status = "idle";
  }, delayMs);
}

function turnFor(
  state: AgyState,
  turnId: string,
  at: number | null,
  status = "completed",
): TranscriptTurn {
  const existing = state.turns.find((turn) => turn.id === turnId);
  if (existing) return existing;
  const turn: TranscriptTurn = {
    id: turnId,
    status,
    startedAt: at,
    completedAt: at,
    durationMs: null,
    items: [],
    error: null,
  };
  state.turns.push(turn);
  emit(state, "turn", {
    turnId,
    status: turn.status,
    turn: { ...turn, items: [] },
  });
  return turn;
}

function appendItem(state: AgyState, turn: TranscriptTurn, item: TranscriptItem): void {
  const index = turn.items.findIndex((entry) => entry.id === item.id);
  if (index >= 0) turn.items[index] = item;
  else turn.items.push(item);
  emitItem(state, turn.id, item);
}

function stepTime(step: Record<string, unknown>): number | null {
  return numberOrNull(step.startedAtMs) ?? numberOrNull(step.startedAt) ?? Date.now();
}

function handleEvent(state: AgyState, event: Record<string, unknown>): void {
  const type = textOf(event.event);
  state.updatedAt = Date.now();
  if (type === "init") {
    const init = event.init as Record<string, unknown> | undefined;
    const cwd = textOf(init?.cwd);
    if (cwd) state.session.cwd = cwd;
    emitMeta(state);
    return;
  }
  if (type === "step_update") {
    const step = event.step_update as Record<string, unknown> | undefined;
    if (!step) return;
    const index = Number(step.step_index ?? 0);
    const stepType = textOf(step.step_type);
    const stateValue = textOf(step.state);
    const delta = textOf(step.text_delta);
    const at = stepTime(step);

    if (stepType === "user_input") {
      const text = state.pendingText.shift();
      if (!text) return;
      if (!state.running) {
        state.running = true;
        emitStatus(state, "running");
      }
      const turn = turnFor(state, `agy-turn-${index}`, at, "running");
      const item: TranscriptItem = {
        id: `agy-step-${index}-user`,
        type: "userMessage",
        text,
        media: [],
        raw: { id: `agy-step-${index}-user`, type: "userMessage", text },
      };
      appendItem(state, turn, item);
      return;
    }

    if (stepType === "agent_response" || stepType === "tool_call" || stepType === "agent_reasoning") {
      const current = state.turns.at(-1);
      const turn =
        current ?? turnFor(state, `agy-turn-${index}`, at, state.running ? "running" : "completed");
      if (turn.status === "completed" && state.running) turn.status = "running";
      const itemId = `agy-step-${index}-${stepType}`;
      const existing = state.liveItems.get(itemId) ?? turn.items.find((entry) => entry.id === itemId);
      if (stepType === "agent_response") {
        const text = (existing?.text ?? "") + delta;
        const item: TranscriptItem = {
          id: itemId,
          type: "agentMessage",
          text,
          media: [],
          raw: { id: itemId, type: "agentMessage", text },
        };
        appendItem(state, turn, item);
      } else if (delta || stepType === "tool_call") {
        const kind = stepType === "agent_reasoning" ? "reasoning" : "mcpToolCall";
        const text = (existing?.text ?? "") + delta;
        const item: TranscriptItem = {
          id: itemId,
          type: kind,
          text,
          media: [],
          raw: { id: itemId, type: kind, text, step_type: stepType },
        };
        appendItem(state, turn, item);
      }
      if (stateValue === "ACTIVE" && !state.running) {
        state.running = true;
        emitStatus(state, "running");
      }
      return;
    }

    if (stateValue === "ACTIVE" && !state.running) {
      state.running = true;
      emitStatus(state, "running");
    }
    return;
  }
  if (type === "result") {
    state.running = false;
    const turn = state.turns.at(-1);
    if (turn) {
      turn.status = "completed";
      turn.completedAt = Date.now();
      turn.durationMs = turn.startedAt ? Math.max(0, Date.now() - turn.startedAt) : null;
      emit(state, "turn", { turnId: turn.id, status: "completed", turn: { ...turn, items: [] } });
    }
    emitStatus(state, "idle");
    if (state.listeners.size === 0) scheduleIdleStop(state);
    return;
  }
  if (type === "exit") {
    state.running = false;
    const exit = event.exit as Record<string, unknown> | undefined;
    const detail =
      textOf(exit?.error) ||
      (Array.isArray(exit?.stderr) ? "" : textOf(exit?.stderr)) ||
      (exit?.signal ? `AGY stream stopped (${String(exit.signal)})` : "");
    const abnormal = exit && exit.code !== 0 && exit.signal === null && !/cancel/i.test(detail);
    emitStatus(state, "idle");
    if (detail && abnormal) emit(state, "warning", { message: detail.slice(-600) });
    return;
  }
}

function findState(userId: string, hostId: string, conversationId: string): AgyState | null {
  return states.get(stateKey(userId, hostId, conversationId)) ?? null;
}

async function loadHistory(state: AgyState, session: AgentSession): Promise<void> {
  state.loadStartedAt = Date.now();
  try {
    const result = (await agentAgy(
      session,
      state.hostId,
      "history",
      { conversationId: state.conversationId, limit: 400 },
      60_000,
    )) as { turns?: Record<string, unknown>[]; warning?: string | null };
    const turns = (result?.turns ?? []).map(normalizeTurn);
    process.stdout.write(
      `[agy] history ${state.conversationId.slice(0, 8)} turns=${turns.length} ` +
        `items=${turns.reduce((total, turn) => total + turn.items.length, 0)}\n`,
    );
    if (turns.length > 0 || state.turns.length === 0) state.turns = turns;
    state.warning = result?.warning ?? null;
    if (result?.warning) emit(state, "warning", { message: result.warning });
  } catch (error) {
    state.warning = `AGY history: ${(error as Error).message}`;
    emit(state, "warning", { message: state.warning });
  }
}

async function ensureStarted(
  state: AgyState,
  session: AgentSession,
  strict = false,
): Promise<void> {
  try {
    const result = (await agentAgy(
      session,
      state.hostId,
      "start",
      { conversationId: state.conversationId, cwd: state.session.cwd ?? "" },
      45_000,
    )) as { started?: boolean } | undefined;
    if (result?.started !== true) throw new Error("AGY did not confirm that the session started");
    state.startAt = Date.now();
  } catch (error) {
    const message = `AGY stream: ${(error as Error).message}`;
    state.warning = message;
    emit(state, "warning", { message });
    if (strict) throw error;
  }
}

export interface OpenAgyConversationOptions {
  cwd?: string | null;
  create?: boolean;
}

export async function openAgyConversation(
  userId: string,
  host: HostRow,
  rawConversationId: string,
  options: OpenAgyConversationOptions = {},
): Promise<AgyState> {
  ensureHostEnabled(host.config);
  if (!hostSupportsAgy(host)) throw new Error("AGY is not available on this host");
  const conversationId = bareAgyId(rawConversationId);
  const session = agentSessionFor(userId, host.id);
  if (!session) throw new Error("the agent is not connected");

  const key = stateKey(userId, host.id, conversationId);
  let state = states.get(key);
  if (!state) {
    let summary: AgySessionSummary | null = null;
    try {
      const listed = await listAgyConversations(userId, host);
      const conversation = listed.conversations.find(
        (entry) => entry.conversationId === conversationId,
      );
      if (conversation) summary = summaryFromConversation(conversation);
    } catch {
      /* history still works without metadata */
    }
    state = {
      userId,
      hostId: host.id,
      host,
      conversationId,
      session:
        summary ??
        agySummary({
          id: conversationId,
          title: options.create ? "New AGY conversation" : "AGY conversation",
          workspace: options.cwd ?? null,
        }, host.id),
      turns: [],
      listeners: new Set(),
      running: false,
      loadStartedAt: 0,
      startAt: 0,
      pendingText: [],
      liveItems: new Map(),
      agentUnsubscribe: null,
      agentSession: null,
      stopTimer: null,
      updatedAt: Date.now(),
      warning: null,
    };
    states.set(key, state);
  }
  if (state.agentSession !== session) {
    state.agentUnsubscribe?.();
    state.agentSession = session;
    state.agentUnsubscribe = subscribeAgentAgy(session, host.id, conversationId, (_id, event) => {
      handleEvent(state!, event);
    });
  }
  if (state.stopTimer) {
    clearTimeout(state.stopTimer);
    state.stopTimer = null;
  }
  state.host = host;
  state.session.status = state.running ? "running" : "idle";
  if (!options.create && Date.now() - state.loadStartedAt > 10_000) {
    await loadHistory(state, session);
  }
  try {
    await ensureStarted(state, session, options.create === true);
  } catch (error) {
    state.agentUnsubscribe?.();
    state.agentUnsubscribe = null;
    state.agentSession = null;
    states.delete(key);
    throw error;
  }
  if (state.listeners.size === 0) scheduleIdleStop(state, 60_000);
  return state;
}

export function subscribeAgyState(
  state: AgyState,
  listener: AgyListener,
): () => void {
  state.listeners.add(listener);
  if (state.stopTimer) {
    clearTimeout(state.stopTimer);
    state.stopTimer = null;
  }
  return () => {
    state.listeners.delete(listener);
    if (state.listeners.size === 0) {
      scheduleIdleStop(state);
    }
  };
}

export function snapshotAgyState(state: AgyState): {
  session: AgySessionSummary;
  turns: TranscriptTurn[];
} {
  return { session: state.session, turns: state.turns };
}

export async function sendAgyMessage(
  userId: string,
  host: HostRow,
  rawConversationId: string,
  text: string,
): Promise<{ ok: true; mode: "start" }> {
  ensureHostEnabled(host.config);
  const trimmed = text.trim();
  if (!trimmed) throw new Error("message is empty");
  if (trimmed.length > 20_000) throw new Error("message is too long");
  const state = await openAgyConversation(userId, host, rawConversationId);
  if (state.running) throw new Error("AGY is still answering; wait for the turn to finish");
  const session = agentSessionFor(userId, host.id);
  if (!session) throw new Error("the agent is not connected");
  state.running = true;
  state.pendingText.push(trimmed);
  emitStatus(state, "running");
  try {
    await agentAgy(
      session,
      host.id,
      "send",
      { conversationId: state.conversationId, text: trimmed },
      30_000,
    );
    listCache.delete(`${userId}:${host.id}`);
    swarmListCache.delete(`${userId}:${host.id}`);
  } catch (error) {
    state.running = false;
    state.pendingText = state.pendingText.filter((entry) => entry !== trimmed);
    emitStatus(state, "idle");
    throw error;
  }
  return { ok: true, mode: "start" };
}

export async function interruptAgyConversation(
  userId: string,
  host: HostRow,
  rawConversationId: string,
): Promise<{ ok: boolean }> {
  ensureHostEnabled(host.config);
  const conversationId = bareAgyId(rawConversationId);
  const session = agentSessionFor(userId, host.id);
  if (!session) throw new Error("the agent is not connected");
  const result = (await agentAgy(
    session,
    host.id,
    "interrupt",
    { conversationId },
    30_000,
  )) as { ok?: boolean } | undefined;
  const state = findState(userId, host.id, conversationId);
  if (state) {
    state.running = false;
    state.pendingText = [];
    const turn = state.turns.at(-1);
    if (turn && turn.status === "running") {
      turn.status = "interrupted";
      emit(state, "turn", {
        turnId: turn.id,
        status: "interrupted",
        turn: { ...turn, items: [] },
      });
    }
    emitStatus(state, "idle");
  }
  return { ok: result?.ok !== false };
}
