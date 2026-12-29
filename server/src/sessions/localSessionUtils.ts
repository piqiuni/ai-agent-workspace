import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";

export const MAX_LOCAL_TEXT_CHARS = 64 * 1024;
export const MAX_AGY_FULL_TRANSCRIPT_BYTES = 24 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;

export interface AgySummaryDbRow {
  title: string;
  preview: string;
  cwd: string | null;
  parentConversationId: string;
  internal?: boolean;
  archived?: boolean;
}

interface AgySummaryDbCacheEntry {
  mtimeMs: number;
  size: number;
  checkedAt: number;
  map: Map<string, AgySummaryDbRow>;
}

const AGY_SUMMARY_DB_STAT_TTL_MS = 15_000;
const agySummaryDbCache = new Map<string, AgySummaryDbCacheEntry>();
const agySummaryDbSchemaCache = new Map<string, { mtimeMs: number; size: number; colNames: Set<string>; hasFts: boolean }>();

export function clearAgySummariesDbCache(): void {
  agySummaryDbCache.clear();
  agySummaryDbSchemaCache.clear();
}

function buildAgySummarySelectCols(colNames: Set<string>): string[] {
  const selectCols = [
    "conversation_id",
    "title",
    "preview",
    "workspace_uris",
    colNames.has("parent_conversation_id") ? "parent_conversation_id" : "'' AS parent_conversation_id",
  ];
  if (colNames.has("parent_id")) selectCols.push("parent_id");
  if (colNames.has("is_internal")) selectCols.push("is_internal");
  if (colNames.has("internal")) selectCols.push("internal");
  if (colNames.has("is_subagent")) selectCols.push("is_subagent");
  return selectCols;
}

function mapAgySummaryDbRow(
  row: Record<string, unknown>,
  archived: boolean,
): AgySummaryDbRow {
  const isTruthyFlag = (value: unknown): boolean =>
    value === 1 || value === true || value === "1" || String(value ?? "").toLowerCase() === "true";
  let cwd: string | null = null;
  const rawUris = nonEmptyStr(row.workspace_uris);
  if (rawUris) {
    try {
      const parsed = JSON.parse(rawUris) as unknown;
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === "string") { cwd = decodeFileUriPath(entry); if (cwd) break; }
        }
      }
    } catch {
      cwd = decodeFileUriPath(rawUris);
    }
  }
  return {
    title: nonEmptyStr(row.title) ?? "",
    preview: nonEmptyStr(row.preview) ?? "",
    cwd,
    parentConversationId: nonEmptyStr(row.parent_conversation_id) ?? nonEmptyStr(row.parent_id) ?? "",
    internal:
      isTruthyFlag(row.is_internal) ||
      isTruthyFlag(row.internal) ||
      isTruthyFlag(row.is_subagent),
    archived,
  };
}

/**
 * Single-conversation metadata lookup over `conversation_summaries.db`.
 * Uses the cached full map when already warm, and otherwise performs a point
 * query by `conversation_id` so single-session reads never full-scan a large DB.
 */
export function loadAgySummaryDbRow(
  brainRoot: string,
  conversationId: string,
): AgySummaryDbRow | undefined {
  if (!conversationId) return undefined;
  const dbPath = path.join(path.dirname(brainRoot), "conversation_summaries.db");
  const now = Date.now();
  const cached = agySummaryDbCache.get(dbPath);
  if (cached && now - cached.checkedAt < AGY_SUMMARY_DB_STAT_TTL_MS) {
    return cached.map.get(conversationId);
  }
  let mtimeMs = 0;
  let size = 0;
  try {
    const stat = fs.lstatSync(dbPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      agySummaryDbCache.delete(dbPath);
      agySummaryDbSchemaCache.delete(dbPath);
      return undefined;
    }
    mtimeMs = Math.round(stat.mtimeMs);
    size = stat.size;
  } catch {
    agySummaryDbCache.delete(dbPath);
    agySummaryDbSchemaCache.delete(dbPath);
    return undefined;
  }
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    cached.checkedAt = now;
    return cached.map.get(conversationId);
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    let schema = agySummaryDbSchemaCache.get(dbPath);
    if (!schema || schema.mtimeMs !== mtimeMs || schema.size !== size) {
      const colNames = new Set<string>();
      try {
        const infoRows = db
          .prepare("PRAGMA table_info(conversation_summaries)")
          .all() as Array<Record<string, unknown>>;
        for (const col of infoRows) {
          const name = nonEmptyStr(col.name)?.toLowerCase();
          if (name) colNames.add(name);
        }
      } catch {
        /* table_info fallback */
      }
      let hasFts = false;
      try {
        const ftsRow = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversations_fts' LIMIT 1")
          .get();
        hasFts = Boolean(ftsRow);
      } catch {
        hasFts = false;
      }
      if (agySummaryDbSchemaCache.size > 16) agySummaryDbSchemaCache.clear();
      schema = { mtimeMs, size, colNames, hasFts };
      agySummaryDbSchemaCache.set(dbPath, schema);
    }
    let archived = false;
    if (schema.hasFts) {
      try {
        archived = Boolean(
          db
            .prepare("SELECT 1 FROM conversations_fts WHERE conversation_id = ? AND archived = 1 LIMIT 1")
            .get(conversationId),
        );
      } catch {
        archived = false;
      }
    }
    const selectCols = buildAgySummarySelectCols(schema.colNames);
    const row = db
      .prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`)
      .get(conversationId) as Record<string, unknown> | undefined;
    if (row) {
      return mapAgySummaryDbRow(row, archived);
    }
    if (archived) {
      return {
        title: "",
        preview: "",
        cwd: null,
        parentConversationId: "",
        archived: true,
      };
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function loadAgySummariesDbMap(brainRoot: string): Map<string, AgySummaryDbRow> {
  const dbPath = path.join(path.dirname(brainRoot), "conversation_summaries.db");
  const now = Date.now();
  const cached = agySummaryDbCache.get(dbPath);
  if (cached && now - cached.checkedAt < AGY_SUMMARY_DB_STAT_TTL_MS) {
    return cached.map;
  }
  let mtimeMs = 0;
  let size = 0;
  try {
    const stat = fs.lstatSync(dbPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      agySummaryDbCache.delete(dbPath);
      return new Map();
    }
    mtimeMs = Math.round(stat.mtimeMs);
    size = stat.size;
  } catch {
    agySummaryDbCache.delete(dbPath);
    return new Map();
  }
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    cached.checkedAt = now;
    return cached.map;
  }
  const result = new Map<string, AgySummaryDbRow>();
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const archivedIds = new Set<string>();
    try {
      const archivedRows = db
        .prepare("SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived = 1")
        .all() as Array<Record<string, unknown>>;
      for (const row of archivedRows) {
        const cid = nonEmptyStr(row.conversation_id);
        if (cid) archivedIds.add(cid);
      }
    } catch {
      /* conversations_fts may be absent in minimal SQLite fixtures */
    }
    const colNames = new Set<string>();
    try {
      const infoRows = db
        .prepare("PRAGMA table_info(conversation_summaries)")
        .all() as Array<Record<string, unknown>>;
      for (const col of infoRows) {
        const name = nonEmptyStr(col.name)?.toLowerCase();
        if (name) colNames.add(name);
      }
    } catch {
      /* table_info fallback */
    }
    const selectCols = [
      "conversation_id",
      "title",
      "preview",
      "workspace_uris",
      colNames.has("parent_conversation_id") ? "parent_conversation_id" : "'' AS parent_conversation_id",
    ];
    if (colNames.has("parent_id")) selectCols.push("parent_id");
    if (colNames.has("is_internal")) selectCols.push("is_internal");
    if (colNames.has("internal")) selectCols.push("internal");
    if (colNames.has("is_subagent")) selectCols.push("is_subagent");
    const rows = db
      .prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries`)
      .all() as Array<Record<string, unknown>>;
    const isTruthyFlag = (value: unknown): boolean =>
      value === 1 || value === true || value === "1" || String(value ?? "").toLowerCase() === "true";
    for (const row of rows) {
      const cid = nonEmptyStr(row.conversation_id);
      if (!cid) continue;
      let cwd: string | null = null;
      const rawUris = nonEmptyStr(row.workspace_uris);
      if (rawUris) {
        try {
          const parsed = JSON.parse(rawUris) as unknown;
          if (Array.isArray(parsed)) {
            for (const entry of parsed) {
              if (typeof entry === "string") { cwd = decodeFileUriPath(entry); if (cwd) break; }
            }
          }
        } catch {
          cwd = decodeFileUriPath(rawUris);
        }
      }
      result.set(cid, {
        title: nonEmptyStr(row.title) ?? "",
        preview: nonEmptyStr(row.preview) ?? "",
        cwd,
        parentConversationId: nonEmptyStr(row.parent_conversation_id) ?? nonEmptyStr(row.parent_id) ?? "",
        internal:
          isTruthyFlag(row.is_internal) ||
          isTruthyFlag(row.internal) ||
          isTruthyFlag(row.is_subagent),
        archived: archivedIds.has(cid),
      });
    }
    for (const cid of archivedIds) {
      if (!result.has(cid)) {
        result.set(cid, {
          title: "",
          preview: "",
          cwd: null,
          parentConversationId: "",
          archived: true,
        });
      }
    }
    if (agySummaryDbCache.size > 16) agySummaryDbCache.clear();
    agySummaryDbCache.set(dbPath, { mtimeMs, size, checkedAt: now, map: result });
  } catch {
    /* conversation_summaries.db is optional */
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return result;
}

export function expandLocalHome(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

export function isWithinRootPath(rootReal: string, targetReal: string): boolean {
  const normRoot = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
  const normTarget = process.platform === "win32" ? targetReal.toLowerCase() : targetReal;
  const rel = path.relative(normRoot, normTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function nonEmptyStr(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function nonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function parseEpochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 100_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

export function boundLocalText(value: string, limit: number): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  return {
    text: `${value.slice(0, limit)}\n\n[truncated ${value.length - limit} chars of ${value.length}]`,
    truncated: true,
  };
}

export function decodeFileUriPath(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("file://")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const decoded = decodeURIComponent(parsed.pathname);
    return /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1).replace(/\//g, "\\") : decoded;
  } catch {
    return null;
  }
}

export function unwrapToolArgs(raw: unknown): Record<string, unknown> | null {
  const rec = recordOf(raw);
  if (!rec) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string") {
      const t = v.trim();
      if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
        try { out[k] = JSON.parse(t) as unknown; continue; } catch { /* keep string */ }
      }
    }
    out[k] = v;
  }
  return out;
}

import type { ToolCallInfo, TranscriptItem } from "./types.js";
import { TOOL_OUTPUT_LIMIT } from "./toolItems.js";

export function buildLocalToolItem(
  id: string,
  name: string,
  callId: string,
  args: Record<string, unknown> | null,
  command: string | null,
  cwd: string | null,
  isShell: boolean,
  rawCall: Record<string, unknown>,
): TranscriptItem {
  const argsText = boundLocalText(args ? JSON.stringify(args, null, 2) : "", TOOL_OUTPUT_LIMIT);
  const type = isShell ? "commandExecution" : "functionCall";
  const tool: ToolCallInfo = {
    type, name, namespace: null, callId, status: "completed", arguments: args,
    argumentsText: argsText.text || null, command, cwd, exitCode: null, durationMs: null,
    output: null, stdout: null, stderr: null, error: null, tools: null, truncated: argsText.truncated,
  };
  return { id, type, text: command ?? name, media: [], tool, raw: isShell ? { id: callId, type, command, cwd } : rawCall };
}

export function attachLocalToolOutput(item: TranscriptItem, outputText: string): void {
  const bounded = boundLocalText(outputText, TOOL_OUTPUT_LIMIT);
  const exitMatch = /Command exited with code (-?\d+)/i.exec(outputText);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  if (item.tool) {
    item.tool = {
      ...item.tool,
      output: bounded.text,
      stdout: bounded.text,
      exitCode: item.tool.exitCode ?? exitCode,
      status: exitCode !== null && exitCode !== 0 ? "failed" : "completed",
      truncated: item.tool.truncated || bounded.truncated,
    };
  }
  if (item.type === "commandExecution" && item.raw && typeof item.raw === "object") {
    item.raw = { ...(item.raw as Record<string, unknown>), output: bounded.text, exitCode: exitCode ?? undefined };
  }
}

export function readJsonlLinesBounded(
  filePath: string,
  fileSize: number,
  maxBytes: number,
  onLine: (line: string) => void,
): void {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    const headBytes = fileSize > maxBytes ? Math.min(256 * 1024, Math.floor(maxBytes / 4)) : fileSize;
    const scanRange = (start: number, end: number, dropFirstPartial: boolean): void => {
      const decoder = new StringDecoder("utf8");
      let offset = start;
      let dropped = !dropFirstPartial;
      let carry = "";
      while (offset < end) {
        const bytesRead = fs.readSync(fd, buf, 0, Math.min(CHUNK_BYTES, end - offset), offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
        const chunk = carry + decoder.write(buf.subarray(0, bytesRead));
        let cursor = 0;
        while (true) {
          const nl = chunk.indexOf("\n", cursor);
          if (nl < 0) break;
          const line = chunk.slice(cursor, nl);
          cursor = nl + 1;
          if (!dropped) { dropped = true; continue; }
          onLine(line);
        }
        carry = chunk.slice(cursor);
      }
      const tail = carry + decoder.end();
      if (tail && dropped) onLine(tail);
    };

    if (fileSize <= maxBytes) {
      scanRange(0, fileSize, false);
    } else {
      scanRange(0, headBytes, false);
      scanRange(Math.max(headBytes, fileSize - (maxBytes - headBytes)), fileSize, true);
    }
  } finally {
    fs.closeSync(fd);
  }
}
