import fs from "node:fs";
import path from "node:path";
import { localClaudeHome, projectsPath } from "../../claude/shared.js";
import { inferClaudeContextWindow } from "../../claude/usage.js";
import { findLocalPaseoAgentForUnderlying } from "../../sessions/localPaseoSessions.js";
import { isPaseoAgentActivelyRunning } from "../../sessions/paseoMerge.js";
import type { SessionUsage, TranscriptTurn } from "../../sessions/types.js";
import { recordSpeedEvent } from "../../usage/speedTracker.js";

export const CLAUDE_EXTERNAL_ACTIVE_WINDOW_MS = 10_000;
const CLAUDE_RECENT_WRITE_MS = 3_000;
const TAIL_SCAN_BYTES = 32 * 1024;

export interface ParsedClaudeStreamEvent {
  kind: "init" | "delta" | "reasoning_delta" | "assistant" | "result" | "usage" | "other";
  sessionId?: string | null;
  model?: string | null;
  cwd?: string | null;
  text?: string | null;
  thinking?: string | null;
  deltaOutputTokens: number;
  cumulativeOutputTokens?: number | null;
  usage?: SessionUsage | null;
  isError?: boolean;
  errorText?: string | null;
  raw: Record<string, unknown>;
}

function numOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractUsage(
  rawUsage: Record<string, unknown> | null,
  model?: string | null,
  meta?: Record<string, unknown> | null,
): SessionUsage | null {
  if (!rawUsage) return null;
  const inputTokens = numOrZero(rawUsage.input_tokens);
  const cachedInputTokens = numOrZero(rawUsage.cache_read_input_tokens);
  const cacheWriteTokens = numOrZero(rawUsage.cache_creation_input_tokens);
  const outputTokens = numOrZero(rawUsage.output_tokens);
  const totalTokens = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens;
  if (totalTokens <= 0) return null;
  const contextUsed = inputTokens + cachedInputTokens + cacheWriteTokens;
  let explicitWindow =
    numOrZero(meta?.model_context_window ?? meta?.contextWindow ?? meta?.context_window ?? rawUsage.model_context_window ?? rawUsage.contextWindow ?? rawUsage.context_window) || null;
  let autoCompactWindow =
    numOrZero(meta?.autoCompactWindow ?? meta?.auto_compact_window ?? rawUsage.autoCompactWindow ?? rawUsage.auto_compact_window) || null;
  const modelUsageMap = recordOf(meta?.modelUsage ?? meta?.model_usage);
  if (modelUsageMap) {
    for (const slice of Object.values(modelUsageMap)) {
      const rec = recordOf(slice);
      if (!rec) continue;
      if (!explicitWindow) explicitWindow = numOrZero(rec.contextWindow ?? rec.context_window ?? rec.model_context_window) || null;
      if (!autoCompactWindow) autoCompactWindow = numOrZero(rec.autoCompactWindow ?? rec.auto_compact_window) || null;
    }
  }
  return {
    used: contextUsed > 0 ? contextUsed : null,
    peakUsed: contextUsed > 0 ? contextUsed : null,
    size: explicitWindow ?? inferClaudeContextWindow(model),
    ...(autoCompactWindow ? { autoCompactWindow } : {}),
    totalTokens,
    steps: 0,
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    model: model ?? null,
    sampledAt: Date.now(),
  };
}

/**
 * Parses one NDJSON line produced by
 * `claude -p --output-format stream-json --include-partial-messages`.
 */
export function parseClaudeStreamJsonLine(rawLine: string): ParsedClaudeStreamEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  let obj: Record<string, unknown> | null = null;
  try {
    obj = recordOf(JSON.parse(trimmed) as unknown);
  } catch {
    return null;
  }
  if (!obj) return null;

  const type = String(obj.type ?? "").toLowerCase();
  const sessionId = strOrNull(obj.session_id ?? obj.sessionId);

  if (type === "system") {
    return {
      kind: "init",
      sessionId,
      model: strOrNull(obj.model),
      cwd: strOrNull(obj.cwd),
      deltaOutputTokens: 0,
      raw: obj,
    };
  }

  if (type === "stream_event") {
    const inner = recordOf(obj.event);
    const innerType = String(inner?.type ?? "").toLowerCase();
    if (innerType === "content_block_delta") {
      const delta = recordOf(inner?.delta);
      const deltaType = String(delta?.type ?? "").toLowerCase();
      if (deltaType === "text_delta" && typeof delta?.text === "string" && delta.text) {
        return {
          kind: "delta",
          sessionId,
          text: delta.text,
          deltaOutputTokens: Math.max(1, Math.ceil(delta.text.length / 4)),
          raw: obj,
        };
      }
      if (deltaType === "thinking_delta" && typeof delta?.thinking === "string" && delta.thinking) {
        return {
          kind: "reasoning_delta",
          sessionId,
          thinking: delta.thinking,
          deltaOutputTokens: Math.max(1, Math.ceil(delta.thinking.length / 4)),
          raw: obj,
        };
      }
    }
    if (innerType === "message_delta") {
      const usage = recordOf(inner?.usage);
      const out = numOrZero(usage?.output_tokens);
      if (out > 0) {
        return {
          kind: "usage",
          sessionId,
          deltaOutputTokens: 0,
          cumulativeOutputTokens: out,
          raw: obj,
        };
      }
    }
    return { kind: "other", sessionId, deltaOutputTokens: 0, raw: obj };
  }

  if (type === "assistant") {
    const message = recordOf(obj.message);
    const model = strOrNull(message?.model ?? obj.model);
    const content = Array.isArray(message?.content) ? message.content : [];
    const texts: string[] = [];
    const thoughts: string[] = [];
    for (const part of content) {
      const rec = recordOf(part);
      if (!rec) continue;
      if (rec.type === "text" && typeof rec.text === "string") texts.push(rec.text);
      else if (rec.type === "thinking" && typeof rec.thinking === "string") thoughts.push(rec.thinking);
    }
    const usage = extractUsage(recordOf(message?.usage ?? obj.usage), model, obj);
    const joinedText = texts.join("\n").trim() || null;
    const joinedThinking = thoughts.join("\n").trim() || null;
    const deltaEst = joinedText ? Math.max(1, Math.ceil(joinedText.length / 4)) : 0;
    return {
      kind: "assistant",
      sessionId,
      model,
      text: joinedText,
      thinking: joinedThinking,
      deltaOutputTokens: usage?.outputTokens ? 0 : deltaEst,
      cumulativeOutputTokens: usage?.outputTokens ?? null,
      usage,
      raw: obj,
    };
  }

  if (type === "result") {
    const isError = obj.is_error === true || String(obj.subtype ?? "").startsWith("error");
    const resultText = strOrNull(obj.result);
    const usage = extractUsage(recordOf(obj.usage), strOrNull(obj.model), obj);
    return {
      kind: "result",
      sessionId,
      text: isError ? null : resultText,
      deltaOutputTokens: 0,
      cumulativeOutputTokens: usage?.outputTokens ?? null,
      usage,
      isError,
      errorText: isError ? (resultText ?? strOrNull(obj.error) ?? "Claude Code turn failed") : null,
      raw: obj,
    };
  }

  return { kind: "other", sessionId, deltaOutputTokens: 0, raw: obj };
}

export interface LocalClaudeFileInspection {
  exists: boolean;
  filePath: string | null;
  mtimeMs: number | null;
  size: number | null;
  cwd: string | null;
  externalBusy: boolean;
  hasActiveBackgroundSubagents?: boolean;
  reason: "paseo_running" | "transcript_active" | "background_subagent" | null;
}

function findLocalClaudeJsonl(claudeHome: string, rawId: string): { path: string; mtimeMs: number; size: number } | null {
  const root = projectsPath(localClaudeHome(claudeHome));
  const wanted = `${rawId}.jsonl`;
  let projects: fs.Dir;
  try {
    projects = fs.opendirSync(root);
  } catch {
    return null;
  }
  try {
    for (let p = 0; p < 2000; p += 1) {
      const proj = projects.readSync();
      if (!proj) break;
      if (!proj.isDirectory()) continue;
      const candidate = path.join(root, proj.name, wanted);
      try {
        const stat = fs.lstatSync(candidate);
        if (!stat.isSymbolicLink() && stat.isFile()) {
          return { path: candidate, mtimeMs: Math.round(stat.mtimeMs), size: stat.size };
        }
      } catch {
        /* continue */
      }
    }
  } finally {
    projects.closeSync();
  }
  return null;
}

function inspectJsonlTail(filePath: string, size: number): { cwd: string | null; hasOpenTurn: boolean; hasActiveBackgroundSubagents: boolean } {
  let cwd: string | null = null;
  let hasOpenTurn = false;
  const activeBackgroundTasks = new Set<string>();
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const len = Math.min(size, TAIL_SCAN_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      let text = buf.toString("utf8");
      if (size > len) {
        const nl = text.indexOf("\n");
        if (nl >= 0) text = text.slice(nl + 1);
      }
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed[0] !== "{") continue;
        try {
          const obj = recordOf(JSON.parse(trimmed) as unknown);
          if (!obj) continue;
          if (typeof obj.cwd === "string" && obj.cwd.trim()) cwd = obj.cwd.trim();
          const type = String(obj.type ?? "").toLowerCase();
          const subtype = String(obj.subtype ?? "").toLowerCase();
          if (type === "system" && (subtype === "task_started" || subtype === "subagent_started")) {
            const tid = strOrNull(obj.task_id ?? obj.taskId ?? obj.agent_id ?? obj.id);
            if (tid) activeBackgroundTasks.add(tid);
          } else if (
            subtype === "task_notification" ||
            subtype === "task_completed" ||
            subtype === "task_failed" ||
            subtype === "task_stopped" ||
            type === "task_notification"
          ) {
            const tid = strOrNull(obj.task_id ?? obj.taskId ?? obj.tool_use_id ?? obj.agent_id ?? obj.id);
            if (tid) activeBackgroundTasks.delete(tid);
            else if (subtype === "task_completed" || subtype === "task_stopped") activeBackgroundTasks.clear();
          } else if (type === "user" || type === "progress") {
            const msg = recordOf(obj.message);
            const content = Array.isArray(msg?.content) ? msg.content : [];
            for (const part of content) {
              const rec = recordOf(part);
              if (rec?.type === "tool_result") {
                const toolUseId = strOrNull(rec.tool_use_id);
                if (toolUseId && rec.is_error === true) activeBackgroundTasks.delete(toolUseId);
              }
            }
            hasOpenTurn = true;
          } else if (type === "assistant") {
            const msg = recordOf(obj.message);
            const content = Array.isArray(msg?.content) ? msg.content : [];
            let hasToolUse = false;
            for (const part of content) {
              const rec = recordOf(part);
              if (rec?.type === "tool_use") {
                hasToolUse = true;
                const input = recordOf(rec.input);
                if (input?.run_in_background === true) {
                  const tid = strOrNull(rec.id);
                  if (tid) activeBackgroundTasks.add(tid);
                }
              }
            }
            const stopReason = strOrNull(msg?.stop_reason);
            hasOpenTurn =
              hasToolUse ||
              activeBackgroundTasks.size > 0 ||
              (stopReason !== null && stopReason !== "end_turn" && stopReason !== "stop_sequence");
          } else if (type === "result") {
            hasOpenTurn = activeBackgroundTasks.size > 0;
          }
        } catch {
          /* ignore malformed line */
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* ignore */
  }
  return { cwd, hasOpenTurn, hasActiveBackgroundSubagents: activeBackgroundTasks.size > 0 };
}

/**
 * Probes whether a local Claude Code JSONL session is actively occupied by an
 * external process (e.g., Paseo or another terminal) before launching a turn.
 */
export function inspectLocalClaudeSessionOccupancy(options: {
  claudeHome: string;
  rawId: string;
  inHubGrace: boolean;
  paseoDir?: string;
  now?: number;
}): LocalClaudeFileInspection {
  const now = options.now ?? Date.now();
  const paseo = findLocalPaseoAgentForUnderlying("claude-code", options.rawId, {
    paseoDir: options.paseoDir,
    now,
  });
  const file = findLocalClaudeJsonl(options.claudeHome, options.rawId);
  const tail = file
    ? inspectJsonlTail(file.path, file.size)
    : { cwd: null, hasOpenTurn: false, hasActiveBackgroundSubagents: false };

  if (isPaseoAgentActivelyRunning(paseo, null, now)) {
    return {
      exists: Boolean(file),
      filePath: file?.path ?? null,
      mtimeMs: file?.mtimeMs ?? null,
      size: file?.size ?? null,
      cwd: tail.cwd ?? paseo?.cwd ?? null,
      externalBusy: true,
      hasActiveBackgroundSubagents: tail.hasActiveBackgroundSubagents,
      reason: "paseo_running",
    };
  }

  if (file && tail.hasActiveBackgroundSubagents) {
    return {
      exists: true,
      filePath: file.path,
      mtimeMs: file.mtimeMs,
      size: file.size,
      cwd: tail.cwd,
      externalBusy: true,
      hasActiveBackgroundSubagents: true,
      reason: "background_subagent",
    };
  }

  if (file && !options.inHubGrace) {
    const ageMs = Math.max(0, now - file.mtimeMs);
    if (ageMs < CLAUDE_RECENT_WRITE_MS || (ageMs < CLAUDE_EXTERNAL_ACTIVE_WINDOW_MS && tail.hasOpenTurn)) {
      return {
        exists: true,
        filePath: file.path,
        mtimeMs: file.mtimeMs,
        size: file.size,
        cwd: tail.cwd,
        externalBusy: true,
        hasActiveBackgroundSubagents: false,
        reason: "transcript_active",
      };
    }
  }

  return {
    exists: Boolean(file),
    filePath: file?.path ?? null,
    mtimeMs: file?.mtimeMs ?? null,
    size: file?.size ?? null,
    cwd: tail.cwd,
    externalBusy: false,
    hasActiveBackgroundSubagents: false,
    reason: null,
  };
}

export interface ClaudeStreamTurnContext {
  nativeId: string;
  sessionId: string;
  turnId: string;
  userId: string;
  hostId: string;
  hostName: string;
  turnState: TranscriptTurn;
  getModel: () => string | null;
  setModel: (model: string) => void;
  setUsage: (usage: SessionUsage) => void;
  emit: (event: string, data: unknown) => void;
  reportFailure: (message: string, errorCode: string) => void;
  /** Native Claude session ID announced by the `system/init` event. */
  onInit?: (sessionId: string) => void;
}

export function createClaudeStreamLineProcessor(ctx: ClaudeStreamTurnContext): (line: string) => void {
  let assistantText = "";
  let thinkingText = "";
  const upsert = (type: "agentMessage" | "reasoning", text: string): void => {
    const id = `${ctx.turnId}:${type}`;
    const existing = ctx.turnState.items.find((item) => item.id === id);
    if (existing) existing.text = text;
    else ctx.turnState.items.push({ id, type, text, media: [], raw: null });
  };

  return (line: string): void => {
    const parsed = parseClaudeStreamJsonLine(line);
    if (!parsed) return;
    if (parsed.kind === "init" && parsed.sessionId) {
      ctx.onInit?.(parsed.sessionId);
    }
    if (parsed.model) ctx.setModel(parsed.model);
    if (parsed.kind === "delta" && parsed.text) {
      assistantText += parsed.text;
      upsert("agentMessage", assistantText);
      ctx.emit("delta", { threadId: ctx.sessionId, turnId: ctx.turnId, delta: parsed.text });
    } else if (parsed.kind === "reasoning_delta" && parsed.thinking) {
      thinkingText += parsed.thinking;
      upsert("reasoning", thinkingText);
      ctx.emit("patch", { turns: [ctx.turnState] });
    } else if (parsed.kind === "assistant") {
      if (parsed.thinking) {
        thinkingText = parsed.thinking;
        upsert("reasoning", thinkingText);
      }
      if (parsed.text) {
        assistantText = parsed.text;
        upsert("agentMessage", assistantText);
      }
      ctx.emit("patch", { turns: [ctx.turnState] });
    } else if (parsed.kind === "result") {
      if (parsed.isError && parsed.errorText) ctx.reportFailure(parsed.errorText, "claude_result_error");
      else if (parsed.text && !assistantText) {
        assistantText = parsed.text;
        upsert("agentMessage", assistantText);
      }
    }
    if (parsed.usage) {
      ctx.setUsage(parsed.usage);
      ctx.emit("usage", parsed.usage);
    }
    if (parsed.deltaOutputTokens > 0 || (parsed.cumulativeOutputTokens ?? 0) > 0) {
      recordSpeedEvent({
        userId: ctx.userId,
        hostId: ctx.hostId,
        hostName: ctx.hostName,
        provider: "claude-code",
        sessionId: ctx.sessionId,
        model: ctx.getModel(),
        ...(parsed.deltaOutputTokens > 0 ? { deltaOutputTokens: parsed.deltaOutputTokens } : {}),
        ...(parsed.cumulativeOutputTokens ? { cumulativeOutputTokens: parsed.cumulativeOutputTokens } : {}),
        active: true,
      });
    }
  };
}
