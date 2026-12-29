import { parseJsonStripBom } from "../jsonBom.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BoundedCache } from "../boundedCache.js";
import type { ProviderId } from "../contracts.js";
import {
  boundLocalText,
  expandLocalHome,
  isWithinRootPath,
  MAX_LOCAL_TEXT_CHARS,
  nonEmptyStr,
  parseEpochMs,
  recordOf,
} from "./localSessionUtils.js";
import { TOOL_OUTPUT_LIMIT } from "./toolItems.js";
import { sanitizeTitleOrNull } from "./titleSanitize.js";
import type {
  SessionReadResult,
  SessionStatus,
  SessionSummary,
  ToolCallInfo,
  TranscriptItem,
  TranscriptTurn,
} from "./types.js";

export const PASEO_ID_PREFIX = "paseo:";
export const PASEO_SOURCE = "paseo";
export const PASEO_INDEX_TTL_MS = 12_000;

const MAX_PASEO_SESSIONS = 400;
const MAX_SCAN_DIRS = 500;
const MAX_SCAN_FILES = 4000;
const MAX_AGENT_JSON_BYTES = 1024 * 1024;
const MAX_TIMELINE_ROWS = 4000;
const MAX_TIMELINE_TEXT_ROWS = 20_000;
const MAX_TIMELINE_TEXT_PER_SEQ = MAX_LOCAL_TEXT_CHARS + 512;
const SAFE_AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;

export interface LocalPaseoSessionSummary extends SessionSummary {
  provider: ProviderId;
  paseoProvider: string;
  underlyingProvider: ProviderId;
  underlyingSessionId: string | null;
  agentId: string;
  paseoWorkspaceId?: string | null;
  nativeId: string;
  source: "paseo";
  ownership: "linked-readonly";
  archived?: boolean;
  archivedAt?: number | null;
}

export class LocalPaseoSessionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: "validation_failed" | "not_found" | "upstream_failed",
  ) {
    super(message);
    this.name = "LocalPaseoSessionError";
  }
}

interface PaseoJsonCacheEntry { mtimeMs: number; size: number; summary: LocalPaseoSessionSummary | null }
interface PaseoMetadataIndex {
  scannedAt: number;
  rootMtimeMs: number;
  all: LocalPaseoSessionSummary[];
  active: LocalPaseoSessionSummary[];
  byAgentId: Map<string, LocalPaseoSessionSummary>;
  byUnderlyingActive: Map<string, LocalPaseoSessionSummary>;
  byUnderlyingAll: Map<string, LocalPaseoSessionSummary>;
}

const agentJsonCache = new BoundedCache<string, PaseoJsonCacheEntry>({ maxEntries: 2048 });
const metadataIndexCache = new Map<string, PaseoMetadataIndex>();

export function invalidateLocalPaseoCache(paseoDir?: string): void {
  if (paseoDir) {
    metadataIndexCache.delete(resolveLocalPaseoDir(paseoDir));
    return;
  }
  metadataIndexCache.clear();
}

export function resolveLocalPaseoDir(overrideDir?: string): string {
  if (overrideDir?.trim()) return expandLocalHome(overrideDir.trim());
  const envDir = process.env.PASEO_HOME?.trim();
  if (envDir) return expandLocalHome(envDir);
  return path.join(os.homedir(), ".paseo");
}

export function isPaseoSessionId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(PASEO_ID_PREFIX);
}

export function barePaseoId(raw: string): string {
  const value = raw.startsWith(PASEO_ID_PREFIX) ? raw.slice(PASEO_ID_PREFIX.length) : raw;
  if (!SAFE_AGENT_ID_RE.test(value) || value.includes("..")) {
    throw new LocalPaseoSessionError("invalid Paseo session id", 400, "validation_failed");
  }
  return value;
}

function mapPaseoProvider(rawProvider: unknown): { provider: ProviderId; paseoProvider: string } {
  const raw = nonEmptyStr(rawProvider)?.toLowerCase() ?? "codex";
  if (raw === "antigravity" || raw === "agy") return { provider: "agy", paseoProvider: raw };
  if (raw === "claude" || raw === "claude-code" || raw === "anthropic") return { provider: "claude-code", paseoProvider: raw };
  return { provider: "codex", paseoProvider: raw };
}

function mapPaseoStatus(rawStatus: unknown): SessionStatus {
  const raw = nonEmptyStr(rawStatus)?.toLowerCase() ?? "";
  if (/running|active|in_?progress/.test(raw)) return "running";
  if (/wait|attention|pending/.test(raw)) return "waiting";
  if (/error|fail/.test(raw)) return "error";
  if (/closed|idle|completed|stopped|archived/.test(raw)) return "idle";
  return "unknown";
}

function sanitizeUnderlyingSessionId(raw: unknown): string | null {
  const str = nonEmptyStr(raw);
  if (!str) return null;
  if (str.startsWith("plugin:")) {
    try {
      const parsed = recordOf(JSON.parse(str.slice("plugin:".length)) as unknown);
      const nested = recordOf(parsed?.data);
      return sanitizeUnderlyingSessionId(
        nested?.sessionId ?? nested?.conversationId ?? nested?.threadId
          ?? parsed?.sessionId ?? parsed?.conversationId ?? parsed?.threadId,
      );
    } catch {
      return null;
    }
  }
  const stripped = str.replace(/^(?:agy|claude|codex):/i, "").trim();
  if (!stripped || stripped.includes("..") || !SAFE_AGENT_ID_RE.test(stripped)) return null;
  return stripped;
}

export function extractPaseoUnderlyingRef(
  data: Record<string, unknown>,
): { underlyingProvider: ProviderId; underlyingSessionId: string | null } {
  const runtimeInfo = recordOf(data.runtimeInfo);
  const persistence = recordOf(data.persistence);
  const persistenceMeta = recordOf(persistence?.metadata);
  const pluginPersistData = recordOf(recordOf(persistenceMeta?.pluginProviderPersistence)?.data);
  const { provider: underlyingProvider } = mapPaseoProvider(
    runtimeInfo?.provider ?? persistence?.provider ?? persistenceMeta?.provider ?? data.provider,
  );
  const candidates: unknown[] = [
    runtimeInfo?.sessionId,
    persistence?.sessionId,
    pluginPersistData?.sessionId,
    pluginPersistData?.conversationId,
    persistence?.nativeHandle,
    persistence?.conversationId,
    persistence?.threadId,
    persistenceMeta?.threadId,
    persistenceMeta?.sessionId,
    persistenceMeta?.conversationId,
    data.sessionId,
  ];
  for (const candidate of candidates) {
    const id = sanitizeUnderlyingSessionId(candidate);
    if (id) return { underlyingProvider, underlyingSessionId: id };
  }
  return { underlyingProvider, underlyingSessionId: null };
}

function parseAgentMetadataFile(filePath: string, fileSize: number, mtimeMs: number): LocalPaseoSessionSummary | null {
  if (fileSize <= 0 || fileSize > MAX_AGENT_JSON_BYTES) return null;
  let data: Record<string, unknown> | null = null;
  try { data = recordOf(parseJsonStripBom(fs.readFileSync(filePath, "utf8"))); } catch { return null; }
  if (!data || data.internal === true) return null;

  const agentId = nonEmptyStr(data.id);
  if (!agentId || !SAFE_AGENT_ID_RE.test(agentId) || agentId.includes("..")) return null;

  const { provider, paseoProvider } = mapPaseoProvider(data.provider);
  const { underlyingProvider, underlyingSessionId } = extractPaseoUnderlyingRef(data);
  const config = recordOf(data.config);
  const runtimeInfo = recordOf(data.runtimeInfo);
  const persistenceMeta = recordOf(recordOf(data.persistence)?.metadata);
  const cwd = nonEmptyStr(data.cwd) ?? nonEmptyStr(persistenceMeta?.cwd);
  const title = sanitizeTitleOrNull(nonEmptyStr(data.title), 140) ?? `Paseo · ${agentId.slice(0, 8)}`;
  const createdAt = parseEpochMs(data.createdAt) ?? mtimeMs;
  const updatedAt = parseEpochMs(data.lastActivityAt) ?? parseEpochMs(data.updatedAt) ?? createdAt;
  const archivedAt = parseEpochMs(data.archivedAt);
  const archived = archivedAt !== null || Boolean(data.archivedAt);
  const paseoWorkspaceId = nonEmptyStr(data.workspaceId);
  const sessionId = `${PASEO_ID_PREFIX}${agentId}`;

  return {
    id: sessionId,
    agentId,
    paseoWorkspaceId,
    nativeId: sessionId,
    provider,
    paseoProvider,
    underlyingProvider,
    underlyingSessionId,
    title: title.slice(0, 140),
    cwd,
    nativeProjectId: null,
    projectId: null,
    source: PASEO_SOURCE,
    updatedAt,
    createdAt,
    status: mapPaseoStatus(data.lastStatus),
    model: nonEmptyStr(config?.model) ?? nonEmptyStr(runtimeInfo?.model),
    reasoningEffort: nonEmptyStr(config?.thinkingOptionId) ?? nonEmptyStr(runtimeInfo?.thinkingOptionId),
    preview: title.slice(0, 180),
    liveOwner: null,
    ownership: "linked-readonly",
    rolloutPath: null,
    archived,
    archivedAt,
  };
}

function emptyPaseoIndex(scannedAt: number): PaseoMetadataIndex {
  return {
    scannedAt,
    rootMtimeMs: -1,
    all: [],
    active: [],
    byAgentId: new Map(),
    byUnderlyingActive: new Map(),
    byUnderlyingAll: new Map(),
  };
}

function buildPaseoMetadataIndex(
  scannedAt: number,
  rootMtimeMs: number,
  all: LocalPaseoSessionSummary[],
): PaseoMetadataIndex {
  const active: LocalPaseoSessionSummary[] = [];
  const byAgentId = new Map<string, LocalPaseoSessionSummary>();
  const byUnderlyingActive = new Map<string, LocalPaseoSessionSummary>();
  const byUnderlyingAll = new Map<string, LocalPaseoSessionSummary>();

  for (const entry of all) {
    byAgentId.set(entry.agentId, entry);
    const isArchived = Boolean(entry.archived || entry.archivedAt);
    if (!isArchived) active.push(entry);
    if (entry.underlyingSessionId) {
      const key = `${entry.underlyingProvider}\0${entry.underlyingSessionId}`;
      if (!isArchived) {
        const prevActive = byUnderlyingActive.get(key);
        if (!prevActive || (entry.updatedAt ?? 0) > (prevActive.updatedAt ?? 0)) {
          byUnderlyingActive.set(key, entry);
        }
      }
      const prevAll = byUnderlyingAll.get(key);
      if (
        !prevAll ||
        (Boolean(prevAll.archived) && !isArchived) ||
        (Boolean(prevAll.archived) === isArchived && (entry.updatedAt ?? 0) > (prevAll.updatedAt ?? 0))
      ) {
        byUnderlyingAll.set(key, entry);
      }
    }
  }

  return {
    scannedAt,
    rootMtimeMs,
    all,
    active,
    byAgentId,
    byUnderlyingActive,
    byUnderlyingAll,
  };
}

function scanAllPaseoMetadata(paseoDir: string, now = Date.now()): PaseoMetadataIndex {
  const agentsRoot = path.join(paseoDir, "agents");
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(agentsRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      metadataIndexCache.delete(paseoDir);
      return emptyPaseoIndex(now);
    }
  } catch {
    metadataIndexCache.delete(paseoDir);
    return emptyPaseoIndex(now);
  }

  const rootMtimeMs = Math.round(rootStat.mtimeMs);
  const cachedIndex = metadataIndexCache.get(paseoDir);
  if (
    cachedIndex &&
    cachedIndex.rootMtimeMs === rootMtimeMs &&
    now - cachedIndex.scannedAt >= 0 &&
    now - cachedIndex.scannedAt < PASEO_INDEX_TTL_MS
  ) {
    return cachedIndex;
  }

  let agentsRootReal: string;
  let outerDir: fs.Dir;
  try {
    agentsRootReal = fs.realpathSync(agentsRoot);
    outerDir = fs.opendirSync(agentsRoot);
  } catch {
    metadataIndexCache.delete(paseoDir);
    return emptyPaseoIndex(now);
  }

  const found = new Map<string, LocalPaseoSessionSummary>();
  let scannedDirs = 0;
  let scannedFiles = 0;

  try {
    while (scannedDirs < MAX_SCAN_DIRS && scannedFiles < MAX_SCAN_FILES) {
      const cwdEntry = outerDir.readSync();
      if (!cwdEntry) break;
      scannedDirs += 1;
      if (cwdEntry.isSymbolicLink() || !cwdEntry.isDirectory()) continue;
      const cwdDir = path.join(agentsRoot, cwdEntry.name);
      let innerDir: fs.Dir;
      try {
        const subStat = fs.lstatSync(cwdDir);
        if (subStat.isSymbolicLink() || !subStat.isDirectory()) continue;
        innerDir = fs.opendirSync(cwdDir);
      } catch {
        continue;
      }
      try {
        while (scannedFiles < MAX_SCAN_FILES) {
          const fileEntry = innerDir.readSync();
          if (!fileEntry) break;
          scannedFiles += 1;
          if (fileEntry.isSymbolicLink() || !fileEntry.isFile() || !fileEntry.name.toLowerCase().endsWith(".json")) continue;
          const filePath = path.join(cwdDir, fileEntry.name);
          try {
            const fStat = fs.lstatSync(filePath);
            if (fStat.isSymbolicLink() || !fStat.isFile()) continue;
            const realFile = fs.realpathSync(filePath);
            if (!isWithinRootPath(agentsRootReal, realFile)) continue;
            const mtimeMs = Math.round(fStat.mtimeMs);
            const cached = agentJsonCache.get(realFile);
            let summary: LocalPaseoSessionSummary | null;
            if (cached && cached.mtimeMs === mtimeMs && cached.size === fStat.size) {
              summary = cached.summary;
            } else {
              summary = parseAgentMetadataFile(realFile, fStat.size, mtimeMs);
              agentJsonCache.set(realFile, { mtimeMs, size: fStat.size, summary });
            }
            if (!summary) continue;
            const existing = found.get(summary.agentId);
            if (!existing || (summary.updatedAt ?? 0) > (existing.updatedAt ?? 0)) found.set(summary.agentId, summary);
          } catch {
            continue;
          }
        }
      } finally {
        innerDir.closeSync();
      }
    }
  } finally {
    outerDir.closeSync();
  }

  const sorted = [...found.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const index = buildPaseoMetadataIndex(now, rootMtimeMs, sorted);
  if (metadataIndexCache.size > 64) metadataIndexCache.clear();
  metadataIndexCache.set(paseoDir, index);
  return index;
}

export function listAllLocalPaseoSessions(
  options: { paseoDir?: string; includeArchived?: boolean; now?: number } = {},
): LocalPaseoSessionSummary[] {
  const index = scanAllPaseoMetadata(resolveLocalPaseoDir(options.paseoDir), options.now);
  return options.includeArchived ? [...index.all] : [...index.active];
}

export function findLocalPaseoAgentForUnderlying(
  provider: ProviderId,
  underlyingSessionId: string,
  options: { paseoDir?: string; includeArchived?: boolean; now?: number } = {},
): LocalPaseoSessionSummary | null {
  const normalizedId = underlyingSessionId.replace(/^(?:agy|claude|codex):/i, "").trim();
  if (!normalizedId) return null;
  const index = scanAllPaseoMetadata(resolveLocalPaseoDir(options.paseoDir), options.now);
  const key = `${provider}\0${normalizedId}`;
  return (options.includeArchived ? index.byUnderlyingAll : index.byUnderlyingActive).get(key) ?? null;
}

export function discoverLocalPaseoSessions(
  options: {
    paseoDir?: string;
    search?: string | null;
    limit?: number;
    providerFilter?: ProviderId | null;
    includeArchived?: boolean;
    now?: number;
  } = {},
): LocalPaseoSessionSummary[] {
  const index = scanAllPaseoMetadata(resolveLocalPaseoDir(options.paseoDir), options.now);
  const list = options.includeArchived ? index.all : index.active;
  const needle = options.search?.trim().toLowerCase() ?? "";
  const limit = Math.min(Math.max(Number(options.limit ?? 200) || 200, 1), MAX_PASEO_SESSIONS);

  return list
    .filter((session) => {
      if (options.providerFilter && session.provider !== options.providerFilter) return false;
      if (!needle) return true;
      return [
        session.title,
        session.cwd ?? "",
        session.agentId,
        session.underlyingSessionId ?? "",
        session.paseoProvider,
        session.model ?? "",
        "paseo",
      ]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    })
    .slice(0, limit);
}

function mapPaseoToolCallItem(seqStart: number, item: Record<string, unknown>): TranscriptItem {
  const detail = recordOf(item.detail);
  const detailType = nonEmptyStr(detail?.type)?.toLowerCase() ?? "";
  const name = nonEmptyStr(item.name) ?? nonEmptyStr(detail?.toolName) ?? "tool";
  const callId = nonEmptyStr(item.callId ?? item.call_id) ?? `paseo-call-${seqStart}`;
  const status = nonEmptyStr(item.status) ?? "completed";
  const errorStr = typeof item.error === "string" ? item.error : item.error && typeof item.error === "object" ? JSON.stringify(item.error) : null;
  const command = nonEmptyStr(detail?.command);
  const cwd = nonEmptyStr(detail?.cwd);
  const rawOutput = typeof detail?.output === "string" ? detail.output : detail?.output != null ? JSON.stringify(detail.output, null, 2) : "";
  const boundedOut = boundLocalText(rawOutput, TOOL_OUTPUT_LIMIT);
  const argsPayload =
    detailType === "shell" ? { command, cwd }
      : detailType === "read" || detailType === "write" || detailType === "edit" ? { filePath: detail?.filePath ?? null }
        : detailType === "search" ? { query: detail?.query ?? null }
          : detail?.input ?? detail ?? null;
  const argsText = boundLocalText(argsPayload ? JSON.stringify(argsPayload, null, 2) : "", TOOL_OUTPUT_LIMIT);
  const exitCode = typeof detail?.exitCode === "number" && Number.isFinite(detail.exitCode) ? detail.exitCode : null;
  const itemType = detailType === "shell" && command ? "commandExecution" : detailType === "search" ? "webSearchCall" : "functionCall";

  const tool: ToolCallInfo = {
    type: itemType, name, namespace: null, callId, status, arguments: argsPayload,
    argumentsText: argsText.text || null, command, cwd, exitCode, durationMs: null,
    output: boundedOut.text || null, stdout: boundedOut.text || null, stderr: null,
    error: errorStr, tools: null, truncated: boundedOut.truncated || argsText.truncated,
  };
  return {
    id: `paseo-${seqStart}-${callId}`,
    type: itemType,
    text: command ?? nonEmptyStr(detail?.query) ?? nonEmptyStr(detail?.filePath) ?? name,
    media: [],
    tool,
    raw: itemType === "commandExecution" ? { id: callId, type: itemType, command, cwd, output: boundedOut.text, exitCode } : item,
  };
}

function readTimelineRowsReadOnly(paseoDir: string, agentId: string): {
  rows: Array<{ seqStart: number; itemType: string; turnId: string | null; rowJson: string }>;
  textBySeq: Map<number, string>;
  version: string | undefined;
  truncated: boolean;
} | null {
  const dbPath = path.join(paseoDir, "paseo.db");
  let dbReal: string;
  let version: string | undefined;
  try {
    const rootStat = fs.lstatSync(paseoDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
    const rootReal = fs.realpathSync(paseoDir);
    const dbStat = fs.lstatSync(dbPath);
    if (dbStat.isSymbolicLink() || !dbStat.isFile()) return null;
    dbReal = fs.realpathSync(dbPath);
    if (!isWithinRootPath(rootReal, dbReal)) return null;
    version = `${Math.round(dbStat.mtimeMs)}:${dbStat.size}`;
  } catch {
    return null;
  }

  let db: DatabaseSync | null = null;
  try {
    // Strictly read-only, short-lived handle: never writes or blocks Paseo daemon.
    db = new DatabaseSync(dbReal, { readOnly: true });
    const scope = db
      .prepare("SELECT id FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL ORDER BY id DESC LIMIT 1")
      .get(agentId) as { id: number } | undefined;
    if (!scope) return { rows: [], textBySeq: new Map(), version, truncated: false };

    const rawRowsDesc = db
      .prepare("SELECT seq_start, item_type, turn_id, row FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ORDER BY seq_start DESC LIMIT ?")
      .all(scope.id, MAX_TIMELINE_ROWS + 1) as Array<Record<string, unknown>>;
    const truncated = rawRowsDesc.length > MAX_TIMELINE_ROWS;
    const rawRows = (truncated ? rawRowsDesc.slice(0, MAX_TIMELINE_ROWS) : rawRowsDesc).reverse();
    const minSeqStart = rawRows.length > 0 ? Number(rawRows[0]?.seq_start ?? 0) : 0;

    const textBySeq = new Map<number, string>();
    try {
      const textRows = db
        .prepare("SELECT seq_start, text_json FROM timeline_text WHERE scope_id = ? AND seq_start >= ? ORDER BY seq_start ASC, seq ASC LIMIT ?")
        .all(scope.id, minSeqStart, MAX_TIMELINE_TEXT_ROWS) as Array<{ seq_start: number; text_json: string }>;
      for (const entry of textRows) {
        const seq = Number(entry.seq_start);
        const existing = textBySeq.get(seq) ?? "";
        if (existing.length >= MAX_TIMELINE_TEXT_PER_SEQ) continue;
        let piece = "";
        try {
          const decoded = JSON.parse(String(entry.text_json)) as unknown;
          piece = typeof decoded === "string" ? decoded : String(decoded ?? "");
        } catch {
          piece = String(entry.text_json ?? "");
        }
        if (!piece) continue;
        const remaining = MAX_TIMELINE_TEXT_PER_SEQ - existing.length;
        textBySeq.set(seq, existing + (piece.length > remaining ? piece.slice(0, remaining) : piece));
      }
    } catch {
      /* timeline_text is optional in minimal fixtures */
    }

    return {
      rows: rawRows.map((r) => ({
        seqStart: Number(r.seq_start ?? 0),
        itemType: String(r.item_type ?? ""),
        turnId: r.turn_id == null ? null : String(r.turn_id),
        rowJson: String(r.row ?? ""),
      })),
      textBySeq,
      version,
      truncated,
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function readLocalPaseoSessionTranscript(
  rawSessionId: string,
  options: { paseoDir?: string; turns?: number } = {},
): SessionReadResult {
  const agentId = barePaseoId(rawSessionId);
  const paseoDir = resolveLocalPaseoDir(options.paseoDir);
  const metadata = scanAllPaseoMetadata(paseoDir).byAgentId.get(agentId) ?? null;
  const timeline = readTimelineRowsReadOnly(paseoDir, agentId);
  if (!metadata && (!timeline || timeline.rows.length === 0)) {
    throw new LocalPaseoSessionError("Paseo session not found", 404, "not_found");
  }

  const session: LocalPaseoSessionSummary = metadata ?? {
    id: `${PASEO_ID_PREFIX}${agentId}`, agentId, nativeId: `${PASEO_ID_PREFIX}${agentId}`,
    provider: "codex", paseoProvider: "codex", underlyingProvider: "codex", underlyingSessionId: null,
    title: `Paseo · ${agentId.slice(0, 8)}`,
    cwd: null, nativeProjectId: null, projectId: null, source: PASEO_SOURCE,
    updatedAt: null, createdAt: null, status: "idle", model: null, reasoningEffort: null,
    preview: null, liveOwner: null, ownership: "linked-readonly", rolloutPath: null,
  };

  const turns: TranscriptTurn[] = [];
  let currentTurn: TranscriptTurn | null = null;
  const ensureTurn = (seqStart: number, ts: number | null, turnId: string | null): TranscriptTurn => {
    if (currentTurn) return currentTurn;
    currentTurn = { id: turnId || `paseo-turn-${turns.length + 1}-${seqStart}`, status: "completed", startedAt: ts, completedAt: ts, durationMs: null, items: [], error: null };
    turns.push(currentTurn);
    return currentTurn;
  };

  for (const row of timeline?.rows ?? []) {
    let parsed: Record<string, unknown> | null = null;
    try { parsed = recordOf(JSON.parse(row.rowJson) as unknown); } catch { continue; }
    const item = recordOf(parsed?.item);
    if (!parsed || !item) continue;
    const itemType = nonEmptyStr(item.type) ?? row.itemType;
    const ts = parseEpochMs(parsed.timestamp);
    const inlineText = typeof item.text === "string" ? item.text : "";
    const joinedText = inlineText.length > 0 ? inlineText : (timeline?.textBySeq.get(row.seqStart) ?? "");

    if (itemType === "user_message") {
      const text = boundLocalText(joinedText.trim(), MAX_LOCAL_TEXT_CHARS).text;
      if (!text) continue;
      currentTurn = {
        id: row.turnId || `paseo-turn-${turns.length + 1}-${row.seqStart}`, status: "completed", startedAt: ts, completedAt: ts, durationMs: null, error: null,
        items: [{ id: `paseo-${row.seqStart}-user`, type: "userMessage", text, media: [], raw: item }],
      };
      turns.push(currentTurn);
      continue;
    }

    const turn = ensureTurn(row.seqStart, ts, row.turnId);
    if (ts !== null) {
      if (turn.startedAt === null) turn.startedAt = ts;
      turn.completedAt = ts;
      turn.durationMs = turn.startedAt !== null ? Math.max(0, ts - turn.startedAt) : null;
    }
    if (itemType === "assistant_message" && joinedText.trim()) {
      turn.items.push({ id: `paseo-${row.seqStart}-assistant`, type: "agentMessage", text: boundLocalText(joinedText, MAX_LOCAL_TEXT_CHARS).text, media: [], raw: item });
    } else if (itemType === "reasoning" && joinedText.trim()) {
      turn.items.push({ id: `paseo-${row.seqStart}-reasoning`, type: "reasoning", text: boundLocalText(joinedText, MAX_LOCAL_TEXT_CHARS).text, media: [], raw: item });
    } else if (itemType === "tool_call") {
      turn.items.push(mapPaseoToolCallItem(row.seqStart, item));
    }
  }

  const turnLimit = Math.min(Math.max(Number(options.turns ?? 80) || 80, 1), 200);
  return {
    session,
    turns: turns.slice(-turnLimit),
    nextCursor: null,
    warning: !timeline
      ? "Paseo timeline database is unavailable"
      : timeline.truncated
        ? `Showing latest ${MAX_TIMELINE_ROWS} timeline rows (older rows omitted)`
        : null,
    version: timeline?.version,
    usage: null,
  };
}
