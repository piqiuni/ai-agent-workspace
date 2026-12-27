import { getHost, type HostRow } from "../db.js";
import { listHosts } from "../db/hosts.js";
import { listTurnActivity } from "../db/turnActivity.js";
import { activeLocalAgyTurns } from "../providers/agy/localResume.js";
import type { Notification } from "../rpc/transport.js";
import {
  listAllLocalPaseoSessions,
  type LocalPaseoSessionSummary,
} from "../sessions/localPaseoSessions.js";
import { isPaseoAgentActivelyRunning } from "../sessions/paseoMerge.js";
import {
  LIFECYCLE_ACTIVE_TTL_MS,
  recordSpeedEvent,
  registerLiveSpeedSessionProvider,
  type LiveSpeedSessionEntry,
} from "./speedTracker.js";
import type { UsageProviderId } from "./types.js";

const TURN_ACTIVITY_PROVIDER_ID = "sqlite-turn-activity";
const LOCAL_RUNTIME_PROVIDER_ID = "local-runtime-speed";

function inferProviderFromThreadId(threadId: string): UsageProviderId {
  if (threadId.startsWith("agy:")) return "agy";
  if (threadId.startsWith("claude:")) return "claude-code";
  return "codex";
}

function toUsageProviderId(raw: string): UsageProviderId {
  if (raw === "agy" || raw === "claude-code" || raw === "codex") return raw;
  return "codex";
}

export function canonicalPaseoSpeedSessionId(
  paseo: Pick<LocalPaseoSessionSummary, "id" | "provider" | "underlyingProvider" | "underlyingSessionId">,
): { provider: UsageProviderId; sessionId: string } {
  if (paseo.underlyingSessionId) {
    const bare = paseo.underlyingSessionId.replace(/^(?:agy|claude|codex):/i, "").trim();
    const provider = toUsageProviderId(paseo.underlyingProvider);
    if (bare) {
      const sessionId =
        provider === "agy" ? `agy:${bare}` : provider === "claude-code" ? `claude:${bare}` : bare;
      return { provider, sessionId };
    }
  }
  return { provider: toUsageProviderId(paseo.provider), sessionId: paseo.id };
}

export interface LocalRuntimeSpeedSourceDeps {
  listPaseo?: (options: { now?: number }) => LocalPaseoSessionSummary[];
  listHostsFn?: (userId: string) => HostRow[];
  getHostFn?: (userId: string, hostId: string) => HostRow | undefined;
  activeAgyTurns?: ReadonlyMap<string, {
    conversationId: string;
    userId: string;
    hostId: string;
    startedAt: number;
  }>;
}

/**
 * Fuse live Hub AGY turns and actively running local Paseo agents (120s stale
 * guard) using canonical underlying session IDs so speedTracker deduplicates
 * cleanly with JSONL tail and `turn_activity` rows.
 */
export function collectLocalRuntimeSpeedSessions(
  userId: string,
  now = Date.now(),
  deps: LocalRuntimeSpeedSourceDeps = {},
): LiveSpeedSessionEntry[] {
  const entries: LiveSpeedSessionEntry[] = [];
  const getHostFn = deps.getHostFn ?? getHost;
  const activeTurns = deps.activeAgyTurns ?? activeLocalAgyTurns;

  for (const turn of activeTurns.values()) {
    if (turn.userId !== userId) continue;
    let hostName = turn.hostId;
    try {
      hostName = getHostFn(userId, turn.hostId)?.config.name ?? turn.hostId;
    } catch {
      /* fallback to hostId */
    }
    const sessionId = turn.conversationId.startsWith("agy:")
      ? turn.conversationId
      : `agy:${turn.conversationId}`;
    entries.push({
      hostId: turn.hostId,
      hostName,
      provider: "agy",
      sessionId,
      startedAt: turn.startedAt,
      updatedAt: now,
    });
  }

  let localHost: HostRow | undefined;
  try {
    const hosts = (deps.listHostsFn ?? listHosts)(userId);
    localHost = hosts.find((h) => h.config.kind === "local" && h.config.enabled !== false);
  } catch {
    localHost = undefined;
  }
  if (!localHost) return entries;

  let paseoSessions: LocalPaseoSessionSummary[];
  try {
    paseoSessions = (deps.listPaseo ?? listAllLocalPaseoSessions)({ now });
  } catch {
    return entries;
  }
  for (const paseo of paseoSessions) {
    if (!isPaseoAgentActivelyRunning(paseo, null, now)) continue;
    const mapped = canonicalPaseoSpeedSessionId(paseo);
    entries.push({
      hostId: localHost.id,
      hostName: localHost.config.name,
      provider: mapped.provider,
      sessionId: mapped.sessionId,
      model: paseo.model ?? null,
      startedAt: paseo.createdAt ?? null,
      updatedAt: paseo.updatedAt ?? now,
    });
  }
  return entries;
}

/**
 * Project live running `turn_activity` rows into speed tracker live sessions.
 * Safe when called in isolated unit tests without an open SQLite DB.
 */
export function collectLiveTurnActivitySessions(
  userId: string,
  now = Date.now(),
): LiveSpeedSessionEntry[] {
  let rows;
  try {
    rows = listTurnActivity(userId, { status: "running", limit: 64 });
  } catch {
    return [];
  }
  const entries: LiveSpeedSessionEntry[] = [];
  for (const row of rows) {
    if (now - row.updatedAt > LIFECYCLE_ACTIVE_TTL_MS) continue;
    let hostName = row.hostId;
    try {
      hostName = getHost(userId, row.hostId)?.config.name ?? row.hostId;
    } catch {
      /* fallback to hostId */
    }
    entries.push({
      hostId: row.hostId,
      hostName,
      provider: inferProviderFromThreadId(row.threadId),
      sessionId: row.threadId,
      startedAt: row.startedAt,
      updatedAt: row.updatedAt,
    });
  }
  return entries;
}

export function registerDefaultLiveSpeedProviders(): void {
  registerLiveSpeedSessionProvider(TURN_ACTIVITY_PROVIDER_ID, collectLiveTurnActivitySessions);
  registerLiveSpeedSessionProvider(LOCAL_RUNTIME_PROVIDER_ID, collectLocalRuntimeSpeedSessions);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractThreadId(params: Record<string, unknown>): string | null {
  const direct = params.threadId ?? params.thread_id ?? params.conversationId;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const turn = asRecord(params.turn);
  const fromTurn = turn?.threadId ?? turn?.thread_id;
  if (typeof fromTurn === "string" && fromTurn.trim()) return fromTurn.trim();
  return null;
}

function extractDeltaText(method: string, params: Record<string, unknown>): string {
  const isDelta =
    method === "item/agentMessage/delta" ||
    method === "item/reasoning/summaryTextDelta" ||
    method === "item/reasoning/textDelta" ||
    method === "agent_message_delta" ||
    method === "reasoning_delta";
  if (!isDelta) return "";
  if (typeof params.delta === "string") return params.delta;
  const nested = asRecord(params.delta);
  if (typeof nested?.text === "string") return nested.text;
  if (typeof params.text === "string") return params.text;
  return "";
}

function extractTokenUsage(
  params: Record<string, unknown>,
): {
  outputTokens: number | null;
  totalTokens: number | null;
  perTurnOutputTokens: number | null;
  perTurnTotalTokens: number | null;
} | null {
  const tokenUsage = asRecord(params.tokenUsage);
  const info = asRecord(params.info);
  const readPair = (box: Record<string, unknown> | null) => {
    if (!box) return null;
    const rawOut = box.outputTokens ?? box.output_tokens ?? box.completion_tokens;
    const rawTot = box.totalTokens ?? box.total_tokens;
    const outNum = typeof rawOut === "number" && Number.isFinite(rawOut) && rawOut >= 0 ? rawOut : null;
    const totNum = typeof rawTot === "number" && Number.isFinite(rawTot) && rawTot >= 0 ? rawTot : null;
    return outNum !== null || totNum !== null ? { outNum, totNum } : null;
  };
  const cumPair =
    readPair(asRecord(tokenUsage?.total)) ??
    readPair(asRecord(info?.total_token_usage)) ??
    readPair(asRecord(params.total_token_usage)) ??
    readPair(tokenUsage) ??
    readPair(asRecord(params.usage));
  const lastPair =
    readPair(asRecord(tokenUsage?.last)) ??
    readPair(asRecord(info?.last_token_usage)) ??
    readPair(asRecord(params.last_token_usage));
  if (!cumPair && !lastPair) return null;
  return {
    outputTokens: cumPair?.outNum ?? null,
    totalTokens: cumPair?.totNum ?? null,
    perTurnOutputTokens: lastPair?.outNum ?? null,
    perTurnTotalTokens: lastPair?.totNum ?? null,
  };
}

function isTerminalTurnMethod(method: string): boolean {
  return (
    method === "turn/completed" ||
    method === "turn/failed" ||
    method === "turn/interrupted" ||
    method === "turn/canceled"
  );
}

/**
 * Feed live Codex persistent-connection notifications directly into speedTracker
 * so concurrency and tok/s stay live even when no session SSE stream is open.
 */
export function recordCodexNotificationSpeed(
  host: HostRow,
  notification: Notification,
): void {
  const params = asRecord(notification.params);
  if (!params) return;
  const threadId = extractThreadId(params);
  if (!threadId) return;
  const method = notification.method;
  const model = typeof params.model === "string" ? params.model : null;
  const base = {
    userId: host.userId,
    hostId: host.id,
    hostName: host.config.name,
    provider: "codex" as const,
    sessionId: threadId,
    model,
  };

  if (method === "turn/started") {
    recordSpeedEvent({ ...base, active: true, lifecycle: true, activeReason: "thinking" });
    return;
  }
  if (isTerminalTurnMethod(method)) {
    recordSpeedEvent({ ...base, active: false });
    return;
  }
  const delta = extractDeltaText(method, params);
  if (delta) {
    recordSpeedEvent({
      ...base,
      deltaOutputTokens: Math.max(1, Math.ceil(delta.length / 4)),
      active: true,
      activeReason: "streaming",
    });
    return;
  }
  const usage = extractTokenUsage(params);
  if (usage) {
    // Omit `active: true` so replayed `thread/resume` or trailing post-turn
    // token usage with zero positive delta never resurrects an idle/completed thread.
    recordSpeedEvent({
      ...base,
      cumulativeOutputTokens: usage.outputTokens,
      cumulativeTotalTokens: usage.totalTokens,
      perTurnOutputTokens: usage.perTurnOutputTokens,
      perTurnTotalTokens: usage.perTurnTotalTokens,
    });
  }
}
