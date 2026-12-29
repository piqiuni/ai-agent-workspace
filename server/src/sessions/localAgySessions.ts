import fs from "node:fs";
import path from "node:path";
import { BoundedCache } from "../boundedCache.js";
import { resolveLocalAgyBrainDir } from "../usage/collectorAgy.js";
import { sanitizeUsageText } from "../usage/pricing.js";
import {
  type AgySummaryDbRow,
  isWithinRootPath,
  loadAgySummariesDbMap,
  loadAgySummaryDbRow,
  MAX_AGY_FULL_TRANSCRIPT_BYTES,
  nonEmptyStr,
  nonNegInt,
  parseEpochMs,
  readJsonlLinesBounded,
  recordOf,
  unwrapToolArgs,
} from "./localSessionUtils.js";
import { findLocalPaseoAgentForUnderlying } from "./localPaseoSessions.js";
import {
  isPaseoAgentActivelyRunning,
  PASEO_RUNNING_STALE_MS,
} from "./paseoMerge.js";
import type { SessionExternalActivityEvidence } from "./ownershipEvidence.js";
import {
  applyLocalAgyTranscriptLine,
  buildLocalAgyReadResult,
  cleanAgyUserText,
  createLocalAgyTranscriptState,
  detectAgySubagentMarker,
  extractAgyCwdFromText,
  extractAgyTitleFromText,
  isAgyStepOpenTurn,
  readAgyTranscriptLinesBounded,
  resolveAgyTranscriptCandidate,
  SWARM_ASSIGNMENT_RE,
  type LocalAgyTranscriptState,
} from "./localAgyTranscript.js";
import type { SessionReadResult, SessionSummary } from "./types.js";

export {
  applyLocalAgyTranscriptLine,
  buildLocalAgyReadResult,
  createLocalAgyTranscriptState,
  MAX_AGY_FULL_TRANSCRIPT_BYTES,
  readAgyTranscriptLinesBounded,
  resolveAgyTranscriptCandidate,
  resolveLocalAgyBrainDir,
  type LocalAgyTranscriptState,
};

export const LOCAL_AGY_SOURCE = "agy-local";
export const EXTERNAL_ACTIVE_WINDOW_MS = 10_000;
export const HUB_TURN_GRACE_WINDOW_MS = 12_000;

const MAX_CONVERSATIONS = 400;
const MAX_SCAN_ENTRIES = 6000;
const MAX_SUMMARY_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_TRANSCRIPT_SCAN_BYTES = MAX_AGY_FULL_TRANSCRIPT_BYTES;
const MAX_TITLE_CHARS = 100;
const MAX_PREVIEW_CHARS = 180;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;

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
  externalBusy: boolean;
  canDirectResume: true;
}

export interface ResolvedTranscriptFile {
  conversationId: string;
  filePath: string;
  mtimeMs: number;
  size: number;
}

export interface LocalAgyBusyInspection {
  conversationId: string;
  filePath: string;
  mtimeMs: number;
  size: number;
  cwd: string | null;
  hubActive: boolean;
  externalBusy: boolean;
  busy: boolean;
  reason: "hub_active" | "paseo_running" | "transcript_active" | null;
  externalActivity: SessionExternalActivityEvidence | null;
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

interface SummaryCacheEntry {
  mtimeMs: number;
  size: number;
  summary: LocalAgySessionSummary;
  hasOpenTurn: boolean;
}

export interface LocalAgyTurnErrorEvent {
  conversationId: string;
  code: string;
  message: string;
  at: number;
}

const summaryCache = new BoundedCache<string, SummaryCacheEntry>({ maxEntries: 2048 });
const transcriptStateCache = new BoundedCache<
  string,
  { mtimeMs: number; size: number; state: LocalAgyTranscriptState }
>({ maxEntries: 32 });
const activeHubTurns = new Set<string>();
const recentHubTurnEndedAt = new Map<string, number>();
const hubActivityListeners = new Map<string, Set<() => void>>();
const hubErrorListeners = new Map<string, Set<(event: LocalAgyTurnErrorEvent) => void>>();

function bareConversationId(conversationId: string): string {
  return conversationId.startsWith("agy:") ? conversationId.slice(4) : conversationId;
}

export function isLocalAgyHubTurnActive(conversationId: string): boolean {
  return activeHubTurns.has(bareConversationId(conversationId));
}

export function isWithinLocalAgyHubGraceWindow(conversationId: string, now = Date.now()): boolean {
  const bare = bareConversationId(conversationId);
  const endedAt = recentHubTurnEndedAt.get(bare);
  if (endedAt === undefined) return false;
  if (now - endedAt < HUB_TURN_GRACE_WINDOW_MS) return true;
  recentHubTurnEndedAt.delete(bare);
  return false;
}

export function clearLocalAgyHubTurnGrace(conversationId: string): void {
  recentHubTurnEndedAt.delete(bareConversationId(conversationId));
}

export function setLocalAgyHubTurnActive(
  conversationId: string,
  active: boolean,
  now = Date.now(),
): void {
  const bare = bareConversationId(conversationId);
  if (active) {
    activeHubTurns.add(bare);
    recentHubTurnEndedAt.delete(bare);
  } else {
    activeHubTurns.delete(bare);
    recentHubTurnEndedAt.set(bare, now);
    if (recentHubTurnEndedAt.size > 2048) {
      for (const [key, endedAt] of recentHubTurnEndedAt.entries()) {
        if (now - endedAt >= HUB_TURN_GRACE_WINDOW_MS) recentHubTurnEndedAt.delete(key);
      }
    }
  }
  const listeners = hubActivityListeners.get(bare);
  if (listeners) {
    for (const listener of listeners) {
      try { listener(); } catch { /* ignore listener errors */ }
    }
  }
}

export function emitLocalAgyTurnError(event: LocalAgyTurnErrorEvent): void {
  const bare = bareConversationId(event.conversationId);
  const listeners = hubErrorListeners.get(bare);
  if (!listeners) return;
  for (const listener of listeners) {
    try { listener({ ...event, conversationId: bare }); } catch { /* ignore listener errors */ }
  }
}

export function subscribeLocalAgyTurnErrors(
  conversationId: string,
  listener: (event: LocalAgyTurnErrorEvent) => void,
): () => void {
  const bare = bareConversationId(conversationId);
  let set = hubErrorListeners.get(bare);
  if (!set) {
    set = new Set();
    hubErrorListeners.set(bare, set);
  }
  set.add(listener);
  return () => {
    const current = hubErrorListeners.get(bare);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) hubErrorListeners.delete(bare);
  };
}

export function subscribeLocalAgyHubActivity(conversationId: string, listener: () => void): () => void {
  const bare = bareConversationId(conversationId);
  let set = hubActivityListeners.get(bare);
  if (!set) {
    set = new Set();
    hubActivityListeners.set(bare, set);
  }
  set.add(listener);
  return () => {
    const current = hubActivityListeners.get(bare);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) hubActivityListeners.delete(bare);
  };
}

function resolveTranscriptFile(
  brainRoot: string,
  brainRootReal: string,
  conversationId: string,
  preferFull = true,
): ResolvedTranscriptFile | null {
  if (!SAFE_ID_RE.test(conversationId) || conversationId.includes("..")) return null;
  const convDir = path.join(brainRoot, conversationId);
  const sysDir = path.join(convDir, ".system_generated");
  const logsDir = path.join(sysDir, "logs");
  try {
    for (const dirPath of [convDir, sysDir, logsDir]) {
      const st = fs.lstatSync(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    }
    const candidate = resolveAgyTranscriptCandidate(logsDir, brainRootReal, { preferFull });
    if (!candidate) return null;
    return {
      conversationId,
      filePath: candidate.filePath,
      mtimeMs: candidate.mtimeMs,
      size: candidate.size,
    };
  } catch {
    return null;
  }
}

export function resolveLocalAgyTranscriptFile(
  rawSessionId: string,
  options: { brainDir?: string } = {},
): ResolvedTranscriptFile {
  const conversationId = rawSessionId.startsWith("agy:") ? rawSessionId.slice("agy:".length) : rawSessionId;
  if (!SAFE_ID_RE.test(conversationId) || conversationId.includes("..")) {
    throw new LocalAgySessionError("invalid AGY conversation id", 400, "validation_failed");
  }
  const brainRoot = resolveLocalAgyBrainDir(options.brainDir);
  let rootReal: string;
  try {
    const stat = fs.lstatSync(brainRoot);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new LocalAgySessionError("AGY conversation not found", 404, "not_found");
    }
    rootReal = fs.realpathSync(brainRoot);
  } catch (error) {
    if (error instanceof LocalAgySessionError) throw error;
    throw new LocalAgySessionError("AGY conversation not found", 404, "not_found");
  }
  const file = resolveTranscriptFile(brainRoot, rootReal, conversationId);
  if (!file) throw new LocalAgySessionError("AGY conversation not found", 404, "not_found");
  return file;
}

export function evaluateLocalAgyRuntimeActivity(options: {
  conversationId: string;
  fileMtimeMs: number;
  hasOpenTurn: boolean;
  lastExternalGrowthAt?: number | null;
  lastGrowthAt?: number | null;
  paseoDir?: string;
  now?: number;
}): {
  status: "running" | "idle";
  liveOwner: "hub" | "external" | null;
  ownership: "hub-owned" | "native-external";
  externalBusy: boolean;
  reason: "hub_active" | "paseo_running" | "transcript_active" | null;
  externalActivity: SessionExternalActivityEvidence | null;
} {
  const now = options.now ?? Date.now();
  if (isLocalAgyHubTurnActive(options.conversationId)) {
    return {
      status: "running",
      liveOwner: "hub",
      ownership: "hub-owned",
      externalBusy: false,
      reason: "hub_active",
      externalActivity: null,
    };
  }
  const paseo = findLocalPaseoAgentForUnderlying("agy", options.conversationId, { paseoDir: options.paseoDir });
  if (isPaseoAgentActivelyRunning(paseo, null, now)) {
    const observedAt = paseo?.updatedAt ?? now;
    return {
      status: "running",
      liveOwner: "external",
      ownership: "native-external",
      externalBusy: true,
      reason: "paseo_running",
      externalActivity: {
        source: "paseo-metadata",
        observedAt,
        expiresAt: observedAt + PASEO_RUNNING_STALE_MS,
      },
    };
  }
  const inHubGrace = isWithinLocalAgyHubGraceWindow(options.conversationId, now);
  const externalGrowthAt =
    options.lastExternalGrowthAt !== undefined
      ? options.lastExternalGrowthAt
      : inHubGrace
        ? null
        : options.lastGrowthAt;
  const recentGrowth =
    typeof externalGrowthAt === "number" &&
    externalGrowthAt > 0 &&
    now - externalGrowthAt < EXTERNAL_ACTIVE_WINDOW_MS;
  const recentMtime = !inHubGrace && now - options.fileMtimeMs < EXTERNAL_ACTIVE_WINDOW_MS;
  if (recentGrowth || (recentMtime && options.hasOpenTurn)) {
    const observedAt =
      typeof externalGrowthAt === "number" && externalGrowthAt > 0
        ? externalGrowthAt
        : options.fileMtimeMs;
    return {
      status: "running",
      liveOwner: "external",
      ownership: "native-external",
      externalBusy: true,
      reason: "transcript_active",
      externalActivity: {
        source: "agy-transcript",
        observedAt,
        expiresAt: observedAt + EXTERNAL_ACTIVE_WINDOW_MS,
      },
    };
  }
  return {
    status: "idle",
    liveOwner: null,
    ownership: "native-external",
    externalBusy: false,
    reason: null,
    externalActivity: null,
  };
}

function parseLocalAgySummary(
  file: ResolvedTranscriptFile,
  dbMeta: AgySummaryDbRow | undefined,
  options: { paseoDir?: string; now?: number } = {},
): { summary: LocalAgySessionSummary; hasOpenTurn: boolean } | null {
  let explicitTitle: string | null = null;
  let userTitle: string | null = null;
  let swarmLabel: string | null = null;
  let hasSubagentEnvelope = false;
  let preview = "";
  let cwd: string | null = dbMeta?.cwd ?? null;
  let model: string | null = null;
  let createdAt: number | null = null;
  let updatedAt: number | null = null;
  let numSteps = 0;
  let userTurns = 0;
  let modelTurns = 0;
  let hasOpenTurn = false;
  const tokenUsage: LocalAgyTokenUsage = {
    inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0,
    outputTokens: 0, reasoningTokens: 0, totalTokens: 0,
  };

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
    if (!cwd) {
      cwd = nonEmptyStr(obj.cwd ?? obj.workspace ?? obj.project_path) ??
        (typeof obj.content === "string" ? extractAgyCwdFromText(obj.content) : null);
    }
    if (!cwd && Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls) {
        const args = unwrapToolArgs(recordOf(tc)?.args);
        const candidate = nonEmptyStr(args?.Path ?? args?.CommandLine ?? args?.Cwd);
        if (candidate) { cwd = extractAgyCwdFromText(candidate); if (cwd) break; }
      }
    }
    const source = typeof obj.source === "string" ? obj.source.toUpperCase() : "";
    const type = typeof obj.type === "string" ? obj.type.toUpperCase() : "";
    hasOpenTurn = isAgyStepOpenTurn(obj, source, type);
    if (!explicitTitle && typeof obj.title === "string") explicitTitle = extractAgyTitleFromText(obj.title);
    if (source === "USER_EXPLICIT" || source === "USER" || type === "USER_INPUT") {
      userTurns += 1;
      if (typeof obj.content === "string") {
        if (!userTitle) userTitle = extractAgyTitleFromText(obj.content);
        if (!preview) preview = cleanAgyUserText(obj.content).slice(0, MAX_PREVIEW_CHARS);
      }
    } else if ((source === "SYSTEM" || type === "SYSTEM_MESSAGE") && typeof obj.content === "string") {
      if (!swarmLabel) {
        const m = obj.content.match(SWARM_ASSIGNMENT_RE);
        if (m?.[1]) swarmLabel = `AGY swarm · @${m[1].toLowerCase()}`;
      }
      if (!hasSubagentEnvelope && detectAgySubagentMarker(obj.content)) {
        hasSubagentEnvelope = true;
      }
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
  const activity = evaluateLocalAgyRuntimeActivity({
    conversationId: file.conversationId,
    fileMtimeMs: file.mtimeMs,
    hasOpenTurn,
    paseoDir: options.paseoDir,
    now: options.now,
  });
  const title =
    explicitTitle ||
    userTitle ||
    (dbMeta?.title ? extractAgyTitleFromText(dbMeta.title) : null) ||
    swarmLabel ||
    `AGY · ${file.conversationId.slice(0, 8)}`;

  return {
    hasOpenTurn,
    summary: {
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
      status: activity.status,
      model,
      reasoningEffort: null,
      preview: preview || dbMeta?.preview || null,
      liveOwner: activity.liveOwner,
      ownership: activity.ownership,
      externalBusy: activity.externalBusy,
      externalActivity: activity.externalActivity,
      canDirectResume: true,
      rolloutPath: null,
      archived: Boolean(dbMeta?.archived),
      internal:
        Boolean(dbMeta?.parentConversationId) ||
        dbMeta?.internal === true ||
        (userTurns === 0 && (Boolean(swarmLabel) || hasSubagentEnvelope)),
      numSteps,
      turnCount: Math.max(userTurns, modelTurns, 1),
      tokenUsage,
    },
  };
}

export function discoverLocalAgySessions(
  options: { brainDir?: string; paseoDir?: string; search?: string | null; limit?: number; includeInternal?: boolean; now?: number } = {},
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
    while (scanned < MAX_SCAN_ENTRIES) {
      const entry = dirHandle.readSync();
      if (!entry) break;
      scanned += 1;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const resolved = resolveTranscriptFile(brainRoot, rootReal, entry.name, false);
      if (resolved) files.push(resolved);
    }
  } finally {
    dirHandle.closeSync();
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const topFiles = files.slice(0, MAX_CONVERSATIONS);
  const dbMetaMap = loadAgySummariesDbMap(brainRoot);
  const needle = options.search?.trim().toLowerCase() ?? "";
  const limit = Math.min(Math.max(Number(options.limit ?? 200) || 200, 1), MAX_CONVERSATIONS);
  const sessions: LocalAgySessionSummary[] = [];

  for (const file of topFiles) {
    const cacheKey = `${rootReal}\0${file.conversationId}\0${path.basename(file.filePath)}`;
    const cached = summaryCache.get(cacheKey);
    let summary: LocalAgySessionSummary | null;
    if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
      const activity = evaluateLocalAgyRuntimeActivity({
        conversationId: file.conversationId,
        fileMtimeMs: file.mtimeMs,
        hasOpenTurn: cached.hasOpenTurn,
        paseoDir: options.paseoDir,
        now: options.now,
      });
      summary = {
        ...cached.summary,
        status: activity.status,
        liveOwner: activity.liveOwner,
        ownership: activity.ownership,
        externalBusy: activity.externalBusy,
        externalActivity: activity.externalActivity,
        archived: Boolean(dbMetaMap.get(file.conversationId)?.archived),
      };
    } else {
      try {
        const parsed = parseLocalAgySummary(file, dbMetaMap.get(file.conversationId), {
          paseoDir: options.paseoDir,
          now: options.now,
        });
        summary = parsed?.summary ?? null;
        if (parsed) {
          summaryCache.set(cacheKey, {
            mtimeMs: file.mtimeMs,
            size: file.size,
            summary: parsed.summary,
            hasOpenTurn: parsed.hasOpenTurn,
          });
        }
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

export function readLocalAgySessionTranscript(
  rawSessionId: string,
  options: {
    brainDir?: string;
    paseoDir?: string;
    turns?: number;
    now?: number;
    signal?: AbortSignal;
  } = {},
): SessionReadResult & { session: LocalAgySessionSummary } {
  options.signal?.throwIfAborted();
  const file = resolveLocalAgyTranscriptFile(rawSessionId, { brainDir: options.brainDir });
  const cached = transcriptStateCache.get(file.filePath);
  let state: LocalAgyTranscriptState;
  if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
    state = cached.state;
  } else {
    const brainRoot = resolveLocalAgyBrainDir(options.brainDir);
    const dbMeta = loadAgySummaryDbRow(brainRoot, file.conversationId);
    state = createLocalAgyTranscriptState(file.conversationId, dbMeta);
    readAgyTranscriptLinesBounded(
      file.filePath,
      file.size,
      (rawLine) => {
        options.signal?.throwIfAborted();
        applyLocalAgyTranscriptLine(state, rawLine);
      },
      MAX_TRANSCRIPT_SCAN_BYTES,
    );
    transcriptStateCache.set(file.filePath, { mtimeMs: file.mtimeMs, size: file.size, state });
  }
  options.signal?.throwIfAborted();
  const result = buildLocalAgyReadResult(state, file, {
    turns: options.turns,
    paseoDir: options.paseoDir,
    now: options.now,
  });
  options.signal?.throwIfAborted();
  return result;
}

export function inspectLocalAgyBusyState(
  rawSessionId: string,
  options: { brainDir?: string; paseoDir?: string; now?: number } = {},
): LocalAgyBusyInspection {
  const file = resolveLocalAgyTranscriptFile(rawSessionId, { brainDir: options.brainDir });
  const brainRoot = resolveLocalAgyBrainDir(options.brainDir);
  let rootReal = brainRoot;
  try { rootReal = fs.realpathSync(brainRoot); } catch { /* fallback */ }
  const cacheKey = `${rootReal}\0${file.conversationId}\0${path.basename(file.filePath)}`;
  const cached = summaryCache.get(cacheKey);
  let cwd: string | null = null;
  let hasOpenTurn = false;
  if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
    cwd = cached.summary.cwd;
    hasOpenTurn = cached.hasOpenTurn;
  } else {
    const dbMeta = loadAgySummaryDbRow(brainRoot, file.conversationId);
    const parsed = parseLocalAgySummary(file, dbMeta, {
      paseoDir: options.paseoDir,
      now: options.now,
    });
    if (parsed) {
      summaryCache.set(cacheKey, {
        mtimeMs: file.mtimeMs,
        size: file.size,
        summary: parsed.summary,
        hasOpenTurn: parsed.hasOpenTurn,
      });
    }
    cwd = parsed?.summary.cwd ?? dbMeta?.cwd ?? null;
    hasOpenTurn = parsed?.hasOpenTurn ?? false;
  }
  const activity = evaluateLocalAgyRuntimeActivity({
    conversationId: file.conversationId,
    fileMtimeMs: file.mtimeMs,
    hasOpenTurn,
    paseoDir: options.paseoDir,
    now: options.now,
  });
  return {
    conversationId: file.conversationId,
    filePath: file.filePath,
    mtimeMs: file.mtimeMs,
    size: file.size,
    cwd,
    hubActive: activity.reason === "hub_active",
    externalBusy: activity.externalBusy,
    busy: activity.status === "running",
    reason: activity.reason,
    externalActivity: activity.externalActivity,
  };
}
