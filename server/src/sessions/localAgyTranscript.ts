import fs from "node:fs";
import path from "node:path";
import { extractCleanSessionTitleText, stripInternalXmlWrappers } from "./titleSanitize.js";
import { sanitizeUsageText } from "../usage/pricing.js";
import {
  type AgySummaryDbRow,
  attachLocalToolOutput,
  boundLocalText,
  buildLocalToolItem,
  isWithinRootPath,
  MAX_AGY_FULL_TRANSCRIPT_BYTES,
  MAX_LOCAL_TEXT_CHARS,
  nonEmptyStr,
  nonNegInt,
  parseEpochMs,
  readJsonlLinesBounded,
  recordOf,
  unwrapToolArgs,
} from "./localSessionUtils.js";
import { TOOL_OUTPUT_LIMIT } from "./toolItems.js";
import { imageMediaRefFromBase64, parseDataImageUrl } from "./imagePayload.js";
import type {
  MediaRef,
  SessionReadResult,
  SessionUsage,
  TranscriptItem,
  TranscriptTurn,
} from "./types.js";
import {
  evaluateLocalAgyRuntimeActivity,
  LOCAL_AGY_SOURCE,
  type LocalAgySessionSummary,
  type LocalAgyTokenUsage,
  type ResolvedTranscriptFile,
} from "./localAgySessions.js";

const MAX_TITLE_CHARS = 100;
const MAX_PREVIEW_CHARS = 180;

/**
 * Fallback context window size (tokens) for AGY conversations when the local
 * transcript does not record an explicit `model_context_window`.
 */
export function inferAgyContextWindow(model: string | null | undefined): number {
  const normalized = (model ?? "").trim().toLowerCase();
  if (normalized.includes("gemini")) return 1_000_000;
  if (normalized.includes("claude")) {
    return /\b1m\b|\[1m\]|-1m\b/i.test(normalized) ? 1_000_000 : 200_000;
  }
  if (normalized.includes("gpt-4.1")) return 1_047_576;
  if (normalized.includes("gpt-5")) return 272_000;
  if (/(?:^|[/:])(?:o3|o4-mini)(?:[-/:]|$)/.test(normalized)) return 200_000;
  if (normalized.includes("deepseek")) return 128_000;
  return 200_000;
}

export { MAX_AGY_FULL_TRANSCRIPT_BYTES };
export const MAX_AGY_MESSAGE_CHARS = Math.max(MAX_LOCAL_TEXT_CHARS, 256 * 1024);
export const AGY_TRANSCRIPT_FILENAMES = ["transcript_full.jsonl", "transcript.jsonl"] as const;
const AGY_COMPACT_FIRST_FILENAMES = ["transcript.jsonl", "transcript_full.jsonl"] as const;

export interface AgyTranscriptCandidate {
  filePath: string;
  mtimeMs: number;
  size: number;
  variant: "full" | "compact";
}

function probeAgyTranscriptCandidate(
  logsDir: string,
  brainRootReal: string,
  fileName: (typeof AGY_TRANSCRIPT_FILENAMES)[number],
): AgyTranscriptCandidate | null {
  const candidatePath = path.join(logsDir, fileName);
  try {
    const fileStat = fs.lstatSync(candidatePath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
    const realFile = fs.realpathSync(candidatePath);
    if (!isWithinRootPath(brainRootReal, realFile)) return null;
    return {
      filePath: realFile,
      mtimeMs: Math.round(fileStat.mtimeMs),
      size: fileStat.size,
      variant: fileName === "transcript_full.jsonl" ? "full" : "compact",
    };
  } catch {
    return null;
  }
}

/**
 * Resolves the transcript JSONL file inside `<conv>/.system_generated/logs/`.
 * Prefers complete `transcript_full.jsonl` by default to avoid `<truncated ... bytes>`
 * mid-table corruption, falling back to `transcript.jsonl` when absent or empty.
 */
export function resolveAgyTranscriptCandidate(
  logsDir: string,
  brainRootReal: string,
  options: { preferFull?: boolean } = {},
): AgyTranscriptCandidate | null {
  const order = options.preferFull === false ? AGY_COMPACT_FIRST_FILENAMES : AGY_TRANSCRIPT_FILENAMES;
  let emptyFallback: AgyTranscriptCandidate | null = null;
  for (const fileName of order) {
    const candidate = probeAgyTranscriptCandidate(logsDir, brainRootReal, fileName);
    if (!candidate) continue;
    if (candidate.size > 0) return candidate;
    if (!emptyFallback) emptyFallback = candidate;
  }
  return emptyFallback;
}

/**
 * Streams an AGY transcript JSONL file line-by-line with bounded memory
 * (capped at 24 MiB by default so large `transcript_full.jsonl` files never stall).
 */
export function readAgyTranscriptLinesBounded(
  filePath: string,
  fileSize: number,
  onLine: (line: string) => void,
  maxBytes = MAX_AGY_FULL_TRANSCRIPT_BYTES,
): void {
  readJsonlLinesBounded(filePath, fileSize, maxBytes, onLine);
}

function normalizeAgyNewlines(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

function extractAgyMessageText(raw: unknown): string | null {
  if (typeof raw === "string") {
    const normalized = normalizeAgyNewlines(raw);
    return normalized.trim().length > 0 ? normalized.trim() : null;
  }
  if (Array.isArray(raw)) {
    const chunks: string[] = [];
    for (const part of raw) {
      if (typeof part === "string") {
        if (part.trim()) chunks.push(normalizeAgyNewlines(part));
        continue;
      }
      const rec = recordOf(part);
      const partText = typeof rec?.text === "string"
        ? rec.text
        : typeof rec?.content === "string"
          ? rec.content
          : null;
      if (partText && partText.trim()) chunks.push(normalizeAgyNewlines(partText));
    }
    const joined = chunks.join("\n").trim();
    return joined.length > 0 ? joined : null;
  }
  return null;
}

function mediaRefFromRecord(record: Record<string, unknown>, fallbackName: string): MediaRef | null {
  const inline =
    record.inline_data && typeof record.inline_data === "object"
      ? (record.inline_data as Record<string, unknown>)
      : record.inlineData && typeof record.inlineData === "object"
        ? (record.inlineData as Record<string, unknown>)
        : null;
  const mimeRaw =
    record.mimeType ?? record.mime_type ?? record.mime ?? inline?.mime_type ?? inline?.mimeType;
  const mime = typeof mimeRaw === "string" ? mimeRaw.toLowerCase() : "";
  const dataRaw =
    typeof inline?.data === "string"
      ? inline.data
      : typeof record.inline_data === "string"
        ? record.inline_data
        : record.data ?? record.base64 ?? record.contentBase64;
  const data = typeof dataRaw === "string" ? dataRaw : "";
  const nameRaw = record.name ?? record.filename ?? record.display_name;
  const name = typeof nameRaw === "string" && nameRaw.trim() ? nameRaw.trim() : fallbackName;
  if (mime && data) return imageMediaRefFromBase64(mime, data, name);
  const url = typeof record.url === "string" ? record.url.trim() : "";
  if (url.startsWith("data:image/")) {
    const parsed = parseDataImageUrl(url);
    if (parsed) return imageMediaRefFromBase64(parsed.mime, parsed.base64, name);
  }
  return null;
}

function extractAgyMediaRefs(obj: Record<string, unknown>): MediaRef[] {
  const refs: MediaRef[] = [];
  const seen = new Set<string>();
  const push = (ref: MediaRef | null): void => {
    if (!ref || seen.has(ref.url) || refs.length >= 8) return;
    seen.add(ref.url);
    refs.push(ref);
  };
  const visit = (value: unknown, depth = 0): void => {
    if (depth > 4 || value == null) return;
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1);
      return;
    }
    if (typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type.toLowerCase() : "";
    const mime =
      typeof (record.mimeType ?? record.mime_type ?? record.mime) === "string"
        ? String(record.mimeType ?? record.mime_type ?? record.mime).toLowerCase()
        : "";
    if (type === "image" || mime.startsWith("image/") || record.url || record.inline_data || record.inlineData) {
      push(mediaRefFromRecord(record, `image-${refs.length + 1}`));
    }
    for (const key of ["media", "attachments", "content", "parts"]) {
      if (record[key] !== undefined) visit(record[key], depth + 1);
    }
  };
  for (const key of ["media", "attachments", "content", "parts"]) {
    if (obj[key] !== undefined) visit(obj[key]);
  }
  return refs;
}

export const SWARM_ASSIGNMENT_RE = /\brecorded on the board as #\d+ for @([a-z0-9][a-z0-9_-]{0,31})\b/i;
const AGY_SUBAGENT_MESSAGE_RE = /\[Message\]\s+timestamp=\S+\s+sender=\S+\s+priority=\S+\s+content=/i;
const AGY_SUBAGENT_REMINDER_RE = /<subagent_reminder\b/i;
const AGY_SUBAGENT_PROSE_RE = /\bYou are running as a subagent\b/i;
const AGY_MESSAGE_HEADER_RE = /^\[Message\]\s+timestamp=\S+(?:\s+sender=\S+)?(?:\s+priority=\S+)?\s+content=/i;
const ACTIVE_WORKSPACE_RE = /Active Workspaces:\s*\r?\n\s*-\s*([^\r\n]+)/i;
const CMD_WORKING_DIR_RE = /Command Working Directory:\s*([^\r\n]+)/i;
const WIN_PROJECT_PATH_RE =
  /([A-Za-z]:\\(?:Projects|ldl|Users\\[^\\]+\\(?:Projects|workspace|work|dev|src))\\[^\\"'`<>|\r\n]+)/i;

export function detectAgySubagentMarker(content: string): boolean {
  if (!content) return false;
  return (
    AGY_SUBAGENT_MESSAGE_RE.test(content) ||
    AGY_SUBAGENT_REMINDER_RE.test(content) ||
    AGY_SUBAGENT_PROSE_RE.test(content) ||
    SWARM_ASSIGNMENT_RE.test(content)
  );
}

export function extractAgySystemMessageBody(raw: string): string {
  if (!raw) return "";
  const lower = raw.toLowerCase();
  const openTag = "<system_message>";
  const closeTag = "</system_message>";
  const lastOpen = lower.lastIndexOf(openTag);
  if (lastOpen < 0) return "";
  const bodyStart = lastOpen + openTag.length;
  const closeIdx = lower.indexOf(closeTag, bodyStart);
  const slice = closeIdx >= 0 ? raw.slice(bodyStart, closeIdx) : raw.slice(bodyStart);
  return slice.trim().replace(AGY_MESSAGE_HEADER_RE, "").trim();
}

export function recoverAgyUserText(raw: string): string {
  const cleaned = cleanAgyUserText(raw);
  if (cleaned) return cleaned;
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const lastGt = trimmed.lastIndexOf(">");
  if (lastGt >= 0 && lastGt < trimmed.length - 1) {
    const after = trimmed.slice(lastGt + 1).trim();
    if (after) return boundLocalText(after, MAX_AGY_MESSAGE_CHARS).text;
  }
  const stripped = trimmed.replace(/<[^>]{0,120}>/g, " ").replace(/\s+/g, " ").trim();
  return stripped ? boundLocalText(stripped, 4000).text : "";
}

export function cleanAgyUserText(raw: string): string {
  return stripInternalXmlWrappers(raw);
}

export function extractAgyTitleFromText(raw: string): string | null {
  const line = extractCleanSessionTitleText(raw);
  if (!line) return null;
  const safe = sanitizeUsageText(line, MAX_TITLE_CHARS);
  return safe && safe !== "[REDACTED]" && safe !== "[path-redacted]" ? safe : null;
}

export function extractAgyCwdFromText(text: string): string | null {
  const match = text.match(ACTIVE_WORKSPACE_RE) ?? text.match(CMD_WORKING_DIR_RE) ?? text.match(WIN_PROJECT_PATH_RE);
  return match?.[1]?.trim() || null;
}

export function isAgyStepOpenTurn(obj: Record<string, unknown>, source: string, type: string): boolean {
  const status = typeof obj.status === "string" ? obj.status : "";
  if (/active|running|pending|in_?progress/i.test(status)) return true;
  if (source === "USER_EXPLICIT" || source === "USER" || type === "USER_INPUT") return true;
  if (type === "PLANNER_RESPONSE") {
    const hasToolCalls = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
    const hasAnswer = Boolean(nonEmptyStr(obj.content ?? obj.response));
    return hasToolCalls || !hasAnswer;
  }
  if (type === "GENERIC" && source === "MODEL") return true;
  return false;
}

function buildAgyToolItem(stepIndex: number, callIndex: number, rawCall: Record<string, unknown>): TranscriptItem {
  const name = nonEmptyStr(rawCall.name) ?? "tool";
  const args = unwrapToolArgs(rawCall.args ?? rawCall.arguments);
  const command = nonEmptyStr(args?.CommandLine ?? args?.command ?? args?.cmd);
  const cwd = nonEmptyStr(args?.Cwd ?? args?.cwd);
  const callId = nonEmptyStr(rawCall.id ?? rawCall.call_id) ?? `agy-call-${stepIndex}-${callIndex}`;
  return buildLocalToolItem(`agy-${stepIndex}-tc-${callIndex}`, name, callId, args, command, cwd, name === "run_command" && Boolean(command), rawCall);
}

export interface LocalAgyTranscriptState {
  conversationId: string;
  dbMeta: AgySummaryDbRow | undefined;
  explicitTitle: string | null;
  userTitle: string | null;
  swarmLabel: string | null;
  hasSubagentEnvelope: boolean;
  preview: string;
  cwd: string | null;
  model: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  numSteps: number;
  userTurns: number;
  modelTurns: number;
  hasOpenTurn: boolean;
  turns: TranscriptTurn[];
  currentTurn: TranscriptTurn | null;
  pendingTools: TranscriptItem[];
  toolSteps: number;
  lastTurnInput: number | null;
  peakInput: number | null;
  lastStepTimestamp: number | null;
  lineSeq: number;
  tokenUsage: LocalAgyTokenUsage;
}

export function createLocalAgyTranscriptState(
  conversationId: string,
  dbMeta?: AgySummaryDbRow,
): LocalAgyTranscriptState {
  return {
    conversationId,
    dbMeta,
    explicitTitle: null,
    userTitle: null,
    swarmLabel: null,
    hasSubagentEnvelope: false,
    preview: "",
    cwd: dbMeta?.cwd ?? null,
    model: null,
    createdAt: null,
    updatedAt: null,
    numSteps: 0,
    userTurns: 0,
    modelTurns: 0,
    hasOpenTurn: false,
    turns: [],
    currentTurn: null,
    pendingTools: [],
    toolSteps: 0,
    lastTurnInput: null,
    peakInput: null,
    lastStepTimestamp: null,
    lineSeq: 0,
    tokenUsage: {
      inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, reasoningTokens: 0, totalTokens: 0,
    },
  };
}

export function applyLocalAgyTranscriptLine(
  state: LocalAgyTranscriptState,
  rawLine: string,
): { touchedTurnId: string | null; parsed: boolean } {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed[0] !== "{") return { touchedTurnId: null, parsed: false };
  let obj: Record<string, unknown> | null = null;
  try { obj = recordOf(JSON.parse(trimmed) as unknown); } catch { return { touchedTurnId: null, parsed: false }; }
  if (!obj) return { touchedTurnId: null, parsed: false };

  const stepIndex = typeof obj.step_index === "number" ? obj.step_index : state.lineSeq;
  state.lineSeq += 1;
  state.numSteps += 1;

  const ts = parseEpochMs(obj.created_at ?? obj.timestamp);
  if (ts !== null) {
    state.createdAt = state.createdAt === null ? ts : Math.min(state.createdAt, ts);
    state.updatedAt = state.updatedAt === null ? ts : Math.max(state.updatedAt, ts);
  }
  if (!state.cwd) {
    state.cwd = nonEmptyStr(obj.cwd ?? obj.workspace ?? obj.project_path) ??
      (typeof obj.content === "string" ? extractAgyCwdFromText(obj.content) : null);
  }
  if (!state.cwd && Array.isArray(obj.tool_calls)) {
    for (const tc of obj.tool_calls) {
      const args = unwrapToolArgs(recordOf(tc)?.args);
      const candidate = nonEmptyStr(args?.Path ?? args?.CommandLine ?? args?.Cwd);
      if (candidate) { state.cwd = extractAgyCwdFromText(candidate); if (state.cwd) break; }
    }
  }
  const rowModel = nonEmptyStr(obj.model ?? obj.model_name);
  if (rowModel && !["unknown", "null", "none"].includes(rowModel.toLowerCase())) state.model = rowModel.slice(0, 128);
  const inTok = nonNegInt(obj.input_tokens ?? obj.inputTokens);
  const cacheRead = nonNegInt(obj.cache_read_tokens ?? obj.cached_input_tokens);
  const cacheWrite = nonNegInt(obj.cache_write_tokens ?? obj.cache_creation_input_tokens);
  const outTok = nonNegInt(obj.output_tokens ?? obj.outputTokens);
  const reasonTok = nonNegInt(obj.reasoning_tokens ?? obj.reasoning_output_tokens);
  const directTotal = nonNegInt(obj.total_tokens ?? obj.totalTokens);
  if (inTok || cacheRead || cacheWrite || outTok || directTotal) {
    state.tokenUsage.inputTokens += inTok;
    state.tokenUsage.cachedInputTokens += cacheRead;
    state.tokenUsage.cacheWriteTokens += cacheWrite;
    state.tokenUsage.outputTokens += outTok;
    state.tokenUsage.reasoningTokens += reasonTok;
    state.tokenUsage.totalTokens += Math.max(directTotal, inTok + cacheRead + cacheWrite + outTok);
  }

  const source = typeof obj.source === "string" ? obj.source.toUpperCase() : "";
  const type = typeof obj.type === "string" ? obj.type.toUpperCase() : "";
  state.hasOpenTurn = isAgyStepOpenTurn(obj, source, type);
  if (!state.explicitTitle && typeof obj.title === "string") state.explicitTitle = extractAgyTitleFromText(obj.title);

  const ensureTurn = (): TranscriptTurn => {
    if (state.currentTurn) return state.currentTurn;
    state.currentTurn = {
      id: `agy-turn-${state.turns.length + 1}-${stepIndex}`,
      status: "completed", startedAt: ts, completedAt: ts, durationMs: null, items: [], error: null,
    };
    state.turns.push(state.currentTurn);
    return state.currentTurn;
  };

  if (source === "USER_EXPLICIT" || source === "USER" || type === "USER_INPUT") {
    state.userTurns += 1;
    const rawUser = extractAgyMessageText(obj.content);
    const text = rawUser ? recoverAgyUserText(rawUser) : "";
    const media = extractAgyMediaRefs(obj);
    if (rawUser) {
      if (!state.userTitle) state.userTitle = extractAgyTitleFromText(rawUser);
      if (!state.preview) state.preview = (cleanAgyUserText(rawUser) || text).slice(0, MAX_PREVIEW_CHARS);
    }
    if (!text && media.length === 0) return { touchedTurnId: null, parsed: true };
    if (state.currentTurn && state.currentTurn.status === "running") state.currentTurn.status = "completed";
    state.pendingTools = [];
    state.currentTurn = {
      id: `agy-turn-${state.turns.length + 1}-${stepIndex}`,
      status: "completed", startedAt: ts, completedAt: ts, durationMs: null, error: null,
      items: [
        {
          id: `agy-${stepIndex}-user`,
          type: "userMessage",
          text: text ? boundLocalText(text, MAX_AGY_MESSAGE_CHARS).text : null,
          media,
          raw: { id: `agy-${stepIndex}-user`, type: "userMessage", text },
        },
      ],
    };
    if (ts !== null) state.lastStepTimestamp = ts;
    state.turns.push(state.currentTurn);
    return { touchedTurnId: state.currentTurn.id, parsed: true };
  }

  if ((source === "SYSTEM" || type === "SYSTEM_MESSAGE") && typeof obj.content === "string") {
    if (!state.swarmLabel) {
      const m = obj.content.match(SWARM_ASSIGNMENT_RE);
      if (m?.[1]) state.swarmLabel = `AGY swarm · @${m[1].toLowerCase()}`;
    }
    if (!state.hasSubagentEnvelope && detectAgySubagentMarker(obj.content)) {
      state.hasSubagentEnvelope = true;
    }
    if (type === "SYSTEM_MESSAGE" && state.turns.length === 0) {
      const body = extractAgySystemMessageBody(obj.content);
      if (body && !/\[swarm\] new board message #\d+$/i.test(body)) {
        const turn = ensureTurn();
        turn.items.push({ id: `agy-${stepIndex}-sys`, type: "userMessage", text: boundLocalText(body, MAX_LOCAL_TEXT_CHARS).text, media: [], raw: { id: `agy-${stepIndex}-sys`, type: "userMessage", text: body } });
        if (ts !== null) state.lastStepTimestamp = ts;
        return { touchedTurnId: turn.id, parsed: true };
      }
    }
    return { touchedTurnId: null, parsed: true };
  }

  if (type === "PLANNER_RESPONSE") {
    state.modelTurns += 1;
    const turn = ensureTurn();
    if (ts !== null) {
      if (turn.startedAt === null) turn.startedAt = ts;
      turn.completedAt = ts;
      turn.durationMs = turn.startedAt !== null ? Math.max(0, ts - turn.startedAt) : null;
    }
    const explicitOutputMs = nonNegInt(
      obj.output_duration_ms ?? obj.generation_duration_ms ?? obj.duration_ms ?? obj.durationMs,
    );
    const derivedOutputMs =
      explicitOutputMs > 0
        ? explicitOutputMs
        : state.lastStepTimestamp !== null && ts !== null && ts > state.lastStepTimestamp
          ? ts - state.lastStepTimestamp
          : null;
    if (ts !== null) state.lastStepTimestamp = ts;
    const stepContext = inTok + cacheRead;
    if (stepContext > 0) {
      state.lastTurnInput = stepContext;
      state.peakInput = state.peakInput === null ? stepContext : Math.max(state.peakInput, stepContext);
    }
    if (stepContext > 0 || outTok > 0) {
      // Populate per-turn/step metrics (never cumulative session totals).
      if (stepContext > 0) {
        turn.inputTokens = stepContext;
        turn.cachedInputTokens = cacheRead;
        turn.cacheHitRate = Math.round(Math.min(100, (cacheRead / stepContext) * 100) * 10) / 10;
      }
      if (outTok > 0) {
        turn.outputTokens = outTok;
        if (derivedOutputMs !== null && derivedOutputMs > 0) {
          turn.outputDurationMs = derivedOutputMs;
          if (derivedOutputMs >= 200) {
            turn.tokensPerSecond = Math.round((outTok / (derivedOutputMs / 1000)) * 10) / 10;
          }
        }
      } else if (derivedOutputMs !== null && derivedOutputMs > 0 && turn.outputDurationMs == null) {
        turn.outputDurationMs = derivedOutputMs;
      }
    } else if (derivedOutputMs !== null && derivedOutputMs > 0 && turn.outputDurationMs == null) {
      turn.outputDurationMs = derivedOutputMs;
    }
    const thinking = extractAgyMessageText(obj.thinking);
    if (thinking) {
      turn.items.push({ id: `agy-${stepIndex}-reasoning`, type: "reasoning", text: boundLocalText(thinking, MAX_AGY_MESSAGE_CHARS).text, media: [], raw: { id: `agy-${stepIndex}-reasoning`, type: "reasoning", text: thinking } });
    }
    state.pendingTools = [];
    if (Array.isArray(obj.tool_calls)) {
      for (let i = 0; i < obj.tool_calls.length; i += 1) {
        const rec = recordOf(obj.tool_calls[i]);
        if (!rec) continue;
        const toolItem = buildAgyToolItem(stepIndex, i, rec);
        turn.items.push(toolItem);
        state.pendingTools.push(toolItem);
        state.toolSteps += 1;
      }
    }
    const answer = extractAgyMessageText(obj.content ?? obj.response);
    if (answer) {
      if (!state.preview) state.preview = answer.slice(0, MAX_PREVIEW_CHARS);
      turn.items.push({ id: `agy-${stepIndex}-agent`, type: "agentMessage", text: boundLocalText(answer, MAX_AGY_MESSAGE_CHARS).text, media: [], raw: { id: `agy-${stepIndex}-agent`, type: "agentMessage", text: answer } });
    }
    return { touchedTurnId: turn.id, parsed: true };
  }

  if (type === "GENERIC" && source === "MODEL") {
    if (ts !== null) state.lastStepTimestamp = ts;
    const content = nonEmptyStr(obj.content);
    if (!content) return { touchedTurnId: null, parsed: true };
    const target = state.pendingTools.shift();
    if (target) {
      attachLocalToolOutput(target, content);
      return { touchedTurnId: state.currentTurn?.id ?? null, parsed: true };
    }
    const bounded = boundLocalText(content, TOOL_OUTPUT_LIMIT);
    const turn = ensureTurn();
    turn.items.push({
      id: `agy-${stepIndex}-out`, type: "functionCallOutput", text: "Tool output", media: [], raw: obj,
      tool: { type: "functionCallOutput", name: "tool_output", namespace: null, callId: `agy-out-${stepIndex}`, status: "completed", arguments: null, argumentsText: null, command: null, cwd: null, exitCode: null, durationMs: null, output: bounded.text, stdout: bounded.text, stderr: null, error: null, tools: null, truncated: bounded.truncated },
    });
    return { touchedTurnId: turn.id, parsed: true };
  }

  if (type === "ERROR_MESSAGE") {
    if (ts !== null) state.lastStepTimestamp = ts;
    const turn = ensureTurn();
    const errText = nonEmptyStr(obj.content ?? obj.error) ?? "AGY error";
    turn.status = "error";
    turn.error = errText.slice(0, 500);
    turn.items.push({ id: `agy-${stepIndex}-err`, type: "error", text: errText.slice(0, 2000), media: [], raw: obj });
    return { touchedTurnId: turn.id, parsed: true };
  }

  return { touchedTurnId: null, parsed: true };
}

export function buildLocalAgyReadResult(
  state: LocalAgyTranscriptState,
  file: Pick<ResolvedTranscriptFile, "mtimeMs" | "size">,
  options: {
    turns?: number;
    lastExternalGrowthAt?: number | null;
    lastGrowthAt?: number | null;
    paseoDir?: string;
    now?: number;
    truncated?: boolean;
    headTitle?: string | null;
  } = {},
): SessionReadResult & { session: LocalAgySessionSummary } {
  const activity = evaluateLocalAgyRuntimeActivity({
    conversationId: state.conversationId,
    fileMtimeMs: file.mtimeMs,
    hasOpenTurn: state.hasOpenTurn,
    lastExternalGrowthAt: options.lastExternalGrowthAt,
    lastGrowthAt: options.lastGrowthAt,
    paseoDir: options.paseoDir,
    now: options.now,
  });
  const headTitle = options.headTitle ? extractAgyTitleFromText(options.headTitle) : null;
  const dbTitle = state.dbMeta?.title ? extractAgyTitleFromText(state.dbMeta.title) : null;
  const dbPreviewTitle = state.dbMeta?.preview ? extractAgyTitleFromText(state.dbMeta.preview) : null;
  const title =
    state.explicitTitle ||
    headTitle ||
    (!options.truncated ? state.userTitle : null) ||
    dbTitle ||
    dbPreviewTitle ||
    state.userTitle ||
    state.swarmLabel ||
    `AGY · ${state.conversationId.slice(0, 8)}`;

  const summary: LocalAgySessionSummary = {
    id: `agy:${state.conversationId}`,
    conversationId: state.conversationId,
    nativeId: state.conversationId,
    provider: "agy",
    title,
    cwd: state.cwd,
    nativeProjectId: null,
    projectId: null,
    source: LOCAL_AGY_SOURCE,
    updatedAt: state.updatedAt ?? file.mtimeMs,
    createdAt: state.createdAt ?? file.mtimeMs,
    status: activity.status,
    model: state.model,
    reasoningEffort: null,
    preview: state.preview || state.dbMeta?.preview || null,
    liveOwner: activity.liveOwner,
    ownership: activity.ownership,
    externalBusy: activity.externalBusy,
    externalActivity: activity.externalActivity,
    canDirectResume: true,
    rolloutPath: null,
    archived: Boolean(state.dbMeta?.archived),
    internal:
      Boolean(state.dbMeta?.parentConversationId) ||
      state.dbMeta?.internal === true ||
      (state.userTurns === 0 && (Boolean(state.swarmLabel) || state.hasSubagentEnvelope)),
    numSteps: state.numSteps,
    turnCount: Math.max(state.userTurns, state.modelTurns, 1),
    tokenUsage: { ...state.tokenUsage },
  };

  const turnLimit = Math.min(Math.max(Number(options.turns ?? 60) || 60, 1), 200);
  const slicedTurns = state.turns.slice(-turnLimit).map((turn, idx, arr) =>
    idx === arr.length - 1 && activity.status === "running" && turn.status !== "error"
      ? { ...turn, status: "running" }
      : turn,
  );
  const usage: SessionUsage | null = state.tokenUsage.totalTokens > 0 ? {
    used: state.lastTurnInput,
    peakUsed: state.peakInput,
    size: inferAgyContextWindow(summary.model),
    totalTokens: state.tokenUsage.totalTokens,
    steps: state.toolSteps,
    sampledAt: summary.updatedAt,
    inputTokens: state.tokenUsage.inputTokens,
    cachedInputTokens: state.tokenUsage.cachedInputTokens,
    cacheWriteTokens: state.tokenUsage.cacheWriteTokens,
    outputTokens: state.tokenUsage.outputTokens,
    reasoningTokens: state.tokenUsage.reasoningTokens,
    model: summary.model,
  } : null;

  return {
    session: summary,
    turns: slicedTurns,
    nextCursor: null,
    warning: null,
    ...(options.truncated === true || state.turns.length > turnLimit ? { hasOlder: true } : {}),
    version: `${file.mtimeMs}:${file.size}:${activity.status}:${activity.externalBusy ? "ext" : "int"}`,
    usage,
  };
}
