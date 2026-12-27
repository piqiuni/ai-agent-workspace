import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import { isHarnessContextItem } from "../chatProjection.js";
import type { HostRow } from "../db/hosts.js";
import { parseCodexRateLimits } from "../rollout.js";
import { isHarnessTitlePreamble, stripInternalXmlWrappers } from "../sessions/titleSanitize.js";
import type { CodexRateLimitsSnapshot } from "../sessions.js";
import { sanitizeUsageText, workspaceLabelFromPath } from "./pricing.js";
import {
  USAGE_PARSER_VERSION,
  type HostCollectionResult,
  type UsageCursorMap,
  type UsageLedgerUpsert,
  type UsageModelUsageSlice,
  type UsageQuotaUpsert,
} from "./types.js";

export const PARSER_VERSION = USAGE_PARSER_VERSION;

const MAX_CODEX_WALK_DEPTH = 4;
const MAX_LOCAL_CODEX_FILES = 2000;
const MAX_LOCAL_CODEX_SCAN_ENTRIES = 12_000;
const CODEX_CHUNK_BYTES = 64 * 1024;
const CODEX_FAST_HEAD_BYTES = 64 * 1024;
const CODEX_FAST_TAIL_BYTES = 256 * 1024;
const CODEX_SOFT_DEADLINE_MS = 22_000;
const UUID_SUFFIX_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export interface ParsedCodexRolloutUsage {
  sessionId: string;
  title: string;
  cwd: string | null;
  model: string | null;
  models: string[];
  modelUsage?: UsageModelUsageSlice[];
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
  const text = stripInternalXmlWrappers(raw);
  if (!text || isHarnessTitlePreamble(text)) {
    return null;
  }
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("<") && !isHarnessTitlePreamble(l));
  if (lines.length === 0) return null;
  const candidate = lines.join(" ").replace(/\s+/g, " ").trim();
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

function extractModelCandidate(record: Record<string, unknown>, payload: Record<string, unknown>): string | null {
  const info = recordOf(payload.info);
  const infoMeta = recordOf(info?.metadata);
  const settings = recordOf(payload.settings);
  const threadSettings = recordOf(payload.thread_settings);
  const baseProv = recordOf(recordOf(payload.base_instructions)?.provenance);
  const stateCollab = recordOf(recordOf(payload.state)?.collaboration_mode);
  const collab = recordOf(payload.collaboration_mode);
  const collabSettings = recordOf(collab?.settings);
  const usage = recordOf(payload.usage);
  const metadata = recordOf(payload.metadata);
  const recordMeta = recordOf(record.metadata);
  const config = recordOf(payload.config);
  const response = recordOf(payload.response);
  return (
    validModelStr(payload.model ?? payload.model_name ?? payload.model_slug ?? payload.model_id ?? payload.default_model) ??
    validModelStr(baseProv?.model ?? stateCollab?.model ?? collab?.model ?? collabSettings?.model) ??
    validModelStr(info?.model ?? info?.model_name ?? info?.model_slug ?? info?.model_id ?? infoMeta?.model ?? infoMeta?.model_name) ??
    validModelStr(settings?.model ?? settings?.model_name ?? threadSettings?.model ?? threadSettings?.model_name) ??
    validModelStr(usage?.model ?? metadata?.model ?? metadata?.model_name ?? config?.model ?? config?.model_name) ??
    validModelStr(response?.model ?? response?.model_name ?? recordOf(payload.message)?.model ?? recordOf(payload.turn_context)?.model ?? recordOf(payload.turn_context)?.model_name) ??
    validModelStr(recordOf(payload.item)?.model ?? recordOf(payload.turn)?.model ?? recordMeta?.model ?? recordMeta?.model_name) ??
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
  const byModel = new Map<string, UsageModelUsageSlice>();
  const recordModel = (candidate: string | null): void => {
    if (!candidate) return;
    model = candidate; observedModels.add(candidate);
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
    const nextIn = nonNegInt(usageObj.input_tokens) ?? inputTokens;
    const nextCached = nonNegInt(usageObj.cached_input_tokens) ?? cachedInputTokens;
    const nextWrite = nonNegInt(usageObj.cache_write_input_tokens ?? usageObj.cache_creation_input_tokens) ?? cacheWriteTokens;
    const nextOut = nonNegInt(usageObj.output_tokens) ?? outputTokens;
    const nextReason = nonNegInt(usageObj.reasoning_output_tokens ?? usageObj.reasoning_tokens) ?? reasoningTokens;
    const nextTot = nonNegInt(usageObj.total_tokens) ?? (nextIn + nextOut);
    const dIn = Math.max(0, nextIn - inputTokens), dCached = Math.max(0, nextCached - cachedInputTokens);
    const dWrite = Math.max(0, nextWrite - cacheWriteTokens), dOut = Math.max(0, nextOut - outputTokens);
    const dReason = Math.max(0, nextReason - reasoningTokens), dTot = Math.max(0, nextTot - totalTokens, dIn + dOut);
    if (dTot > 0 || dIn > 0 || dOut > 0) {
      const sliceModel = model ?? "unknown";
      let slice = byModel.get(sliceModel);
      if (!slice) { slice = { model: sliceModel, turnCount: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 }; byModel.set(sliceModel, slice); }
      slice.turnCount += 1; slice.inputTokens += dIn; slice.cachedInputTokens += dCached;
      slice.cacheWriteTokens += dWrite; slice.outputTokens += dOut; slice.reasoningTokens += dReason; slice.totalTokens += dTot;
    }
    inputTokens = nextIn; cachedInputTokens = nextCached; cacheWriteTokens = nextWrite;
    outputTokens = nextOut; reasoningTokens = nextReason; totalTokens = nextTot;
  };

  const feedLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line || line[0] !== "{") return;
    if (
      userTitle &&
      line.includes("\"response_item\"") &&
      !line.includes("\"token_count\"") &&
      !line.includes("\"token_usage_record\"") &&
      !line.includes("\"session_meta\"") &&
      !line.includes("\"turn_context\"") &&
      !line.includes("\"thread_settings_applied\"")
    ) {
      return;
    }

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
      const recordUsage =
        recordOf(payload.thread_token_usage) ??
        recordOf(payload.turn_token_usage) ??
        recordOf(payload.usage);
      const isUsageRecord = payloadType === "token_usage_record" || topType === "token_usage_record";
      if (isUsageRecord) {
        if (recordUsage) applyTotalUsage(recordUsage);
        else if (nonNegInt(payload.input_tokens) !== null || nonNegInt(payload.output_tokens) !== null) applyTotalUsage(payload);
      } else if (info) {
        const used = nonNegInt(recordOf(info.last_token_usage)?.input_tokens);
        if (used !== null) { latestUsed = used; peakUsed = peakUsed === null ? used : Math.max(peakUsed, used); }
        const win = positiveInt(info.model_context_window);
        if (win !== null) contextSize = win;
        const totalUsage = recordOf(info.total_token_usage);
        if (totalUsage) applyTotalUsage(totalUsage);
        else if (nonNegInt(info.input_tokens) !== null || nonNegInt(info.output_tokens) !== null) applyTotalUsage(info);
      } else if (recordUsage) {
        applyTotalUsage(recordUsage);
      } else if (nonNegInt(payload.input_tokens) !== null || nonNegInt(payload.output_tokens) !== null) {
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

    const rawSlices = [...byModel.values()].sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model));
    const modelUsage = rawSlices.some((s) => s.model !== "unknown") ? rawSlices : [];
    const dominantModel = modelUsage.find((s) => s.model !== "unknown")?.model ?? model;
    return {
      sessionId, title: explicitTitle || userTitle || "Codex session", cwd,
      model: dominantModel, models: [...observedModels], modelUsage, turnCount: resolvedTurns,
      inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens,
      totalTokens: Math.max(totalTokens, inputTokens + outputTokens),
      startedAt: resolvedStarted, lastActivityAt: resolvedLast, rateLimits,
      rateLimitMode: rateLimits?.primary || rateLimits?.secondary ? "subscription" : sawNullRateLimits ? "api-key" : null,
      contextWindow: latestUsed !== null || contextSize !== null ? { used: latestUsed, peakUsed, size: contextSize } : null,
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
    if (offset > CODEX_FAST_HEAD_BYTES && carry.length > CODEX_FAST_TAIL_BYTES) {
      carry = "";
      skippedPartial = false;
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
    streamRangeIntoAccumulator(fd, 0, size, false, acc);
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
    const dirs: Array<{ name: string; path: string }> = [];
    try {
      while (scanned < MAX_LOCAL_CODEX_SCAN_ENTRIES && files.length < MAX_LOCAL_CODEX_FILES) {
        const entry = handle.readSync();
        if (!entry) break;
        scanned += 1;
        if (entry.isSymbolicLink()) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          dirs.push({ name: entry.name, path: fullPath });
          continue;
        }
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".jsonl")) continue;
        try {
          const stat = fs.lstatSync(fullPath);
          if (stat.isSymbolicLink() || !stat.isFile()) continue;
          files.push({ filePath: fullPath, fileName: entry.name, mtimeMs: Math.round(stat.mtimeMs), size: stat.size });
        } catch {
          continue;
        }
      }
    } finally {
      handle.closeSync();
    }
    dirs.sort((a, b) => b.name.localeCompare(a.name));
    for (const sub of dirs) walk(sub.path, depth + 1);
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
    modelUsage: parsed.modelUsage ?? [],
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

function findHighestSqliteFile(codexHome: string, prefix: string): string | null {
  const re = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`, "i");
  let bestPath: string | null = null;
  let bestNum = -1;
  try {
    for (const entry of fs.readdirSync(codexHome, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const match = entry.name.match(re);
      if (!match) continue;
      const num = Number.parseInt(match[1]!, 10);
      if (num >= bestNum) {
        bestNum = num;
        bestPath = path.join(codexHome, entry.name);
      }
    }
  } catch {
    return null;
  }
  return bestPath;
}

function loadCodexTurnCounts(codexHome: string): Map<string, number> {
  const counts = new Map<string, number>();
  const historyDb = findHighestSqliteFile(codexHome, "thread_history");
  if (!historyDb) return counts;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(historyDb, { readOnly: true });
    for (const row of db.prepare("SELECT thread_id, COUNT(*) AS cnt FROM thread_turns GROUP BY thread_id").all() as Array<Record<string, unknown>>) {
      const id = nonEmptyStr(row.thread_id);
      const cnt = nonNegInt(row.cnt);
      if (id && cnt && cnt > 0) counts.set(id, cnt);
    }
  } catch {
    /* optional table/schema */
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return counts;
}

function collectCodexSqliteFallback(
  host: HostRow,
  codexHome: string,
  cursors: UsageCursorMap,
  sessions: UsageLedgerUpsert[],
): number {
  const stateDb = findHighestSqliteFile(codexHome, "state");
  if (!stateDb) return 0;
  const bySession = new Map(sessions.map((s) => [s.sessionId, s]));
  const turnCounts = loadCodexTurnCounts(codexHome);
  let skipped = 0;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(stateDb, { readOnly: true });
    const cols = new Set(
      (db.prepare("PRAGMA table_info(threads)").all() as Array<{ name?: string }>)
        .map((r) => String(r.name ?? "")),
    );
    if (!cols.has("id") || !cols.has("tokens_used")) return 0;
    const pick = (name: string) => (cols.has(name) ? name : `NULL AS ${name}`);
    const sql = `SELECT id, tokens_used, ${pick("model")}, ${pick("cwd")}, ${pick("title")}, ${pick("name")}, ${pick("first_user_message")}, ${pick("created_at")}, ${pick("created_at_ms")}, ${pick("updated_at")}, ${pick("updated_at_ms")} FROM threads WHERE tokens_used > 0`;
    for (const row of db.prepare(sql).all() as Array<Record<string, unknown>>) {
      const id = nonEmptyStr(row.id);
      const tokensUsed = nonNegInt(row.tokens_used);
      if (!id || !tokensUsed || tokensUsed <= 0) continue;
      const model = validModelStr(row.model);
      const turns = turnCounts.get(id) ?? 1;
      const existing = bySession.get(id);
      if (existing) {
        if (!existing.model && model) {
          existing.model = model;
          existing.models = existing.models?.length ? [...new Set([...existing.models, model])] : [model];
        }
        if (turns > existing.turnCount) existing.turnCount = turns;
        continue;
      }
      const updatedMs = parseTimestampMs(row.updated_at_ms ?? row.updated_at) ?? Date.now();
      const startedMs = parseTimestampMs(row.created_at_ms ?? row.created_at);
      const cur = cursors[id];
      if (cur && cur[0] === updatedMs && cur[1] === tokensUsed) {
        skipped += 1;
        continue;
      }
      const title = cleanCodexTitleCandidate(nonEmptyStr(row.title ?? row.name ?? row.first_user_message) ?? "") ?? "Codex session";
      sessions.push({
        hostId: host.id, provider: "codex", sessionId: id, hostName: host.config.name,
        workspacePath: workspaceLabelFromPath(nonEmptyStr(row.cwd)), title, model, models: model ? [model] : [],
        parserVersion: PARSER_VERSION, turnCount: Math.max(1, turns),
        inputTokens: tokensUsed, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: tokensUsed,
        nativeCostUsd: null, startedAt: startedMs, lastActivityAt: updatedMs, sourceMtimeMs: updatedMs, sourceSize: tokensUsed,
      });
    }
  } catch {
    /* read-only SQLite fallback is best-effort */
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return skipped;
}

export function collectLocalCodexUsage(
  host: HostRow,
  cursors: UsageCursorMap,
  options: { softDeadlineMs?: number } = {},
): HostCollectionResult {
  const codexHome = resolveLocalCodexHome(host.config.codexHome);
  const files = collectCodexRolloutRoots(codexHome);
  const sessions: UsageLedgerUpsert[] = [];
  const quotas: UsageQuotaUpsert[] = [];
  const warnings: HostCollectionResult["warnings"] = [];
  const deadline = Date.now() + (options.softDeadlineMs ?? CODEX_SOFT_DEADLINE_MS);
  let skippedUnchanged = 0;

  for (const file of files) {
    if (Date.now() >= deadline) {
      warnings.push({
        hostId: host.id,
        hostName: sanitizeUsageText(host.config.name, 80) || host.id,
        code: "partial_scan",
        message: "Local Codex usage scan hit soft deadline and flushed partial results",
      });
      break;
    }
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

  if (Date.now() < deadline) {
    skippedUnchanged += collectCodexSqliteFallback(host, codexHome, cursors, sessions);
  }

  return { sessions, quotas, skippedUnchanged, warnings };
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
