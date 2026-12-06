import fs from "node:fs";
import path from "node:path";
import { BoundedCache } from "../boundedCache.js";
import { resolveLocalAgyBrainDir } from "../usage/collectorAgy.js";
import { sanitizeUsageText } from "../usage/pricing.js";
import {
  type AgySummaryDbRow,
  attachLocalToolOutput,
  boundLocalText,
  buildLocalToolItem,
  isWithinRootPath,
  loadAgySummariesDbMap,
  MAX_LOCAL_TEXT_CHARS,
  nonEmptyStr,
  nonNegInt,
  parseEpochMs,
  readJsonlLinesBounded,
  recordOf,
  unwrapToolArgs,
} from "./localSessionUtils.js";
import { TOOL_OUTPUT_LIMIT } from "./toolItems.js";
import type {
  SessionReadResult,
  SessionSummary,
  SessionUsage,
  TranscriptItem,
  TranscriptTurn,
} from "./types.js";

export { resolveLocalAgyBrainDir };

export const LOCAL_AGY_SOURCE = "agy-local";

const MAX_CONVERSATIONS = 400;
const MAX_SCAN_ENTRIES = 6000;
const MAX_SUMMARY_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_TRANSCRIPT_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_TITLE_CHARS = 100;
const MAX_PREVIEW_CHARS = 180;
const RUNNING_MTIME_WINDOW_MS = 15_000;

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;
const USER_REQUEST_BLOCK_RE = /<USER_REQUEST\s*>([\s\S]*?)<\/USER_REQUEST\s*>/i;
const STRIP_WRAPPER_BLOCK_RE =
  /<(SYSTEM_MESSAGE|CONTEXT_SUMMARY|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|environment_context|system_instruction|instructions|skill|attached_files)\b[^>]*>[\s\S]*?<\/\1>/gi;
const USER_TAG_RE = /<\/?USER_REQUEST\s*>/gi;
const SWARM_ASSIGNMENT_RE = /\brecorded on the board as #\d+ for @([a-z0-9][a-z0-9_-]{0,31})\b/i;
const ACTIVE_WORKSPACE_RE = /Active Workspaces:\s*\r?\n\s*-\s*([^\r\n]+)/i;
const CMD_WORKING_DIR_RE = /Command Working Directory:\s*([^\r\n]+)/i;
const WIN_PROJECT_PATH_RE =
  /([A-Za-z]:\\(?:Projects|ldl|Users\\[^\\]+\\(?:Projects|workspace|work|dev|src))\\[^\\"'`<>|\r\n]+)/i;

export interface LocalAgyTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface LocalAgySessionSummary extends SessionSummary {
  provider: "agy";
  conversationId: string;
  nativeId: string;
  archived: boolean;
  internal: boolean;
  numSteps: number;
  turnCount: number;
  tokenUsage: LocalAgyTokenUsage;
}

export class LocalAgySessionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: "validation_failed" | "not_found" | "upstream_failed",
  ) {
    super(message);
    this.name = "LocalAgySessionError";
  }
}

interface SummaryCacheEntry { mtimeMs: number; size: number; summary: LocalAgySessionSummary }
interface ResolvedTranscriptFile { conversationId: string; filePath: string; mtimeMs: number; size: number }

const summaryCache = new BoundedCache<string, SummaryCacheEntry>({ maxEntries: 2048 });

function cleanUserText(raw: string): string {
  const match = raw.match(USER_REQUEST_BLOCK_RE);
  if (match?.[1]?.trim()) return match[1].trim();
  return raw.replace(STRIP_WRAPPER_BLOCK_RE, " ").replace(USER_TAG_RE, " ").trim();
}

function extractTitleFromText(raw: string): string | null {
  const line = cleanUserText(raw)
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0 && !entry.startsWith("<"));
  if (!line) return null;
  const safe = sanitizeUsageText(line, MAX_TITLE_CHARS);
  return safe && safe !== "[REDACTED]" && safe !== "[path-redacted]" ? safe : null;
}

function extractCwdFromText(text: string): string | null {
  const match = text.match(ACTIVE_WORKSPACE_RE) ?? text.match(CMD_WORKING_DIR_RE) ?? text.match(WIN_PROJECT_PATH_RE);
  return match?.[1]?.trim() || null;
}

function resolveTranscriptFile(brainRoot: string, brainRootReal: string, conversationId: string): ResolvedTranscriptFile | null {
  if (!SAFE_ID_RE.test(conversationId) || conversationId.includes("..")) return null;
  const convDir = path.join(brainRoot, conversationId);
  const sysDir = path.join(convDir, ".system_generated");
  const logsDir = path.join(sysDir, "logs");
  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  try {
    for (const dirPath of [convDir, sysDir, logsDir]) {
      const st = fs.lstatSync(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    }
    const fileStat = fs.lstatSync(transcriptPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
    const realFile = fs.realpathSync(transcriptPath);
    if (!isWithinRootPath(brainRootReal, realFile)) return null;
    return { conversationId, filePath: realFile, mtimeMs: Math.round(fileStat.mtimeMs), size: fileStat.size };
  } catch {
    return null;
  }
}

function parseLocalAgySummary(file: ResolvedTranscriptFile, dbMeta: AgySummaryDbRow | undefined): LocalAgySessionSummary | null {
  let explicitTitle: string | null = null;
  let userTitle: string | null = null;
  let swarmLabel: string | null = null;
  let preview = "";
  let cwd: string | null = dbMeta?.cwd ?? null;
  let model: string | null = null;
  let createdAt: number | null = null;
  let updatedAt: number | null = null;
  let numSteps = 0;
  let userTurns = 0;
  let modelTurns = 0;
  let lastStatus = "";
  const tokenUsage: LocalAgyTokenUsage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };

  readJsonlLinesBounded(file.filePath, file.size, MAX_SUMMARY_SCAN_BYTES, (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed[0] !== "{") return;
    let obj: Record<string, unknown> | null = null;
    try { obj = recordOf(JSON.parse(trimmed) as unknown); } catch { return; }
    if (!obj) return;
    numSteps += 1;
    const ts = parseEpochMs(obj.created_at ?? obj.timestamp);
    if (ts !== null) {
      createdAt = createdAt === null ? ts : Math.min(createdAt, ts);
      updatedAt = updatedAt === null ? ts : Math.max(updatedAt, ts);
    }
    if (typeof obj.status === "string") lastStatus = obj.status;
    if (!cwd) {
      cwd = nonEmptyStr(obj.cwd ?? obj.workspace ?? obj.project_path) ??
        (typeof obj.content === "string" ? extractCwdFromText(obj.content) : null);
    }
    if (!cwd && Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls) {
        const args = unwrapToolArgs(recordOf(tc)?.args);
        const candidate = nonEmptyStr(args?.Path ?? args?.CommandLine ?? args?.Cwd);
        if (candidate) { cwd = extractCwdFromText(candidate); if (cwd) break; }
      }
    }
    const source = typeof obj.source === "string" ? obj.source.toUpperCase() : "";
    const type = typeof obj.type === "string" ? obj.type.toUpperCase() : "";
    if (!explicitTitle && typeof obj.title === "string") explicitTitle = extractTitleFromText(obj.title);
    if (source === "USER_EXPLICIT" || source === "USER" || type === "USER_INPUT") {
      userTurns += 1;
      if (typeof obj.content === "string") {
        if (!userTitle) userTitle = extractTitleFromText(obj.content);
        if (!preview) preview = cleanUserText(obj.content).slice(0, MAX_PREVIEW_CHARS);
      }
    } else if (!swarmLabel && (source === "SYSTEM" || type === "SYSTEM_MESSAGE") && typeof obj.content === "string") {
      const m = obj.content.match(SWARM_ASSIGNMENT_RE);
      if (m?.[1]) swarmLabel = `AGY swarm · @${m[1].toLowerCase()}`;
    } else if (type === "PLANNER_RESPONSE") {
      modelTurns += 1;
      const content = nonEmptyStr(obj.content ?? obj.response);
      if (content && !preview) preview = content.slice(0, MAX_PREVIEW_CHARS);
    }
    const rowModel = nonEmptyStr(obj.model ?? obj.model_name);
    if (rowModel && !["unknown", "null", "none"].includes(rowModel.toLowerCase())) model = rowModel.slice(0, 128);
    const inTok = nonNegInt(obj.input_tokens ?? obj.inputTokens);
    const cacheRead = nonNegInt(obj.cache_read_tokens ?? obj.cached_input_tokens);
    const cacheWrite = nonNegInt(obj.cache_write_tokens ?? obj.cache_creation_input_tokens);
    const outTok = nonNegInt(obj.output_tokens ?? obj.outputTokens);
    const reasonTok = nonNegInt(obj.reasoning_tokens ?? obj.reasoning_output_tokens);
    const directTotal = nonNegInt(obj.total_tokens ?? obj.totalTokens);
    if (inTok || cacheRead || cacheWrite || outTok || directTotal) {
      tokenUsage.inputTokens += inTok;
      tokenUsage.cachedInputTokens += cacheRead;
      tokenUsage.cacheWriteTokens += cacheWrite;
      tokenUsage.outputTokens += outTok;
      tokenUsage.reasoningTokens += reasonTok;
      tokenUsage.totalTokens += Math.max(directTotal, inTok + cacheRead + cacheWrite + outTok);
    }
  });

  if (numSteps === 0) return null;
  const running = Date.now() - file.mtimeMs < RUNNING_MTIME_WINDOW_MS && /active|running|pending/i.test(lastStatus);
  const title =
    explicitTitle ||
    userTitle ||
    (dbMeta?.title ? sanitizeUsageText(dbMeta.title, MAX_TITLE_CHARS) : null) ||
    swarmLabel ||
    `AGY · ${file.conversationId.slice(0, 8)}`;

  return {
    id: `agy:${file.conversationId}`,
    conversationId: file.conversationId,
    nativeId: file.conversationId,
    provider: "agy",
    title,
    cwd,
    nativeProjectId: null,
    projectId: null,
    source: LOCAL_AGY_SOURCE,
    updatedAt: updatedAt ?? file.mtimeMs,
    createdAt: createdAt ?? file.mtimeMs,
    status: running ? "running" : "idle",
    model,
    reasoningEffort: null,
    preview: preview || dbMeta?.preview || null,
    liveOwner: null,
    ownership: "linked-readonly",
    rolloutPath: null,
    archived: false,
    internal: Boolean(dbMeta?.parentConversationId) || (userTurns === 0 && Boolean(swarmLabel)),
    numSteps,
    turnCount: Math.max(userTurns, modelTurns, 1),
    tokenUsage,
  };
}

export function discoverLocalAgySessions(
  options: { brainDir?: string; search?: string | null; limit?: number; includeInternal?: boolean } = {},
): LocalAgySessionSummary[] {
  const brainRoot = resolveLocalAgyBrainDir(options.brainDir);
  let rootReal: string;
  let dirHandle: fs.Dir;
  try {
    const stat = fs.lstatSync(brainRoot);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return [];
    rootReal = fs.realpathSync(brainRoot);
    dirHandle = fs.opendirSync(brainRoot);
  } catch {
    return [];
  }

  const files: ResolvedTranscriptFile[] = [];
  let scanned = 0;
  try {
    while (scanned < MAX_SCAN_ENTRIES && files.length < MAX_CONVERSATIONS) {
      const entry = dirHandle.readSync();
      if (!entry) break;
      scanned += 1;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const resolved = resolveTranscriptFile(brainRoot, rootReal, entry.name);
      if (resolved) files.push(resolved);
    }
  } finally {
    dirHandle.closeSync();
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const dbMetaMap = loadAgySummariesDbMap(brainRoot);
  const needle = options.search?.trim().toLowerCase() ?? "";
  const limit = Math.min(Math.max(Number(options.limit ?? 200) || 200, 1), MAX_CONVERSATIONS);
  const sessions: LocalAgySessionSummary[] = [];

  for (const file of files) {
    const cacheKey = `${rootReal}\0${file.conversationId}`;
    const cached = summaryCache.get(cacheKey);
    let summary: LocalAgySessionSummary | null;
    if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
      summary = cached.summary;
    } else {
      try {
        summary = parseLocalAgySummary(file, dbMetaMap.get(file.conversationId));
        if (summary) summaryCache.set(cacheKey, { mtimeMs: file.mtimeMs, size: file.size, summary });
      } catch {
        continue;
      }
    }
    if (!summary || (!options.includeInternal && summary.internal)) continue;
    if (needle) {
      const hay = [summary.title, summary.preview ?? "", summary.cwd ?? "", summary.conversationId, summary.model ?? ""].join(" ").toLowerCase();
      if (!hay.includes(needle)) continue;
    }
    sessions.push(summary);
    if (sessions.length >= limit) break;
  }

  return sessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

function buildAgyToolItem(stepIndex: number, callIndex: number, rawCall: Record<string, unknown>): TranscriptItem {
  const name = nonEmptyStr(rawCall.name) ?? "tool";
  const args = unwrapToolArgs(rawCall.args ?? rawCall.arguments);
  const command = nonEmptyStr(args?.CommandLine ?? args?.command ?? args?.cmd);
  const cwd = nonEmptyStr(args?.Cwd ?? args?.cwd);
  const callId = nonEmptyStr(rawCall.id ?? rawCall.call_id) ?? `agy-call-${stepIndex}-${callIndex}`;
  return buildLocalToolItem(`agy-${stepIndex}-tc-${callIndex}`, name, callId, args, command, cwd, name === "run_command" && Boolean(command), rawCall);
}

export function readLocalAgySessionTranscript(
  rawSessionId: string,
  options: { brainDir?: string; turns?: number } = {},
): SessionReadResult {
  const conversationId = rawSessionId.startsWith("agy:") ? rawSessionId.slice("agy:".length) : rawSessionId;
  if (!SAFE_ID_RE.test(conversationId) || conversationId.includes("..")) {
    throw new LocalAgySessionError("invalid AGY conversation id", 400, "validation_failed");
  }
  const brainRoot = resolveLocalAgyBrainDir(options.brainDir);
  let rootReal: string;
  try {
    const stat = fs.lstatSync(brainRoot);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new LocalAgySessionError("AGY conversation not found", 404, "not_found");
    rootReal = fs.realpathSync(brainRoot);
  } catch (error) {
    if (error instanceof LocalAgySessionError) throw error;
    throw new LocalAgySessionError("AGY conversation not found", 404, "not_found");
  }
  const file = resolveTranscriptFile(brainRoot, rootReal, conversationId);
  if (!file) throw new LocalAgySessionError("AGY conversation not found", 404, "not_found");

  const dbMeta = loadAgySummariesDbMap(brainRoot).get(conversationId);
  const summary: LocalAgySessionSummary = parseLocalAgySummary(file, dbMeta) ?? {
    id: `agy:${conversationId}`, conversationId, nativeId: conversationId, provider: "agy", title: `AGY · ${conversationId.slice(0, 8)}`,
    cwd: dbMeta?.cwd ?? null, nativeProjectId: null, projectId: null, source: LOCAL_AGY_SOURCE, updatedAt: file.mtimeMs, createdAt: file.mtimeMs,
    status: "idle", model: null, reasoningEffort: null, preview: null, liveOwner: null, ownership: "linked-readonly", rolloutPath: null,
    archived: false, internal: false, numSteps: 0, turnCount: 0,
    tokenUsage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
  };

  const turns: TranscriptTurn[] = [];
  let currentTurn: TranscriptTurn | null = null;
  let pendingTools: TranscriptItem[] = [];
  let toolSteps = 0;
  let lastTurnInput: number | null = null;
  let peakInput: number | null = null;
  let lineSeq = 0;

  const ensureTurn = (stepIndex: number, ts: number | null): TranscriptTurn => {
    if (currentTurn) return currentTurn;
    currentTurn = { id: `agy-turn-${turns.length + 1}-${stepIndex}`, status: "completed", startedAt: ts, completedAt: ts, durationMs: null, items: [], error: null };
    turns.push(currentTurn);
    return currentTurn;
  };

  readJsonlLinesBounded(file.filePath, file.size, MAX_TRANSCRIPT_SCAN_BYTES, (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed[0] !== "{") return;
    let obj: Record<string, unknown> | null = null;
    try { obj = recordOf(JSON.parse(trimmed) as unknown); } catch { return; }
    if (!obj) return;
    const stepIndex = typeof obj.step_index === "number" ? obj.step_index : lineSeq;
    lineSeq += 1;
    const ts = parseEpochMs(obj.created_at ?? obj.timestamp);
    const source = typeof obj.source === "string" ? obj.source.toUpperCase() : "";
    const type = typeof obj.type === "string" ? obj.type.toUpperCase() : "";

    if (source === "USER_EXPLICIT" || source === "USER" || type === "USER_INPUT") {
      const text = typeof obj.content === "string" ? cleanUserText(obj.content) : "";
      if (!text) return;
      pendingTools = [];
      currentTurn = {
        id: `agy-turn-${turns.length + 1}-${stepIndex}`, status: "completed", startedAt: ts, completedAt: ts, durationMs: null, error: null,
        items: [{ id: `agy-${stepIndex}-user`, type: "userMessage", text: boundLocalText(text, MAX_LOCAL_TEXT_CHARS).text, media: [], raw: { id: `agy-${stepIndex}-user`, type: "userMessage", text } }],
      };
      turns.push(currentTurn);
      return;
    }
    if (type === "SYSTEM_MESSAGE" && turns.length === 0 && typeof obj.content === "string") {
      const body = obj.content.match(/<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/i)?.[1]?.trim() ?? "";
      if (body && !/\[swarm\] new board message #\d+$/i.test(body)) {
        ensureTurn(stepIndex, ts).items.push({ id: `agy-${stepIndex}-sys`, type: "userMessage", text: boundLocalText(body, MAX_LOCAL_TEXT_CHARS).text, media: [], raw: { id: `agy-${stepIndex}-sys`, type: "userMessage", text: body } });
      }
      return;
    }
    if (type === "PLANNER_RESPONSE") {
      const turn = ensureTurn(stepIndex, ts);
      if (ts !== null) {
        if (turn.startedAt === null) turn.startedAt = ts;
        turn.completedAt = ts;
        turn.durationMs = turn.startedAt !== null ? Math.max(0, ts - turn.startedAt) : null;
      }
      const stepContext = nonNegInt(obj.input_tokens ?? obj.inputTokens) + nonNegInt(obj.cache_read_tokens ?? obj.cached_input_tokens);
      if (stepContext > 0) { lastTurnInput = stepContext; peakInput = peakInput === null ? stepContext : Math.max(peakInput, stepContext); }
      const thinking = nonEmptyStr(obj.thinking);
      if (thinking) turn.items.push({ id: `agy-${stepIndex}-reasoning`, type: "reasoning", text: boundLocalText(thinking, MAX_LOCAL_TEXT_CHARS).text, media: [], raw: { id: `agy-${stepIndex}-reasoning`, type: "reasoning", text: thinking } });
      pendingTools = [];
      if (Array.isArray(obj.tool_calls)) {
        for (let i = 0; i < obj.tool_calls.length; i += 1) {
          const rec = recordOf(obj.tool_calls[i]);
          if (!rec) continue;
          const toolItem = buildAgyToolItem(stepIndex, i, rec);
          turn.items.push(toolItem);
          pendingTools.push(toolItem);
          toolSteps += 1;
        }
      }
      const answer = nonEmptyStr(obj.content ?? obj.response);
      if (answer) turn.items.push({ id: `agy-${stepIndex}-agent`, type: "agentMessage", text: boundLocalText(answer, MAX_LOCAL_TEXT_CHARS).text, media: [], raw: { id: `agy-${stepIndex}-agent`, type: "agentMessage", text: answer } });
      return;
    }
    if (type === "GENERIC" && source === "MODEL") {
      const content = nonEmptyStr(obj.content);
      if (!content) return;
      const target = pendingTools.shift();
      if (target) { attachLocalToolOutput(target, content); return; }
      const bounded = boundLocalText(content, TOOL_OUTPUT_LIMIT);
      ensureTurn(stepIndex, ts).items.push({
        id: `agy-${stepIndex}-out`, type: "functionCallOutput", text: "Tool output", media: [], raw: obj,
        tool: { type: "functionCallOutput", name: "tool_output", namespace: null, callId: `agy-out-${stepIndex}`, status: "completed", arguments: null, argumentsText: null, command: null, cwd: null, exitCode: null, durationMs: null, output: bounded.text, stdout: bounded.text, stderr: null, error: null, tools: null, truncated: bounded.truncated },
      });
      return;
    }
    if (type === "ERROR_MESSAGE") {
      const turn = ensureTurn(stepIndex, ts);
      const errText = nonEmptyStr(obj.content ?? obj.error) ?? "AGY error";
      turn.status = "error";
      turn.error = errText.slice(0, 500);
      turn.items.push({ id: `agy-${stepIndex}-err`, type: "error", text: errText.slice(0, 2000), media: [], raw: obj });
    }
  });

  const turnLimit = Math.min(Math.max(Number(options.turns ?? 60) || 60, 1), 200);
  const usage: SessionUsage | null = summary.tokenUsage.totalTokens > 0 ? {
    used: lastTurnInput, peakUsed: peakInput, size: null, totalTokens: summary.tokenUsage.totalTokens, steps: toolSteps, sampledAt: summary.updatedAt,
    inputTokens: summary.tokenUsage.inputTokens, cachedInputTokens: summary.tokenUsage.cachedInputTokens, cacheWriteTokens: summary.tokenUsage.cacheWriteTokens,
    outputTokens: summary.tokenUsage.outputTokens, reasoningTokens: summary.tokenUsage.reasoningTokens, model: summary.model,
  } : null;

  return { session: summary, turns: turns.slice(-turnLimit), nextCursor: null, warning: null, version: `${file.mtimeMs}:${file.size}`, usage };
}
