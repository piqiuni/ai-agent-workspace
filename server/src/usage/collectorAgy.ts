import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { HostRow } from "../db/hosts.js";
import { stripInternalXmlWrappers } from "../sessions/titleSanitize.js";
import { sanitizeUsageText, workspaceLabelFromPath } from "./pricing.js";
import {
  USAGE_PARSER_VERSION,
  type HostCollectionResult,
  type UsageCursorMap,
  type UsageLedgerUpsert,
  type UsageModelUsageSlice,
} from "./types.js";

const MAX_LOCAL_AGY_CONVERSATIONS = 2000;
const MAX_AGY_SCAN_ENTRIES = 6000;
const AGY_CHUNK_BYTES = 64 * 1024;
const MAX_AGY_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_AGY_TITLE_CHARS = 72;

const MARKDOWN_LINK_RE = /\[([^\]\r\n]{1,120})\]\((?:file:\/\/\/[^)\r\n]+|https?:\/\/[^)\r\n]+|[^)\r\n]+)\)/gi;
const QUOTED_ABS_PATH_RE =
  /["'](?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|var|etc|tmp|opt|srv|mnt|root)\/)[^"'\r\n]{1,300}["']/gi;
const BACKSLASH_SEGMENT_RE = /[^\s"'`<>|]*\\[^\s"'`<>|]*/g;
const SWARM_ASSIGNMENT_RE = /\brecorded on the board as #\d+ for @([a-z0-9][a-z0-9_-]{0,31})\b/i;

export interface ParsedAgyTranscriptUsage {
  conversationId: string;
  sessionId: string;
  title: string;
  workspaceLabel: string | null;
  model: string | null;
  models: string[];
  modelUsage: UsageModelUsageSlice[];
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  startedAt: number | null;
  lastActivityAt: number;
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

export function resolveLocalAgyBrainDir(overrideDir?: string): string {
  if (overrideDir?.trim()) return expandHome(overrideDir.trim());
  const explicitBrain = process.env.ANTIGRAVITY_BRAIN_DIR?.trim();
  if (explicitBrain) return expandHome(explicitBrain);
  const agyHome = process.env.AGY_HOME?.trim();
  if (agyHome) {
    const expanded = expandHome(agyHome);
    if (path.basename(expanded).toLowerCase() === "brain") return expanded;
    const nestedBrain = path.join(expanded, "brain");
    try {
      if (fs.existsSync(nestedBrain)) return nestedBrain;
    } catch {
      /* ignore fs probe errors */
    }
    return expanded;
  }
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
}

function isWithinRoot(rootReal: string, targetReal: string): boolean {
  const normRoot = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
  const normTarget = process.platform === "win32" ? targetReal.toLowerCase() : targetReal;
  const rel = path.relative(normRoot, normTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function nonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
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
  return lower === "unknown" || lower === "null" || lower === "none" ? null : s.slice(0, 128);
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 100_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

function sanitizeAgyTitleCandidate(raw: string): string | null {
  const cleaned = stripInternalXmlWrappers(raw)
    .replace(MARKDOWN_LINK_RE, "$1")
    .replace(QUOTED_ABS_PATH_RE, "[path-redacted]")
    .replace(BACKSLASH_SEGMENT_RE, "[path-redacted]")
    .trim();
  if (!cleaned) return null;
  const firstLine = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("<"));
  if (!firstLine) return null;
  const redacted = sanitizeUsageText(firstLine, MAX_AGY_TITLE_CHARS);
  return !redacted || redacted === "[path-redacted]" || redacted === "[REDACTED]" ? null : redacted;
}

function createAgyAccumulator(conversationId: string, fileMtimeMs: number) {
  let explicitTitle: string | null = null;
  let userTitle: string | null = null;
  let swarmWorkerLabel: string | null = null;
  let workspaceLabel: string | null = null;
  let primaryModel: string | null = null;
  const observedModels = new Set<string>();
  const byModel = new Map<string, UsageModelUsageSlice>();
  let modelTurns = 0;
  let userTurns = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let directTotalTokens = 0;
  let startedAt: number | null = null;
  let lastActivityAt: number | null = null;

  const feedLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line || line[0] !== "{") return;
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      obj = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const ts = parseTimestampMs(obj.created_at ?? obj.timestamp);
    if (ts !== null) {
      if (startedAt === null || ts < startedAt) startedAt = ts;
      if (lastActivityAt === null || ts > lastActivityAt) lastActivityAt = ts;
    }
    if (!workspaceLabel) {
      const ws = nonEmptyStr(obj.workspace ?? obj.cwd ?? obj.project_path);
      if (ws) workspaceLabel = workspaceLabelFromPath(ws);
    }

    const source = typeof obj.source === "string" ? obj.source.toUpperCase() : "";
    const type = typeof obj.type === "string" ? obj.type.toUpperCase() : "";
    if (!explicitTitle && typeof obj.title === "string") {
      explicitTitle = sanitizeAgyTitleCandidate(obj.title);
    }
    if (source === "USER_EXPLICIT" || source === "USER" || type === "USER_INPUT") {
      userTurns += 1;
      if (!userTitle && typeof obj.content === "string") {
        userTitle = sanitizeAgyTitleCandidate(obj.content);
      }
    } else if (!swarmWorkerLabel && (source === "SYSTEM" || type === "SYSTEM_MESSAGE") && typeof obj.content === "string") {
      const match = obj.content.match(SWARM_ASSIGNMENT_RE);
      if (match?.[1]) swarmWorkerLabel = `AGY swarm · @${match[1].toLowerCase()}`;
    }

    const rowModel = validModelStr(obj.model ?? obj.model_name);
    if (rowModel) {
      primaryModel = rowModel;
      observedModels.add(rowModel);
    }

    const inTok = nonNegInt(obj.input_tokens ?? obj.inputTokens);
    const cacheRead = nonNegInt(obj.cache_read_tokens ?? obj.cached_input_tokens ?? obj.cacheReadTokens);
    const cacheWrite = nonNegInt(obj.cache_write_tokens ?? obj.cache_creation_input_tokens ?? obj.cacheWriteTokens);
    const outTok = nonNegInt(obj.output_tokens ?? obj.outputTokens);
    const reasonTok = nonNegInt(obj.reasoning_tokens ?? obj.reasoning_output_tokens ?? obj.reasoningTokens);
    const rowDirectTotal = nonNegInt(obj.total_tokens ?? obj.totalTokens);

    if (inTok > 0 || cacheRead > 0 || cacheWrite > 0 || outTok > 0 || rowDirectTotal > 0) {
      const rowTotal = Math.max(rowDirectTotal, inTok + cacheRead + cacheWrite + outTok);
      modelTurns += 1;
      inputTokens += inTok;
      cachedInputTokens += cacheRead;
      cacheWriteTokens += cacheWrite;
      outputTokens += outTok;
      reasoningTokens += reasonTok;
      directTotalTokens += rowTotal;
      const sliceModel = rowModel ?? primaryModel ?? "unknown";
      let slice = byModel.get(sliceModel);
      if (!slice) {
        slice = { model: sliceModel, turnCount: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
        byModel.set(sliceModel, slice);
      }
      slice.turnCount += 1;
      slice.inputTokens += inTok;
      slice.cachedInputTokens += cacheRead;
      slice.cacheWriteTokens += cacheWrite;
      slice.outputTokens += outTok;
      slice.reasoningTokens += reasonTok;
      slice.totalTokens += rowTotal;
    }
  };

  const finalize = (): ParsedAgyTranscriptUsage | null => {
    const totalTokens = Math.max(
      directTotalTokens,
      inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens,
    );
    if (totalTokens <= 0) return null;
    const rawSlices = [...byModel.values()].sort(
      (a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model),
    );
    const hasNamedSlice = rawSlices.some((s) => s.model !== "unknown");
    const modelUsage = hasNamedSlice ? rawSlices : [];
    const dominantModel =
      modelUsage.find((s) => s.model !== "unknown")?.model ?? primaryModel;
    return {
      conversationId,
      sessionId: `agy:${conversationId}`,
      title: explicitTitle || userTitle || swarmWorkerLabel || `AGY session ${conversationId.slice(0, 8)}`,
      workspaceLabel,
      model: dominantModel,
      models: [...observedModels],
      modelUsage,
      turnCount: Math.max(modelTurns, userTurns, 1),
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
      startedAt,
      lastActivityAt: lastActivityAt ?? fileMtimeMs,
    };
  };

  return { feedLine, finalize };
}

export function parseAgyTranscriptText(
  text: string,
  conversationId: string,
  fileMtimeMs = Date.now(),
): ParsedAgyTranscriptUsage | null {
  const acc = createAgyAccumulator(conversationId, fileMtimeMs);
  for (const line of text.split(/\r?\n/)) acc.feedLine(line);
  return acc.finalize();
}

function streamParseAgyTranscriptFile(
  filePath: string,
  fileSize: number,
  conversationId: string,
  fileMtimeMs: number,
): ParsedAgyTranscriptUsage | null {
  const acc = createAgyAccumulator(conversationId, fileMtimeMs);
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(AGY_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let offset = fileSize > MAX_AGY_SCAN_BYTES ? fileSize - MAX_AGY_SCAN_BYTES : 0;
    let dropFirstPartial = offset > 0;
    let carry = "";

    while (offset < fileSize) {
      const bytesRead = fs.readSync(fd, buf, 0, Math.min(AGY_CHUNK_BYTES, fileSize - offset), offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      const chunk = carry + decoder.write(buf.subarray(0, bytesRead));
      let start = 0;
      while (true) {
        const nl = chunk.indexOf("\n", start);
        if (nl < 0) break;
        const line = chunk.slice(start, nl);
        start = nl + 1;
        if (dropFirstPartial) { dropFirstPartial = false; continue; }
        acc.feedLine(line);
      }
      carry = chunk.slice(start);
    }

    const tail = carry + decoder.end();
    if (tail && !dropFirstPartial) acc.feedLine(tail);
    return acc.finalize();
  } finally {
    fs.closeSync(fd);
  }
}

interface DiscoveredAgyFile {
  conversationId: string;
  filePath: string;
  mtimeMs: number;
  size: number;
}

function safeResolveTranscriptFile(
  brainRoot: string,
  brainRootReal: string,
  conversationId: string,
): DiscoveredAgyFile | null {
  if (!conversationId || conversationId.startsWith(".") || /[\\/]|\.\./.test(conversationId)) {
    return null;
  }
  const convDir = path.join(brainRoot, conversationId);
  const sysDir = path.join(convDir, ".system_generated");
  const logsDir = path.join(sysDir, "logs");
  try {
    for (const dirPath of [convDir, sysDir, logsDir]) {
      const st = fs.lstatSync(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    }
    const candidates: DiscoveredAgyFile[] = [];
    for (const filename of ["transcript_full.jsonl", "transcript.jsonl"]) {
      const candidatePath = path.join(logsDir, filename);
      try {
        const fileStat = fs.lstatSync(candidatePath);
        if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size <= 0) continue;
        const realFile = fs.realpathSync(candidatePath);
        if (!isWithinRoot(brainRootReal, realFile)) continue;
        candidates.push({
          conversationId,
          filePath: realFile,
          mtimeMs: Math.round(fileStat.mtimeMs),
          size: fileStat.size,
        });
      } catch {
        continue;
      }
    }
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0]!;
    // Both transcript_full.jsonl and transcript.jsonl exist: prefer whichever is newer or larger.
    const [fullFile, compactFile] = candidates as [DiscoveredAgyFile, DiscoveredAgyFile];
    return fullFile.mtimeMs >= compactFile.mtimeMs || fullFile.size >= compactFile.size
      ? fullFile
      : compactFile;
  } catch {
    return null;
  }
}

function discoverLocalAgyTranscripts(brainRoot: string): DiscoveredAgyFile[] {
  let rootReal: string;
  let dirHandle: fs.Dir;
  try {
    const rootStat = fs.lstatSync(brainRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
    rootReal = fs.realpathSync(brainRoot);
    dirHandle = fs.opendirSync(brainRoot);
  } catch {
    return [];
  }

  const files: DiscoveredAgyFile[] = [];
  let scanned = 0;
  try {
    while (scanned < MAX_AGY_SCAN_ENTRIES && files.length < MAX_LOCAL_AGY_CONVERSATIONS) {
      const entry = dirHandle.readSync();
      if (!entry) break;
      scanned += 1;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const resolved = safeResolveTranscriptFile(brainRoot, rootReal, entry.name);
      if (resolved) files.push(resolved);
    }
  } finally {
    dirHandle.closeSync();
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

function toAgyUpsert(
  host: HostRow,
  parsed: ParsedAgyTranscriptUsage,
  mtimeMs: number,
  size: number,
): UsageLedgerUpsert {
  return {
    hostId: host.id,
    provider: "agy",
    sessionId: parsed.sessionId,
    hostName: host.config.name,
    workspacePath: parsed.workspaceLabel,
    title: parsed.title,
    model: parsed.model,
    models: parsed.models,
    modelUsage: parsed.modelUsage,
    parserVersion: USAGE_PARSER_VERSION,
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

export function collectLocalAgyUsage(
  host: HostRow,
  cursors: UsageCursorMap,
  overrideBrainDir?: string,
): HostCollectionResult {
  const files = discoverLocalAgyTranscripts(resolveLocalAgyBrainDir(overrideBrainDir));
  const sessions: UsageLedgerUpsert[] = [];
  let skippedUnchanged = 0;

  for (const file of files) {
    const cursor = cursors[`agy:${file.conversationId}`];
    if (cursor && cursor[0] === file.mtimeMs && cursor[1] === file.size) {
      skippedUnchanged += 1;
      continue;
    }
    try {
      const parsed = streamParseAgyTranscriptFile(file.filePath, file.size, file.conversationId, file.mtimeMs);
      if (parsed) sessions.push(toAgyUpsert(host, parsed, file.mtimeMs, file.size));
    } catch {
      continue;
    }
  }

  return { sessions, quotas: [], skippedUnchanged, warnings: [] };
}

export function findLocalAgyLiveDetail(
  host: HostRow,
  sessionId: string,
  overrideBrainDir?: string,
): {
  upsert: UsageLedgerUpsert;
  contextWindow: { used: number | null; peakUsed: number | null; size: number | null } | null;
} | null {
  const convId = sessionId.startsWith("agy:") ? sessionId.slice("agy:".length) : sessionId;
  const brainRoot = resolveLocalAgyBrainDir(overrideBrainDir);
  let rootReal: string;
  try {
    const rootStat = fs.lstatSync(brainRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
    rootReal = fs.realpathSync(brainRoot);
  } catch {
    return null;
  }

  const resolved = safeResolveTranscriptFile(brainRoot, rootReal, convId);
  if (!resolved) return null;
  try {
    const parsed = streamParseAgyTranscriptFile(resolved.filePath, resolved.size, resolved.conversationId, resolved.mtimeMs);
    return parsed ? { upsert: toAgyUpsert(host, parsed, resolved.mtimeMs, resolved.size), contextWindow: null } : null;
  } catch {
    return null;
  }
}
