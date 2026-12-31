import type { SessionUsage } from "../sessions.js";
import type { UsageModelUsageSlice } from "../usage/types.js";
import { clipped, sanitizeObservedModelName, textOf, timestampOf } from "./shared.js";

export interface ClaudeSessionUsageSummary {
  usage: SessionUsage | null;
  model: string | null;
  models?: string[];
  modelUsage?: UsageModelUsageSlice[];
  turnCount: number;
  startedAt: number | null;
  lastActivityAt: number | null;
  cwd: string | null;
  title: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

interface ClaudeMessageUsageEntry {
  model: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  timestamp: number | null;
}

function nonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Fallback context window size (tokens) for Claude Code models when the CLI
 * stream or transcript does not emit an explicit `model_context_window`.
 */
export function inferClaudeContextWindow(model: string | null | undefined): number {
  const normalized = (model ?? "").trim().toLowerCase();
  if (normalized && /\b1m\b|\[1m\]|-1m\b/i.test(normalized)) return 1_000_000;
  return 200_000;
}

/**
 * ADR 0028 §2.2: Extract deduplicated Claude Code token usage & metadata from
 * JSONL transcript content.
 *
 * Claude Code can emit multiple streaming progress lines with the same
 * `message.id` (or `requestId`). Deduplicating by `message.id` -> `requestId`
 * -> line index ensures only the final snapshot per assistant message is summed.
 */
function positiveIntOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

export function extractClaudeUsageFromText(text: string): ClaudeSessionUsageSummary {
  const byMessageKey = new Map<string, ClaudeMessageUsageEntry>();
  let model: string | null = null;
  let cwd: string | null = null;
  let title: string | null = null;
  let firstUserText: string | null = null;
  let startedAt: number | null = null;
  let lastActivityAt: number | null = null;
  let userTurns = 0;
  let explicitContextWindow: number | null = null;
  let autoCompactWindow: number | null = null;

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || line[0] !== "{") continue;
    let entry: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const entryCwd = nonEmptyString(entry.cwd);
    if (entryCwd) cwd = entryCwd;

    const entryWin = positiveIntOrNull(entry.model_context_window ?? entry.contextWindow ?? entry.context_window);
    if (entryWin !== null) explicitContextWindow = entryWin;
    const entryCompact = positiveIntOrNull(entry.autoCompactWindow ?? entry.auto_compact_window);
    if (entryCompact !== null) autoCompactWindow = entryCompact;
    const modelUsageMap = recordOf(entry.modelUsage ?? entry.model_usage);
    if (modelUsageMap) {
      for (const slice of Object.values(modelUsageMap)) {
        const rec = recordOf(slice);
        if (!rec) continue;
        const win = positiveIntOrNull(rec.contextWindow ?? rec.context_window ?? rec.model_context_window);
        if (win !== null) explicitContextWindow = win;
        const compact = positiveIntOrNull(rec.autoCompactWindow ?? rec.auto_compact_window);
        if (compact !== null) autoCompactWindow = compact;
      }
    }

    for (const candidate of [entry.customTitle, entry.slug, entry.title, entry.summary]) {
      const candidateStr = nonEmptyString(candidate);
      if (candidateStr) {
        title = clipped(candidateStr, 120);
        break;
      }
    }

    const stamp = timestampOf(entry.timestamp ?? entry.createdAt ?? entry.created_at);
    if (stamp !== null) {
      startedAt = startedAt === null ? stamp : Math.min(startedAt, stamp);
      lastActivityAt = lastActivityAt === null ? stamp : Math.max(lastActivityAt, stamp);
    }

    const message = recordOf(entry.message);
    const role = String(message?.role ?? entry.type ?? "").toLowerCase();

    if (role === "user" && entry.isMeta !== true) {
      const body = clipped(textOf(message?.content ?? entry.content), 240);
      if (body) {
        userTurns += 1;
        if (!firstUserText) firstUserText = body;
      }
      continue;
    }

    if (role !== "assistant") continue;

    const entryModel = sanitizeObservedModelName(message?.model ?? entry.model);
    if (entryModel) model = entryModel;

    const rawUsage = recordOf(message?.usage ?? entry.usage);
    if (!rawUsage) continue;
    const usageWin = positiveIntOrNull(rawUsage.model_context_window ?? rawUsage.contextWindow ?? rawUsage.context_window);
    if (usageWin !== null) explicitContextWindow = usageWin;
    const usageCompact = positiveIntOrNull(rawUsage.autoCompactWindow ?? rawUsage.auto_compact_window);
    if (usageCompact !== null) autoCompactWindow = usageCompact;

    const inputTokens = nonNegativeInt(rawUsage.input_tokens);
    const cacheWriteTokens = nonNegativeInt(rawUsage.cache_creation_input_tokens);
    const cachedInputTokens = nonNegativeInt(rawUsage.cache_read_input_tokens);
    const outputTokens = nonNegativeInt(rawUsage.output_tokens);

    const msgId = nonEmptyString(message?.id);
    const reqId = nonEmptyString(entry.requestId ?? entry.request_id);
    const key = msgId ? `msg:${msgId}` : reqId ? `req:${reqId}` : `line:${i}`;
    const prevEntry = byMessageKey.get(key);

    byMessageKey.set(key, {
      model: entryModel ?? prevEntry?.model ?? model,
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
      timestamp: stamp,
    });
  }

  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let latestContextUsed: number | null = null;
  let latestCachedInput: number | null = null;
  let latestOutputTokens: number | null = null;
  let peakUsed: number | null = null;
  let latestSampledAt: number | null = null;
  const byModel = new Map<string, UsageModelUsageSlice>();
  const observedModels = new Set<string>();

  for (const item of byMessageKey.values()) {
    inputTokens += item.inputTokens;
    cachedInputTokens += item.cachedInputTokens;
    cacheWriteTokens += item.cacheWriteTokens;
    outputTokens += item.outputTokens;
    const itemTotal =
      item.inputTokens + item.cachedInputTokens + item.cacheWriteTokens + item.outputTokens;
    if (itemTotal > 0) {
      const sliceModel = item.model ?? model ?? "unknown";
      if (sliceModel !== "unknown") observedModels.add(sliceModel);
      let slice = byModel.get(sliceModel);
      if (!slice) {
        slice = { model: sliceModel, turnCount: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
        byModel.set(sliceModel, slice);
      }
      slice.turnCount += 1;
      slice.inputTokens += item.inputTokens;
      slice.cachedInputTokens += item.cachedInputTokens;
      slice.cacheWriteTokens += item.cacheWriteTokens;
      slice.outputTokens += item.outputTokens;
      slice.totalTokens += itemTotal;
    }
    const contextUsed = item.inputTokens + item.cachedInputTokens + item.cacheWriteTokens;
    latestContextUsed = contextUsed;
    latestCachedInput = item.cachedInputTokens;
    if (item.outputTokens > 0) latestOutputTokens = item.outputTokens;
    peakUsed = peakUsed === null ? contextUsed : Math.max(peakUsed, contextUsed);
    if (item.timestamp !== null) {
      latestSampledAt =
        latestSampledAt === null ? item.timestamp : Math.max(latestSampledAt, item.timestamp);
    }
  }

  const rawSlices = [...byModel.values()].sort(
    (a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model),
  );
  const modelUsage = rawSlices.some((s) => s.model !== "unknown") ? rawSlices : [];
  const dominantModel = modelUsage.find((s) => s.model !== "unknown")?.model ?? model;
  model = dominantModel;

  const totalInput = inputTokens + cachedInputTokens + cacheWriteTokens;
  const cacheHitRate =
    latestContextUsed && latestContextUsed > 0 && latestCachedInput !== null
      ? Math.min(100, Math.round((latestCachedInput / latestContextUsed) * 1000) / 10)
      : totalInput > 0
        ? Math.min(100, Math.round((cachedInputTokens / totalInput) * 1000) / 10)
        : null;
  const totalTokens = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens;
  const hasUsage = byMessageKey.size > 0;
  const turnCount = Math.max(userTurns, byMessageKey.size);

  const usage: SessionUsage | null = hasUsage
    ? {
        used: latestContextUsed,
        peakUsed,
        size: explicitContextWindow ?? inferClaudeContextWindow(model),
        ...(autoCompactWindow !== null ? { autoCompactWindow } : {}),
        totalTokens,
        steps: 0,
        sampledAt: latestSampledAt ?? lastActivityAt,
        inputTokens,
        cachedInputTokens,
        cacheWriteTokens,
        outputTokens,
        reasoningTokens: 0,
        ...(latestContextUsed && latestContextUsed > 0
          ? { lastInputTokens: latestContextUsed }
          : {}),
        ...(latestCachedInput !== null ? { lastCachedInputTokens: latestCachedInput } : {}),
        ...(cacheHitRate !== null ? { cacheHitRate } : {}),
        ...(latestOutputTokens !== null ? { lastOutputTokens: latestOutputTokens } : {}),
        ...(model ? { model } : {}),
      }
    : null;

  return {
    usage,
    model,
    models: [...observedModels],
    modelUsage,
    turnCount,
    startedAt,
    lastActivityAt,
    cwd,
    title: title || firstUserText || null,
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens: 0,
    totalTokens,
  };
}
