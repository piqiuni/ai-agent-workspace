import fs from "node:fs";
import {
  isToolItemType,
  mapItem,
  upsertToolItem,
  type CodexRateLimitsSnapshot,
  type CodexRateLimitWindow,
  type SessionUsage,
  type TranscriptItem,
} from "./sessions.js";
import { runRemote } from "./rpc/host-connection.js";
import type { HostConfig } from "./db.js";
import { agentTailForConfig, agentWindowForConfig } from "./agents.js";
import { isHarnessContextItem } from "./chatProjection.js";

// One tail read drives both the transcript and each SSE tick; 384 KiB covers
// several turns of typical sessions and keeps the control-plane stall short.
const TAIL_BYTES = 384 * 1024;
const MAX_LOCAL_ROLLOUT_WINDOW_BYTES = 12 * 1024 * 1024;

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function tokenAmount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;
}

function contextWindow(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

function optionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function optionalBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function optionalEpochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 100_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim()) {
    const asNumber = Number(value.trim());
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return asNumber < 100_000_000_000 ? Math.round(asNumber * 1000) : Math.round(asNumber);
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
  }
  return null;
}

function optionalFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function parseRateLimitWindow(raw: unknown): CodexRateLimitWindow | null {
  const obj = recordOf(raw);
  if (!obj) return null;
  const rawUsed = optionalFiniteNumber(obj.used_percent ?? obj.usedPercent);
  const usedPercent =
    rawUsed === null ? null : Math.min(100, Math.max(0, rawUsed));
  const rawMinutes = optionalFiniteNumber(obj.window_minutes ?? obj.windowMinutes);
  const windowMinutes =
    rawMinutes !== null && rawMinutes > 0 ? Math.round(rawMinutes) : null;
  const resetsAt = optionalEpochMs(obj.resets_at ?? obj.resetsAt);
  if (usedPercent === null && windowMinutes === null && resetsAt === null) {
    return null;
  }
  return { usedPercent, windowMinutes, resetsAt };
}

export function parseCodexRateLimits(
  raw: unknown,
  sampledAt: number | null,
): CodexRateLimitsSnapshot | null {
  const obj = recordOf(raw);
  if (!obj) return null;
  const primary = parseRateLimitWindow(obj.primary);
  const secondary = parseRateLimitWindow(obj.secondary);
  const creditsObj = recordOf(obj.credits);
  const credits = creditsObj
    ? {
        hasCredits: optionalBoolean(creditsObj.has_credits ?? creditsObj.hasCredits),
        unlimited: optionalBoolean(creditsObj.unlimited),
        balance: optionalFiniteNumber(creditsObj.balance),
      }
    : null;
  const limitId = optionalString(obj.limit_id ?? obj.limitId) ?? "codex";
  const limitName = optionalString(obj.limit_name ?? obj.limitName);
  const planType = optionalString(obj.plan_type ?? obj.planType);
  const spendControlReached = optionalBoolean(
    obj.spend_control_reached ?? obj.spendControlReached,
  );
  if (
    !primary &&
    !secondary &&
    !credits &&
    !planType &&
    !limitName &&
    spendControlReached === null
  ) {
    return null;
  }
  return {
    limitId,
    limitName,
    planType,
    primary,
    secondary,
    credits,
    spendControlReached,
    sampledAt,
  };
}

function extractModelFromRecord(
  record: Record<string, unknown>,
  payload?: Record<string, unknown>,
): string | null {
  const info = recordOf(payload?.info);
  const meta = recordOf(payload?.metadata);
  return (
    optionalString(payload?.model) ??
    optionalString(payload?.model_name) ??
    optionalString(info?.model) ??
    optionalString(info?.model_name) ??
    optionalString(meta?.model) ??
    optionalString(record.model) ??
    null
  );
}

async function readLocalTailUtf8(filePath: string, maxBytes: number): Promise<string> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, "r");
    const size = (await handle.stat()).size;
    const length = Math.min(size, maxBytes);
    if (length <= 0) return "";
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, size - length + read);
      if (bytesRead <= 0) break;
      read += bytesRead;
    }
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function readRolloutTail(
  config: HostConfig,
  filePath: string,
  bytes = TAIL_BYTES,
): Promise<string> {
  if (!filePath) return "";
  if (config.kind === "agent") {
    try { return await agentTailForConfig(config, filePath, bytes); } catch { return ""; }
  }
  if (config.kind === "ssh") {
    const result = runRemote(config, ["tail", "-c", String(bytes), filePath], 15_000);
    return result.ok ? result.stdout : "";
  }
  return await readLocalTailUtf8(filePath, bytes);
}

/** Start at the N-th last task_started line. Works without a POSIX shell. */
export async function readRolloutWindow(
  config: HostConfig,
  filePath: string,
  turns: number,
): Promise<string> {
  if (!filePath) return "";
  if (config.kind === "agent") {
    try { return await agentWindowForConfig(config, filePath, turns); } catch { return ""; }
  }
  if (config.kind === "ssh") {
    const script =
      `o=$(grep -b '"type":"task_started"' -- "${filePath}" | tail -n ${turns} | head -n 1 | cut -d: -f1); ` +
      `if [ -n "$o" ]; then tail -c +$((o+1)) -- "${filePath}"; else tail -c 2097152 -- "${filePath}"; fi | tail -c 12582912`;
    const result = runRemote(config, ["sh", "-c", script], 30_000);
    return result.ok ? result.stdout : "";
  }
  const whole = await readLocalTailUtf8(filePath, MAX_LOCAL_ROLLOUT_WINDOW_BYTES);
  if (!whole) return "";
  const marker = '"type":"task_started"';
  let searchFrom = whole.length;
  let boundary = -1;
  for (let found = 0; found < turns; found += 1) {
    const previous = whole.lastIndexOf(marker, searchFrom - 1);
    if (previous < 0) break;
    boundary = previous;
    searchFrom = previous;
  }
  if (boundary >= 0) {
    return whole.slice(whole.lastIndexOf("\n", boundary) + 1);
  }
  return whole.slice(-2 * 1024 * 1024);
}

export interface LiveTurn {
  id: string;
  running: boolean;
  status: string;
  items: TranscriptItem[];
  lastEventAt: number | null;
  startedAt: number | null;
  completedAt: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheHitRate: number | null;
  outputTokens: number | null;
  tokensPerSecond: number | null;
  startTotalInputTokens?: number | null;
  startTotalCachedInputTokens?: number | null;
  startTotalOutputTokens?: number | null;
}

export interface LiveSnapshot {
  running: boolean;
  turnId: string | null;
  lastEventAt: number | null;
  turns: LiveTurn[];
  usage: SessionUsage | null;
}

/**
 * Parsed rollout state that can be extended with newly appended lines. The
 * cache keeps this instead of the raw JSONL text, so an unchanged poll costs
 * no file read and a growing poll parses only the appended records.
 */
export interface RolloutScanState {
  turns: Map<string, LiveTurn>;
  activeTurnId: string | null;
  lastTurnId: string | null;
  lastEventAt: number | null;
  lastCompleteOrdinal: number;
  lastContentOrdinal: number;
  maxItems: number;
  usage: SessionUsage | null;
  model?: string | null;
  rateLimits?: CodexRateLimitsSnapshot | null;
}

export function createRolloutScanState(maxItems = 400): RolloutScanState {
  return {
    turns: new Map(),
    activeTurnId: null,
    lastTurnId: null,
    lastEventAt: null,
    lastCompleteOrdinal: -Infinity,
    lastContentOrdinal: -Infinity,
    maxItems,
    usage: null,
    model: null,
    rateLimits: null,
  };
}

function countToolSteps(turns: LiveTurn[]): number {
  const calls = new Set<string>();
  let unidentified = 0;
  for (const turn of turns) {
    for (const item of turn.items) {
      if (!item.tool) continue;
      if (item.tool.callId) calls.add(item.tool.callId);
      else if (!/output$/i.test(item.type)) unidentified += 1;
    }
  }
  return calls.size + unidentified;
}

function applyTurnTokenSample(
  turn: LiveTurn,
  sample: {
    used: number | null;
    lastCachedInput: number | null;
    lastOutput: number | null;
    totalInput: number | null;
    totalCachedInput: number | null;
    totalOutput: number | null;
    sampleCacheHitRate: number | null;
    sampledAt: number | null;
  },
): void {
  const deltaIn =
    sample.totalInput !== null && typeof turn.startTotalInputTokens === "number" && sample.totalInput > turn.startTotalInputTokens
      ? sample.totalInput - turn.startTotalInputTokens
      : null;
  const turnInput = deltaIn && deltaIn > 0 ? deltaIn : sample.used && sample.used > 0 ? sample.used : null;
  const deltaCached =
    sample.totalCachedInput !== null && typeof turn.startTotalCachedInputTokens === "number" && sample.totalCachedInput >= turn.startTotalCachedInputTokens
      ? sample.totalCachedInput - turn.startTotalCachedInputTokens
      : null;
  const turnCached = deltaIn && deltaIn > 0 && deltaCached !== null ? deltaCached : sample.lastCachedInput;
  if (turnInput !== null) turn.inputTokens = Math.max(turn.inputTokens ?? 0, turnInput);
  if (turnCached !== null && turnCached >= 0) turn.cachedInputTokens = Math.max(turn.cachedInputTokens ?? 0, turnCached);
  const hitRate = computeCacheHitRate(turn.cachedInputTokens, turn.inputTokens) ?? sample.sampleCacheHitRate;
  if (hitRate !== null) turn.cacheHitRate = hitRate;

  const deltaOut =
    sample.totalOutput !== null && typeof turn.startTotalOutputTokens === "number" && sample.totalOutput > turn.startTotalOutputTokens
      ? sample.totalOutput - turn.startTotalOutputTokens
      : null;
  const turnOutput = deltaOut && deltaOut > 0 ? deltaOut : sample.lastOutput && sample.lastOutput > 0 ? sample.lastOutput : null;
  if (turnOutput !== null) {
    turn.outputTokens = Math.max(turn.outputTokens ?? 0, turnOutput);
    const endTs = turn.completedAt ?? sample.sampledAt;
    if (turn.startedAt && endTs && endTs > turn.startedAt) {
      turn.tokensPerSecond = computeTokensPerSecond(turn.outputTokens, endTs - turn.startedAt);
    }
  }
}

function computeCacheHitRate(cached: number | null | undefined, input: number | null | undefined): number | null {
  if (typeof input !== "number" || !Number.isFinite(input) || input <= 0) return null;
  if (typeof cached !== "number" || !Number.isFinite(cached) || cached < 0) return null;
  return Math.round(Math.min(100, (cached / input) * 100) * 10) / 10;
}

function computeTokensPerSecond(output: number | null | undefined, durationMs: number | null | undefined): number | null {
  if (typeof output !== "number" || !Number.isFinite(output) || output <= 0) return null;
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 200) return null;
  const tps = output / (durationMs / 1000);
  return Number.isFinite(tps) && tps > 0 ? Math.round(tps * 10) / 10 : null;
}

export function scanRolloutSnapshot(state: RolloutScanState): LiveSnapshot {
  const ordered = [...state.turns.values()].sort(
    (left, right) => (left.lastEventAt ?? 0) - (right.lastEventAt ?? 0),
  );
  // A tail window can start after task_started, so absence of task_complete is
  // also evidence of an in-flight turn.
  const running =
    state.activeTurnId !== null ||
    (state.lastContentOrdinal > state.lastCompleteOrdinal &&
      state.lastContentOrdinal > -Infinity);
  let latestOutputTurn: LiveTurn | null = null;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const candidate = ordered[i]!;
    if (
      (candidate.outputTokens !== null && candidate.outputTokens > 0) ||
      (candidate.startedAt && candidate.completedAt)
    ) {
      latestOutputTurn = candidate;
      break;
    }
  }
  const latestDurationMs =
    latestOutputTurn?.startedAt && latestOutputTurn.completedAt
      ? Math.max(0, latestOutputTurn.completedAt - latestOutputTurn.startedAt)
      : latestOutputTurn?.startedAt && latestOutputTurn.lastEventAt
        ? Math.max(0, latestOutputTurn.lastEventAt - latestOutputTurn.startedAt)
        : null;
  const latestOutputTokens =
    latestOutputTurn?.outputTokens && latestOutputTurn.outputTokens > 0
      ? latestOutputTurn.outputTokens
      : state.usage?.lastOutputTokens ?? null;
  const latestInputTokens =
    latestOutputTurn?.inputTokens && latestOutputTurn.inputTokens > 0
      ? latestOutputTurn.inputTokens
      : state.usage?.lastInputTokens ?? state.usage?.used ?? null;
  const latestCachedInputTokens =
    latestOutputTurn?.cachedInputTokens !== null && latestOutputTurn?.cachedInputTokens !== undefined
      ? latestOutputTurn.cachedInputTokens
      : state.usage?.lastCachedInputTokens ?? null;
  const latestCacheHitRate =
    latestOutputTurn?.cacheHitRate ??
    computeCacheHitRate(latestCachedInputTokens, latestInputTokens) ??
    state.usage?.cacheHitRate ??
    computeCacheHitRate(state.usage?.cachedInputTokens, state.usage?.inputTokens);
  const latestTps =
    latestOutputTurn?.tokensPerSecond ??
    computeTokensPerSecond(latestOutputTokens, latestDurationMs);

  const hasRichBreakdown =
    latestOutputTokens !== null ||
    latestCachedInputTokens !== null ||
    state.usage?.lastInputTokens !== undefined ||
    state.usage?.inputTokens !== undefined ||
    state.usage?.outputTokens !== undefined;
  const projectedUsage: SessionUsage | null = state.usage
    ? {
        ...state.usage,
        steps: countToolSteps(ordered),
        ...(hasRichBreakdown && latestInputTokens !== null && latestInputTokens > 0
          ? { lastInputTokens: latestInputTokens }
          : {}),
        ...(latestCachedInputTokens !== null && latestCachedInputTokens >= 0
          ? { lastCachedInputTokens: latestCachedInputTokens }
          : {}),
        ...(latestCacheHitRate !== null ? { cacheHitRate: latestCacheHitRate } : {}),
        ...(latestOutputTokens !== null && latestOutputTokens > 0
          ? { lastOutputTokens: latestOutputTokens }
          : {}),
        ...(latestDurationMs !== null && latestDurationMs > 0
          ? { lastDurationMs: latestDurationMs }
          : {}),
        ...(latestTps !== null && latestTps > 0 ? { tokensPerSecond: latestTps } : {}),
        ...(state.model && state.usage.model === undefined ? { model: state.model } : {}),
        ...(state.rateLimits && state.usage.rateLimits === undefined
          ? { rateLimits: state.rateLimits }
          : {}),
      }
    : null;
  return {
    running,
    turnId: state.activeTurnId ?? state.lastTurnId,
    lastEventAt: state.lastEventAt,
    turns: ordered,
    usage: projectedUsage,
  };
}

/** Keep memory proportional to the transcript window the API can request. */
export function trimRolloutTurns(state: RolloutScanState, maxTurns: number): void {
  if (state.turns.size <= maxTurns) return;
  const ordered = [...state.turns.values()].sort(
    (left, right) => (left.lastEventAt ?? 0) - (right.lastEventAt ?? 0),
  );
  for (const turn of ordered) {
    if (state.turns.size <= maxTurns) break;
    if (turn.id === state.activeTurnId || turn.id === state.lastTurnId) continue;
    state.turns.delete(turn.id);
  }
}

/**
 * The desktop app and the CLI append every item to a rollout JSONL file as it
 * happens. Reading the tail is the only fully non-intrusive way to follow a
 * turn that another app-server owns, so it drives live progress.
 */
export function scanRolloutInto(
  state: RolloutScanState,
  text: string,
  hostId: string,
  cwd: string | null,
): void {
  const lines = text.split(/\r?\n/);

  const ensureTurn = (turnId: string): LiveTurn => {
    const existing = state.turns.get(turnId);
    if (existing) return existing;
    const created: LiveTurn = {
      id: turnId,
      running: false,
      status: "completed",
      items: [],
      lastEventAt: null,
      startedAt: null,
      completedAt: null,
      inputTokens: null,
      cachedInputTokens: null,
      cacheHitRate: null,
      outputTokens: null,
      tokensPerSecond: null,
      startTotalInputTokens: null,
      startTotalCachedInputTokens: null,
      startTotalOutputTokens: null,
    };
    state.turns.set(turnId, created);
    return created;
  };

  for (const line of lines) {
    if (!line || line[0] !== "{") continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const timestamp = Date.parse(String(record.timestamp ?? ""));
    const ordinal = Number(record.ordinal);
    if (Number.isFinite(timestamp)) {
      state.lastEventAt = Math.max(state.lastEventAt ?? 0, timestamp);
    }
    const payload = record.payload as Record<string, unknown> | undefined;
    if (!payload) continue;
    if (record.type === "turn_context" || record.type === "session_meta") {
      const detectedModel = extractModelFromRecord(record, payload);
      if (detectedModel) state.model = detectedModel;
      continue;
    }
    if (record.type !== "event_msg" && record.type !== "response_item") continue;
    const payloadType = String(payload.type ?? "");
    const metadata = payload.internal_chat_message_metadata_passthrough as
      | Record<string, unknown>
      | undefined;
    const turnId = String(
      payload.turn_id ??
        metadata?.turn_id ??
        (payload.turn_attribution as Record<string, unknown> | undefined)?.turn_id ??
        "",
    );

    if (payloadType === "turn_context" || payloadType === "session_meta") {
      const detectedModel = extractModelFromRecord(record, payload);
      if (detectedModel) state.model = detectedModel;
      continue;
    }

    if (payloadType === "token_count") {
      const sampledAt = Number.isFinite(timestamp) ? timestamp : null;
      const detectedModel = extractModelFromRecord(record, payload);
      if (detectedModel) state.model = detectedModel;
      const parsedRateLimits = parseCodexRateLimits(payload.rate_limits, sampledAt);
      if (parsedRateLimits) state.rateLimits = parsedRateLimits;

      const info = recordOf(payload.info);
      if (info) {
        const lastUsage = recordOf(info.last_token_usage);
        const totalUsage = recordOf(info.total_token_usage);
        const used = tokenAmount(lastUsage?.input_tokens);
        const lastCachedInputTokens = tokenAmount(lastUsage?.cached_input_tokens);
        const lastOutputTokens = tokenAmount(lastUsage?.output_tokens);
        const inputTokens = tokenAmount(totalUsage?.input_tokens);
        const cachedInputTokens = tokenAmount(totalUsage?.cached_input_tokens);
        const cacheWriteTokens = tokenAmount(totalUsage?.cache_write_input_tokens);
        const outputTokens = tokenAmount(totalUsage?.output_tokens);
        const reasoningTokens = tokenAmount(totalUsage?.reasoning_output_tokens);
        const sampleCacheHitRate =
          computeCacheHitRate(lastCachedInputTokens, used) ??
          computeCacheHitRate(cachedInputTokens, inputTokens);
        const nextUsage: SessionUsage = {
          used,
          peakUsed:
            used === null
              ? state.usage?.peakUsed ?? null
              : Math.max(state.usage?.peakUsed ?? 0, used),
          size: contextWindow(info.model_context_window),
          totalTokens: tokenAmount(totalUsage?.total_tokens),
          steps: 0,
          sampledAt,
        };
        const hasBreakdown =
          inputTokens !== null ||
          cachedInputTokens !== null ||
          lastCachedInputTokens !== null ||
          outputTokens !== null ||
          lastOutputTokens !== null;
        if (inputTokens !== null) nextUsage.inputTokens = inputTokens;
        if (cachedInputTokens !== null) nextUsage.cachedInputTokens = cachedInputTokens;
        if (cacheWriteTokens !== null) nextUsage.cacheWriteTokens = cacheWriteTokens;
        if (outputTokens !== null) nextUsage.outputTokens = outputTokens;
        if (reasoningTokens !== null) nextUsage.reasoningTokens = reasoningTokens;
        if (hasBreakdown && used !== null && used > 0) nextUsage.lastInputTokens = used;
        if (lastCachedInputTokens !== null && lastCachedInputTokens >= 0) {
          nextUsage.lastCachedInputTokens = lastCachedInputTokens;
        }
        if (sampleCacheHitRate !== null) nextUsage.cacheHitRate = sampleCacheHitRate;
        if (lastOutputTokens !== null && lastOutputTokens > 0) {
          nextUsage.lastOutputTokens = lastOutputTokens;
        }
        if (state.model) nextUsage.model = state.model;
        if (state.rateLimits) nextUsage.rateLimits = state.rateLimits;
        state.usage = nextUsage;

        const targetTurnId = turnId || state.activeTurnId || state.lastTurnId;
        const targetTurn = targetTurnId ? state.turns.get(targetTurnId) : undefined;
        if (targetTurn) {
          applyTurnTokenSample(targetTurn, {
            used,
            lastCachedInput: lastCachedInputTokens,
            lastOutput: lastOutputTokens,
            totalInput: inputTokens,
            totalCachedInput: cachedInputTokens,
            totalOutput: outputTokens,
            sampleCacheHitRate,
            sampledAt,
          });
        }
      } else if (parsedRateLimits) {
        if (state.usage) {
          state.usage = {
            ...state.usage,
            rateLimits: parsedRateLimits,
            ...(state.model ? { model: state.model } : {}),
            ...(sampledAt !== null ? { sampledAt } : {}),
          };
        } else {
          state.usage = {
            used: null,
            peakUsed: null,
            size: null,
            totalTokens: null,
            steps: 0,
            sampledAt,
            ...(state.model ? { model: state.model } : {}),
            rateLimits: parsedRateLimits,
          };
        }
      }
      continue;
    }

    if (payloadType === "task_started" && turnId) {
      state.activeTurnId = turnId;
      state.lastTurnId = turnId;
      const turn = ensureTurn(turnId);
      turn.running = true;
      turn.status = "inProgress";
      turn.lastEventAt = timestamp;
      turn.startedAt = Number.isFinite(timestamp) ? timestamp : null;
      if (turn.startTotalInputTokens === null && typeof state.usage?.inputTokens === "number") {
        turn.startTotalInputTokens = state.usage.inputTokens;
      }
      if (
        turn.startTotalCachedInputTokens === null &&
        typeof state.usage?.cachedInputTokens === "number"
      ) {
        turn.startTotalCachedInputTokens = state.usage.cachedInputTokens;
      }
      if (turn.startTotalOutputTokens === null && typeof state.usage?.outputTokens === "number") {
        turn.startTotalOutputTokens = state.usage.outputTokens;
      }
      continue;
    }
    if (payloadType === "task_complete" && turnId) {
      const turn = ensureTurn(turnId);
      turn.running = false;
      turn.status = "completed";
      turn.lastEventAt = timestamp;
      turn.completedAt = Number.isFinite(timestamp) ? timestamp : null;
      if (turn.startedAt && turn.completedAt && turn.outputTokens) {
        turn.tokensPerSecond = computeTokensPerSecond(
          turn.outputTokens,
          turn.completedAt - turn.startedAt,
        );
      }
      if (state.activeTurnId === turnId) state.activeTurnId = null;
      if (Number.isFinite(ordinal)) {
        state.lastCompleteOrdinal = Math.max(state.lastCompleteOrdinal, ordinal);
      }
      continue;
    }
    if (payloadType === "turn_aborted" && turnId) {
      const turn = ensureTurn(turnId);
      for (const item of turn.items) {
        if (!item.tool || item.tool.output) continue;
        if (!item.tool.status || /in[\s_-]?progress|running|pending|wait/i.test(item.tool.status)) {
          item.tool.status = "interrupted";
        }
      }
      turn.running = false;
      turn.status = "interrupted";
      turn.lastEventAt = timestamp;
      turn.completedAt = Number.isFinite(timestamp) ? timestamp : null;
      if (turn.startedAt && turn.completedAt && turn.outputTokens) {
        turn.tokensPerSecond = computeTokensPerSecond(
          turn.outputTokens,
          turn.completedAt - turn.startedAt,
        );
      }
      if (state.activeTurnId === turnId) state.activeTurnId = null;
      if (Number.isFinite(ordinal)) {
        state.lastCompleteOrdinal = Math.max(state.lastCompleteOrdinal, ordinal);
      }
      continue;
    }
    // Assistant commentary is written as a normal response item before the
    // matching item_completed record. Reading it directly makes an in-flight
    // turn visible at message granularity instead of "nothing until it ends".
    if (payloadType === "message") {
      const role = String(payload.role ?? "");
      if (role !== "assistant" && role !== "user") continue;
      if (isHarnessContextItem(payload)) continue;
      const itemTurnId = turnId || state.activeTurnId || state.lastTurnId;
      if (!itemTurnId) continue;
      const turn = ensureTurn(itemTurnId);
      const mapped = mapItem(
        {
          type: role === "assistant" ? "AgentMessage" : "UserMessage",
          id: payload.id,
          content: payload.content,
        },
        hostId,
        cwd,
      );
      const sameUserText =
        /userMessage/i.test(mapped.type) &&
        turn.items.some(
          (entry) =>
            /userMessage/i.test(entry.type) &&
            (entry.text ?? '').trim() === (mapped.text ?? '').trim(),
        );
      if (mapped.id && !sameUserText && !turn.items.some((entry) => entry.id === mapped.id)) {
        turn.items.push(mapped);
        if (turn.items.length > state.maxItems) {
          turn.items.splice(0, turn.items.length - state.maxItems);
        }
        turn.lastEventAt = timestamp;
        if (Number.isFinite(ordinal)) {
          state.lastContentOrdinal = Math.max(state.lastContentOrdinal, ordinal);
        }
      }
      continue;
    }
    // Tool calls and their outputs are response items in the rollout. They are
    // activity, not assistant messages, and must be paired by call_id before
    // the UI sees them.
    if (
      payloadType === "function_call" ||
      payloadType === "function_call_output" ||
      payloadType === "custom_tool_call" ||
      payloadType === "custom_tool_call_output" ||
      payloadType === "web_search_call" ||
      payloadType === "tool_search_call" ||
      payloadType === "tool_search_output"
    ) {
      const itemTurnId = turnId || state.activeTurnId || state.lastTurnId;
      if (!itemTurnId) continue;
      const turn = ensureTurn(itemTurnId);
      const mapped = mapItem(payload, hostId, cwd);
      if (!mapped.id || !isToolItemType(mapped.type)) continue;
      upsertToolItem(turn.items, mapped);
      turn.lastEventAt = timestamp;
      if (Number.isFinite(ordinal)) {
        state.lastContentOrdinal = Math.max(state.lastContentOrdinal, ordinal);
      }
      if (turn.items.length > state.maxItems) {
        turn.items.splice(0, turn.items.length - state.maxItems);
      }
      continue;
    }
    if (payloadType === "item_completed" && payload.item) {
      const item = payload.item as Record<string, unknown>;
      if (isHarnessContextItem(item)) continue;
      const itemTurnId = turnId || state.activeTurnId;
      if (!itemTurnId) continue;
      const turn = ensureTurn(itemTurnId);
      const mapped = mapItem(item, hostId, cwd);
      if (isToolItemType(mapped.type)) {
        upsertToolItem(turn.items, mapped);
        turn.lastEventAt = timestamp;
        if (Number.isFinite(ordinal)) {
          state.lastContentOrdinal = Math.max(state.lastContentOrdinal, ordinal);
        }
        if (turn.items.length > state.maxItems) {
          turn.items.splice(0, turn.items.length - state.maxItems);
        }
        continue;
      }
      if (
        /userMessage/i.test(mapped.type) &&
        turn.items.some(
          (entry) =>
            /userMessage/i.test(entry.type) &&
            (entry.text ?? '').trim() === (mapped.text ?? '').trim(),
        )
      ) {
        continue;
      }
      turn.items.push(mapped);
      turn.lastEventAt = timestamp;
      if (Number.isFinite(ordinal)) {
        state.lastContentOrdinal = Math.max(state.lastContentOrdinal, ordinal);
      }
      if (turn.items.length > state.maxItems) {
        turn.items.splice(0, turn.items.length - state.maxItems);
      }
    }
  }
}

export function scanRollout(text: string, hostId: string, cwd: string | null, maxItems = 400): LiveSnapshot {
  const state = createRolloutScanState(maxItems);
  scanRolloutInto(state, text, hostId, cwd);
  return scanRolloutSnapshot(state);
}
