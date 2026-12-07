import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isHarnessContextItem } from "../chatProjection.js";
import type { HostRow } from "../db/hosts.js";
import { parseCodexRateLimits } from "../rollout.js";
import type { CodexRateLimitsSnapshot } from "../sessions.js";
import { sanitizeUsageText, workspaceLabelFromPath } from "./pricing.js";
import {
  USAGE_PARSER_VERSION,
  type HostCollectionResult,
  type UsageCursorMap,
  type UsageLedgerUpsert,
  type UsageQuotaUpsert,
} from "./types.js";

export const PARSER_VERSION = USAGE_PARSER_VERSION;

const MAX_CODEX_WALK_DEPTH = 4;
const MAX_LOCAL_CODEX_FILES = 2000;
const MAX_LOCAL_CODEX_SCAN_ENTRIES = 12_000;
const CODEX_CHUNK_BYTES = 64 * 1024;
const MAX_CODEX_SCAN_BYTES = 64 * 1024 * 1024;
const CODEX_OVERFLOW_HEAD_BYTES = 64 * 1024;
const UUID_SUFFIX_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

const SYSTEM_XML_BLOCK_RE =
  /<(CONTEXT_SUMMARY|environment_context|user_instructions|instructions|permissions\s+instructions|collaboration_mode|system_instruction|SYSTEM_MESSAGE|AGENTS_MD|turn_aborted|skill|attached_files|image)\b[^>]*>[\s\S]*?<\/\1>/gi;

const UNCLOSED_SYSTEM_TAG_RE =
  /^<\s*(?:CONTEXT_SUMMARY|environment_context|user_instructions|instructions|permissions\s+instructions|collaboration_mode|system_instruction|SYSTEM_MESSAGE|AGENTS_MD|turn_aborted|skill)\b[^>]*>/i;

const HARNESS_PREAMBLE_RE = /^#\s*AGENTS\.md\s+instructions\b/i;

export interface ParsedCodexRolloutUsage {
  sessionId: string;
  title: string;
  cwd: string | null;
  model: string | null;
  models: string[];
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  startedAt: number | null;
  lastActivityAt: number;
  rateLimits: CodexRateLimitsSnapshot | null;
  rateLimitMode?: "subscription" | "api-key" | null;
  contextWindow: {
    used: number | null;
    peakUsed: number | null;
    size: number | null;
  } | null;
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

export function resolveLocalCodexHome(configured?: string): string {
  const raw = configured?.trim() || process.env.CODEX_HOME?.trim() || "~/.codex";
  return expandHome(raw);
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function positiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function nonEmptyStr(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validModelStr(value: unknown): string | null {
  const s = nonEmptyStr(value);
  if (!s) return null;
  const lower = s.toLowerCase();
  if (lower === "unknown" || lower === "null" || lower === "none") return null;
  return s;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 100_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

function extractCodexFilenameSessionId(fileName: string): string {
  const uuidMatch = fileName.match(UUID_SUFFIX_RE);
  if (uuidMatch?.[1]) return uuidMatch[1];
  return fileName.endsWith(".jsonl") ? fileName.slice(0, -".jsonl".length) : fileName;
}

export function cleanCodexTitleCandidate(raw: string): string | null {
  const text = raw.trim().replace(SYSTEM_XML_BLOCK_RE, " ").trim();
  if (!text || UNCLOSED_SYSTEM_TAG_RE.test(text) || HARNESS_PREAMBLE_RE.test(text)) {
    return null;
  }
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !UNCLOSED_SYSTEM_TAG_RE.test(l) && !HARNESS_PREAMBLE_RE.test(l));
  if (lines.length === 0) return null;
  const candidate = lines.join(" ");
  if (/^<[a-zA-Z_][\w\s:-]*>[\s\S]*<\/[a-zA-Z_][\w\s:-]*>$/.test(candidate)) return null;
  return sanitizeUsageText(candidate, 120) || null;
}

function extractUserMessageTitle(content: unknown): string | null {
  if (typeof content === "string") return cleanCodexTitleCandidate(content);
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (typeof part === "string") {
      const cleaned = cleanCodexTitleCandidate(part);
      if (cleaned) return cleaned;
      continue;
    }
    const obj = recordOf(part);
    if (!obj) continue;
    const text = nonEmptyStr(obj.text ?? obj.input_text ?? obj.content);
    if (!text) continue;
    const cleaned = cleanCodexTitleCandidate(text);
    if (cleaned) return cleaned;
  }
  return null;
}

function extractModelCandidate(
  record: Record<string, unknown>,
  payload: Record<string, unknown>,
): string | null {
  const info = recordOf(payload.info);
  const infoMeta = recordOf(info?.metadata);
  const settings = recordOf(payload.settings);
  const threadSettings = recordOf(payload.thread_settings);
  const collab = recordOf(payload.collaboration_mode);
  const collabSettings = recordOf(collab?.settings);
  const usage = recordOf(payload.usage);
  const metadata = recordOf(payload.metadata);
  const recordMeta = recordOf(record.metadata);
  const config = recordOf(payload.config);
  const response = recordOf(payload.response);
  const message = recordOf(payload.message);
  const turnCtx = recordOf(payload.turn_context);
  const item = recordOf(payload.item);
  const turn = recordOf(payload.turn);
  return (
    validModelStr(
      payload.model ?? payload.model_name ?? payload.model_slug ?? payload.model_id ?? payload.default_model,
    ) ??
    validModelStr(
      info?.model ?? info?.model_name ?? info?.model_slug ?? info?.model_id ?? infoMeta?.model ?? infoMeta?.model_name,
    ) ??
    validModelStr(
      settings?.model ?? settings?.model_name ?? threadSettings?.model ?? threadSettings?.model_name,
    ) ??
    validModelStr(
      collabSettings?.model ?? usage?.model ?? metadata?.model ?? metadata?.model_name ?? config?.model ?? config?.model_name,
    ) ??
    validModelStr(
      response?.model ?? response?.model_name ?? message?.model ?? turnCtx?.model ?? turnCtx?.model_name,
    ) ??
    validModelStr(item?.model ?? turn?.model ?? recordMeta?.model ?? recordMeta?.model_name) ??
    validModelStr(record.model ?? record.model_name ?? record.model_slug ?? record.model_id)
  );
}

interface CodexAccumulator {
  feedLine(line: string): void;
  finalize(): ParsedCodexRolloutUsage | null;
}

function createCodexAccumulator(
  fallbackSessionId: string,
  fileMtimeMs: number,
): CodexAccumulator {
  let sessionId = fallbackSessionId;
  let explicitTitle = "";
  let userTitle = "";
  let cwd: string | null = null;
  let model: string | null = null;
  const observedModels = new Set<string>();
  const recordModel = (candidate: string | null): void => {
    if (!candidate) return;
    model = candidate;
    observedModels.add(candidate);
  };
  let taskStartedCount = 0;
  let taskCompleteCount = 0;
  let userMessageCount = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let hasTokenSample = false;
  let startedAt: number | null = null;
  let lastActivityAt: number | null = null;
  let rateLimits: CodexRateLimitsSnapshot | null = null;
  let sawNullRateLimits = false;
  let latestUsed: number | null = null;
  let peakUsed: number | null = null;
  let contextSize: number | null = null;

  const recordTimestamp = (ts: number | null): void => {
    if (ts === null) return;
    startedAt = startedAt === null ? ts : Math.min(startedAt, ts);
    lastActivityAt = lastActivityAt === null ? ts : Math.max(lastActivityAt, ts);
  };

  const applyTotalUsage = (usageObj: Record<string, unknown>): void => {
    hasTokenSample = true;
    inputTokens = nonNegInt(usageObj.input_tokens) ?? inputTokens;
    cachedInputTokens = nonNegInt(usageObj.cached_input_tokens) ?? cachedInputTokens;
    cacheWriteTokens =
      nonNegInt(usageObj.cache_write_input_tokens ?? usageObj.cache_creation_input_tokens) ??
      cacheWriteTokens;
    outputTokens = nonNegInt(usageObj.output_tokens) ?? outputTokens;
    reasoningTokens =
      nonNegInt(usageObj.reasoning_output_tokens ?? usageObj.reasoning_tokens) ?? reasoningTokens;
    const reportedTotal = nonNegInt(usageObj.total_tokens);
    totalTokens = reportedTotal ?? inputTokens + outputTokens;
  };

  const feedLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line || line[0] !== "{") return;

    let record: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      record = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const ts = parseTimestampMs(record.timestamp);
    recordTimestamp(ts);

    const payload = recordOf(record.payload);
    const topType = String(record.type ?? "");
    const payloadType = payload ? String(payload.type ?? "") : "";

    if (!payload) {
      recordModel(validModelStr(record.model ?? record.model_name ?? record.model_slug));
      if (topType === "task_started") taskStartedCount += 1;
      else if (topType === "task_complete") taskCompleteCount += 1;
      return;
    }

    const payloadTs = parseTimestampMs(payload.timestamp);
    recordTimestamp(payloadTs);

    recordModel(extractModelCandidate(record, payload));

    if (topType === "session_meta" || payloadType === "session_meta") {
      const metaId = nonEmptyStr(payload.id);
      if (metaId) sessionId = metaId;
      const metaCwd = nonEmptyStr(payload.cwd);
      if (metaCwd) cwd = metaCwd;
      const metaTitle = nonEmptyStr(payload.title);
      if (metaTitle && !explicitTitle) {
        explicitTitle = cleanCodexTitleCandidate(metaTitle) ?? "";
      }
      return;
    }

    if (
      topType === "turn_context" ||
      payloadType === "turn_context" ||
      topType === "thread_settings_applied" ||
      payloadType === "thread_settings_applied"
    ) {
      const turnCwd = nonEmptyStr(payload.cwd);
      if (turnCwd && !cwd) cwd = turnCwd;
      return;
    }

    if (topType === "task_started" || payloadType === "task_started") {
      taskStartedCount += 1;
      return;
    }

    if (topType === "task_complete" || payloadType === "task_complete") {
      taskCompleteCount += 1;
      return;
    }

    if (
      (payloadType === "message" && payload.role === "user") ||
      payloadType === "user_message" ||
      topType === "user_message"
    ) {
      if (!isHarnessContextItem(payload)) {
        const candidate = extractUserMessageTitle(
          payload.content ?? payload.message ?? payload.text,
        );
        if (candidate) {
          userMessageCount += 1;
          if (!userTitle) userTitle = candidate;
        }
      }
      return;
    }

    if (
      payloadType === "token_count" ||
      payloadType === "token_usage_record" ||
      topType === "token_usage_record"
    ) {
      const rawRateLimits = recordOf(payload.rate_limits);
      if (rawRateLimits && rawRateLimits.primary === null && rawRateLimits.secondary === null) {
        sawNullRateLimits = true;
      }
      const parsedRl = parseCodexRateLimits(payload.rate_limits, ts ?? fileMtimeMs);
      if (parsedRl) rateLimits = parsedRl;

      const info = recordOf(payload.info);
      const usageBlock = recordOf(payload.usage);
      if (info) {
        const lastUsage = recordOf(info.last_token_usage);
        const totalUsage = recordOf(info.total_token_usage);
        const used = nonNegInt(lastUsage?.input_tokens);
        if (used !== null) {
          latestUsed = used;
          peakUsed = peakUsed === null ? used : Math.max(peakUsed, used);
        }
        const win = positiveInt(info.model_context_window);
        if (win !== null) contextSize = win;
        if (totalUsage) {
          applyTotalUsage(totalUsage);
        } else if (
          nonNegInt(info.input_tokens) !== null ||
          nonNegInt(info.output_tokens) !== null
        ) {
          applyTotalUsage(info);
        }
      } else if (usageBlock) {
        applyTotalUsage(usageBlock);
      } else if (
        nonNegInt(payload.input_tokens) !== null ||
        nonNegInt(payload.output_tokens) !== null
      ) {
        applyTotalUsage(payload);
      }
    }
  };

  const finalize = (): ParsedCodexRolloutUsage | null => {
    if (!hasTokenSample && !rateLimits) return null;
    const resolvedLast = lastActivityAt ?? Math.round(fileMtimeMs);
    const resolvedStarted =
      startedAt !== null ? Math.min(startedAt, resolvedLast) : null;
    const resolvedTurns =
      taskStartedCount > 0
        ? taskStartedCount
        : userMessageCount > 0
          ? userMessageCount
          : taskCompleteCount > 0
            ? taskCompleteCount
            : hasTokenSample
              ? 1
              : 0;

    return {
      sessionId,
      title: explicitTitle || userTitle || "Codex session",
      cwd,
      model,
      models: [...observedModels],
      turnCount: resolvedTurns,
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      totalTokens: Math.max(totalTokens, inputTokens + outputTokens),
      startedAt: resolvedStarted,
      lastActivityAt: resolvedLast,
      rateLimits,
      rateLimitMode:
        rateLimits?.primary || rateLimits?.secondary
          ? "subscription"
          : sawNullRateLimits
            ? "api-key"
            : null,
      contextWindow:
        latestUsed !== null || contextSize !== null
          ? { used: latestUsed, peakUsed, size: contextSize }
          : null,
    };
  };

  return { feedLine, finalize };
}

function streamRangeIntoAccumulator(
  fd: number,
  startOffset: number,
  endOffset: number,
  dropFirstPartialLine: boolean,
  acc: CodexAccumulator,
): void {
  const buf = Buffer.allocUnsafe(CODEX_CHUNK_BYTES);
  const decoder = new StringDecoder("utf8");
  let offset = startOffset;
  let carry = "";
  let skippedPartial = !dropFirstPartialLine;

  while (offset < endOffset) {
    const toRead = Math.min(CODEX_CHUNK_BYTES, endOffset - offset);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;

    const chunk = decoder.write(buf.subarray(0, bytesRead));
    carry += chunk;
    let newlineIdx = carry.indexOf("\n");
    while (newlineIdx >= 0) {
      const line = carry.slice(0, newlineIdx);
      carry = carry.slice(newlineIdx + 1);
      if (!skippedPartial) {
        skippedPartial = true;
      } else {
        acc.feedLine(line);
      }
      newlineIdx = carry.indexOf("\n");
    }
  }

  carry += decoder.end();
  if (skippedPartial && carry.length > 0) {
    acc.feedLine(carry);
  }
}

export function streamParseCodexRolloutFile(
  filePath: string,
  size: number,
  fallbackSessionId: string,
  fileMtimeMs: number,
): ParsedCodexRolloutUsage | null {
  const acc = createCodexAccumulator(fallbackSessionId, fileMtimeMs);
  const fd = fs.openSync(filePath, "r");
  try {
    if (size <= MAX_CODEX_SCAN_BYTES) {
      streamRangeIntoAccumulator(fd, 0, size, false, acc);
    } else {
      streamRangeIntoAccumulator(fd, 0, CODEX_OVERFLOW_HEAD_BYTES, false, acc);
      const tailStart = Math.max(
        CODEX_OVERFLOW_HEAD_BYTES,
        size - (MAX_CODEX_SCAN_BYTES - CODEX_OVERFLOW_HEAD_BYTES),
      );
      streamRangeIntoAccumulator(fd, tailStart, size, true, acc);
    }
  } finally {
    fs.closeSync(fd);
  }
  return acc.finalize();
}

export function parseCodexRolloutUsageText(
  headText: string,
  tailText: string,
  fallbackSessionId: string,
  fileMtimeMs: number,
): ParsedCodexRolloutUsage | null {
  const acc = createCodexAccumulator(fallbackSessionId, fileMtimeMs);
  for (const line of headText.split(/\r?\n/)) {
    acc.feedLine(line);
  }
  if (tailText !== headText) {
    for (const line of tailText.split(/\r?\n/)) {
      acc.feedLine(line);
    }
  }
  return acc.finalize();
}

interface DiscoveredFile {
  filePath: string;
  fileName: string;
  mtimeMs: number;
  size: number;
}

function walkCodexRolloutFiles(rootDir: string): DiscoveredFile[] {
  const files: DiscoveredFile[] = [];
  let scanned = 0;

  const walk = (dir: string, depth: number): void => {
    if (
      depth > MAX_CODEX_WALK_DEPTH ||
      scanned >= MAX_LOCAL_CODEX_SCAN_ENTRIES ||
      files.length >= MAX_LOCAL_CODEX_FILES
    ) {
      return;
    }
    let handle: fs.Dir;
    try {
      handle = fs.opendirSync(dir);
    } catch {
      return;
    }
    try {
      while (scanned < MAX_LOCAL_CODEX_SCAN_ENTRIES && files.length < MAX_LOCAL_CODEX_FILES) {
        const entry = handle.readSync();
        if (!entry) break;
        scanned += 1;
        if (entry.isSymbolicLink()) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath, depth + 1);
          continue;
        }
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".jsonl")) continue;
        try {
          const stat = fs.lstatSync(fullPath);
          if (stat.isSymbolicLink() || !stat.isFile()) continue;
          files.push({
            filePath: fullPath,
            fileName: entry.name,
            mtimeMs: Math.round(stat.mtimeMs),
            size: stat.size,
          });
        } catch {
          continue;
        }
      }
    } finally {
      handle.closeSync();
    }
  };

  walk(rootDir, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

function toCodexUpsert(
  host: HostRow,
  parsed: ParsedCodexRolloutUsage,
  mtimeMs: number,
  size: number,
): UsageLedgerUpsert {
  return {
    hostId: host.id,
    provider: "codex",
    sessionId: parsed.sessionId,
    hostName: host.config.name,
    workspacePath: workspaceLabelFromPath(parsed.cwd),
    title: parsed.title,
    model: parsed.model,
    models: parsed.models,
    parserVersion: PARSER_VERSION,
    turnCount: parsed.turnCount,
    inputTokens: parsed.inputTokens,
    cachedInputTokens: parsed.cachedInputTokens,
    cacheWriteTokens: parsed.cacheWriteTokens,
    outputTokens: parsed.outputTokens,
    reasoningTokens: parsed.reasoningTokens,
    totalTokens: parsed.totalTokens,
    nativeCostUsd: null,
    startedAt: parsed.startedAt,
    lastActivityAt: parsed.lastActivityAt,
    sourceMtimeMs: mtimeMs,
    sourceSize: size,
  };
}

function collectCodexRolloutRoots(codexHome: string): DiscoveredFile[] {
  const roots = [
    path.join(codexHome, "sessions"),
    path.join(codexHome, "archived_sessions"),
    path.join(codexHome, "archived"),
  ];
  const bySessionKey = new Map<string, DiscoveredFile>();
  for (const root of roots) {
    for (const file of walkCodexRolloutFiles(root)) {
      const key = extractCodexFilenameSessionId(file.fileName);
      const existing = bySessionKey.get(key);
      if (!existing || file.mtimeMs > existing.mtimeMs) {
        bySessionKey.set(key, file);
      }
    }
  }
  const combined = [...bySessionKey.values()];
  combined.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return combined.slice(0, MAX_LOCAL_CODEX_FILES);
}

export function collectLocalCodexUsage(
  host: HostRow,
  cursors: UsageCursorMap,
): HostCollectionResult {
  const codexHome = resolveLocalCodexHome(host.config.codexHome);
  const files = collectCodexRolloutRoots(codexHome);
  const sessions: UsageLedgerUpsert[] = [];
  const quotas: UsageQuotaUpsert[] = [];
  let skippedUnchanged = 0;

  for (const file of files) {
    const candidateId = extractCodexFilenameSessionId(file.fileName);
    const cursor = cursors[candidateId];
    if (cursor && cursor[0] === file.mtimeMs && cursor[1] === file.size) {
      skippedUnchanged += 1;
      continue;
    }
    try {
      const parsed = streamParseCodexRolloutFile(file.filePath, file.size, candidateId, file.mtimeMs);
      if (!parsed) continue;
      const metaCursor = cursors[parsed.sessionId];
      if (metaCursor && metaCursor[0] === file.mtimeMs && metaCursor[1] === file.size) {
        skippedUnchanged += 1;
        continue;
      }
      if (parsed.totalTokens > 0 || parsed.inputTokens > 0 || parsed.outputTokens > 0) {
        sessions.push(toCodexUpsert(host, parsed, file.mtimeMs, file.size));
      }
      if (parsed.rateLimits) {
        quotas.push({ hostId: host.id, provider: "codex", snapshot: parsed.rateLimits, sampledAt: parsed.rateLimits.sampledAt ?? parsed.lastActivityAt });
      }
    } catch {
      continue;
    }
  }

  return { sessions, quotas, skippedUnchanged, warnings: [] };
}

export function findLocalCodexLiveDetail(
  host: HostRow,
  sessionId: string,
): {
  upsert: UsageLedgerUpsert;
  quota?: UsageQuotaUpsert;
  contextWindow: { used: number | null; peakUsed: number | null; size: number | null } | null;
} | null {
  const codexHome = resolveLocalCodexHome(host.config.codexHome);
  const files = collectCodexRolloutRoots(codexHome);
  for (const file of files) {
    const candidateId = extractCodexFilenameSessionId(file.fileName);
    if (candidateId !== sessionId && !file.fileName.includes(sessionId)) continue;
    try {
      const parsed = streamParseCodexRolloutFile(file.filePath, file.size, candidateId, file.mtimeMs);
      if (!parsed || parsed.sessionId !== sessionId) continue;
      return {
        upsert: toCodexUpsert(host, parsed, file.mtimeMs, file.size),
        ...(parsed.rateLimits ? { quota: { hostId: host.id, provider: "codex", snapshot: parsed.rateLimits, sampledAt: parsed.rateLimits.sampledAt ?? parsed.lastActivityAt } } : {}),
        contextWindow: parsed.contextWindow,
      };
    } catch {
      continue;
    }
  }
  return null;
}
