import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_CANDIDATES, MAX_SCAN_ENTRIES } from "../claude/shared.js";
import type { HostRow } from "../db/hosts.js";
import { parseCodexRateLimits } from "../rollout.js";
import type { CodexRateLimitsSnapshot } from "../sessions.js";
import { sanitizeUsageText, workspaceLabelFromPath } from "./pricing.js";
import type {
  HostCollectionResult,
  UsageCursorMap,
  UsageLedgerUpsert,
  UsageQuotaUpsert,
} from "./types.js";

const MAX_CODEX_WALK_DEPTH = 4;
const CODEX_HEAD_BYTES = 16 * 1024;
const CODEX_TAIL_BYTES = 512 * 1024;
const UUID_SUFFIX_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export interface ParsedCodexRolloutUsage {
  sessionId: string;
  title: string;
  cwd: string | null;
  model: string | null;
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

function extractUserMessageTitle(content: unknown): string | null {
  if (typeof content === "string") return sanitizeUsageText(content, 120) || null;
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    const obj = recordOf(part);
    if (!obj) continue;
    const text = nonEmptyStr(obj.text);
    if (text) return sanitizeUsageText(text, 120) || null;
  }
  return null;
}

function readBoundedHeadAndTail(filePath: string, size: number): { head: string; tail: string } {
  const fd = fs.openSync(filePath, "r");
  try {
    if (size <= CODEX_TAIL_BYTES) {
      const buf = Buffer.alloc(size);
      const n = fs.readSync(fd, buf, 0, size, 0);
      const text = buf.subarray(0, n).toString("utf8");
      return { head: text, tail: text };
    }
    const headLen = Math.min(size, CODEX_HEAD_BYTES);
    const headBuf = Buffer.alloc(headLen);
    const headRead = fs.readSync(fd, headBuf, 0, headLen, 0);
    const head = headBuf.subarray(0, headRead).toString("utf8");

    const tailLen = Math.min(size, CODEX_TAIL_BYTES);
    const tailBuf = Buffer.alloc(tailLen);
    const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, size - tailLen));
    let tail = tailBuf.subarray(0, tailRead).toString("utf8");
    const firstNewline = tail.indexOf("\n");
    if (firstNewline >= 0) tail = tail.slice(firstNewline + 1);
    return { head, tail };
  } finally {
    fs.closeSync(fd);
  }
}

export function parseCodexRolloutUsageText(
  headText: string,
  tailText: string,
  fallbackSessionId: string,
  fileMtimeMs: number,
): ParsedCodexRolloutUsage | null {
  let sessionId = fallbackSessionId;
  let title = "";
  let cwd: string | null = null;
  let model: string | null = null;
  let turnCount = 0;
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
  let latestUsed: number | null = null;
  let peakUsed: number | null = null;
  let contextSize: number | null = null;

  const inspectLines = (text: string, isHeadPass: boolean): void => {
    for (const line of text.split(/\r?\n/)) {
      if (!line || line[0] !== "{") continue;
      let record: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        record = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      const ts = parseTimestampMs(record.timestamp);
      if (ts !== null) {
        startedAt = startedAt === null ? ts : Math.min(startedAt, ts);
        lastActivityAt = lastActivityAt === null ? ts : Math.max(lastActivityAt, ts);
      }

      const payload = recordOf(record.payload);
      if (!payload) continue;
      const topType = String(record.type ?? "");
      const payloadType = String(payload.type ?? "");

      if (topType === "session_meta" || payloadType === "session_meta") {
        const metaId = nonEmptyStr(payload.id);
        if (metaId) sessionId = metaId;
        const metaCwd = nonEmptyStr(payload.cwd);
        if (metaCwd) cwd = metaCwd;
        const metaModel = nonEmptyStr(payload.model ?? payload.model_name);
        if (metaModel) model = metaModel;
        const metaTitle = nonEmptyStr(payload.title);
        if (metaTitle && !title) title = sanitizeUsageText(metaTitle, 120);
        const metaTs = parseTimestampMs(payload.timestamp);
        if (metaTs !== null) {
          startedAt = startedAt === null ? metaTs : Math.min(startedAt, metaTs);
        }
        continue;
      }

      if (topType === "turn_context" || payloadType === "turn_context") {
        const turnModel = nonEmptyStr(payload.model ?? payload.model_name);
        if (turnModel) model = turnModel;
        const turnCwd = nonEmptyStr(payload.cwd);
        if (turnCwd && !cwd) cwd = turnCwd;
        continue;
      }

      if (isHeadPass && !title && payloadType === "message" && payload.role === "user") {
        const candidate = extractUserMessageTitle(payload.content);
        if (candidate) title = candidate;
      }

      if (isHeadPass && headText !== tailText) continue;

      if (payloadType === "task_started") {
        turnCount += 1;
        continue;
      }

      if (payloadType === "token_count") {
        const info = recordOf(payload.info);
        const tokenModel = nonEmptyStr(
          payload.model ?? payload.model_name ?? info?.model ?? info?.model_name,
        );
        if (tokenModel) model = tokenModel;

        const parsedRl = parseCodexRateLimits(payload.rate_limits, ts ?? fileMtimeMs);
        if (parsedRl) rateLimits = parsedRl;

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
            hasTokenSample = true;
            inputTokens = nonNegInt(totalUsage.input_tokens) ?? inputTokens;
            cachedInputTokens = nonNegInt(totalUsage.cached_input_tokens) ?? cachedInputTokens;
            cacheWriteTokens = nonNegInt(totalUsage.cache_write_input_tokens) ?? cacheWriteTokens;
            outputTokens = nonNegInt(totalUsage.output_tokens) ?? outputTokens;
            reasoningTokens = nonNegInt(totalUsage.reasoning_output_tokens) ?? reasoningTokens;
            const reportedTotal = nonNegInt(totalUsage.total_tokens);
            totalTokens = reportedTotal ?? inputTokens + outputTokens;
          }
        }
      }
    }
  };

  inspectLines(headText, true);
  if (tailText !== headText) {
    inspectLines(tailText, false);
  }

  if (!hasTokenSample && !rateLimits) return null;
  return {
    sessionId,
    title: title || "Codex session",
    cwd,
    model,
    turnCount: Math.max(turnCount, hasTokenSample ? 1 : 0),
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens: Math.max(totalTokens, inputTokens + outputTokens),
    startedAt,
    lastActivityAt: lastActivityAt ?? Math.round(fileMtimeMs),
    rateLimits,
    contextWindow:
      latestUsed !== null || contextSize !== null
        ? { used: latestUsed, peakUsed, size: contextSize }
        : null,
  };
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
    if (depth > MAX_CODEX_WALK_DEPTH || scanned >= MAX_SCAN_ENTRIES || files.length >= MAX_CANDIDATES) {
      return;
    }
    let handle: fs.Dir;
    try {
      handle = fs.opendirSync(dir);
    } catch {
      return;
    }
    try {
      while (scanned < MAX_SCAN_ENTRIES && files.length < MAX_CANDIDATES) {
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

export function collectLocalCodexUsage(
  host: HostRow,
  cursors: UsageCursorMap,
): HostCollectionResult {
  const codexHome = resolveLocalCodexHome(host.config.codexHome);
  const files = walkCodexRolloutFiles(path.join(codexHome, "sessions"));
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
      const { head, tail } = readBoundedHeadAndTail(file.filePath, file.size);
      const parsed = parseCodexRolloutUsageText(head, tail, candidateId, file.mtimeMs);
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
        quotas.push({
          hostId: host.id,
          provider: "codex",
          snapshot: parsed.rateLimits,
          sampledAt: parsed.rateLimits.sampledAt ?? parsed.lastActivityAt,
        });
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
  const files = walkCodexRolloutFiles(path.join(codexHome, "sessions"));
  for (const file of files) {
    const candidateId = extractCodexFilenameSessionId(file.fileName);
    if (candidateId !== sessionId && !file.fileName.includes(sessionId)) continue;
    try {
      const { head, tail } = readBoundedHeadAndTail(file.filePath, file.size);
      const parsed = parseCodexRolloutUsageText(head, tail, candidateId, file.mtimeMs);
      if (!parsed || parsed.sessionId !== sessionId) continue;
      return {
        upsert: toCodexUpsert(host, parsed, file.mtimeMs, file.size),
        ...(parsed.rateLimits
          ? {
              quota: {
                hostId: host.id,
                provider: "codex",
                snapshot: parsed.rateLimits,
                sampledAt: parsed.rateLimits.sampledAt ?? parsed.lastActivityAt,
              },
            }
          : {}),
        contextWindow: parsed.contextWindow,
      };
    } catch {
      continue;
    }
  }
  return null;
}
