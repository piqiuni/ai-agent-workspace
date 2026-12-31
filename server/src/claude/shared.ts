import os from "node:os";
import path from "node:path";
import type { SessionSummary } from "../sessions.js";

export const MAX_SESSIONS = 250;
export const MAX_CANDIDATES = 5000;
export const MAX_PROJECT_ENTRIES = 2000;
export const MAX_SCAN_ENTRIES = 10_000;
export const TAIL_BYTES = 128 * 1024;
export const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
export const MAX_TRANSCRIPT_TURNS = 200;
export const MAX_TRANSCRIPT_ITEMS_PER_TURN = 50;
export const MAX_TRANSCRIPT_ITEM_TEXT = 8000;
export const MAX_TRANSCRIPT_RECORDS = 20_000;
const CLAUDE_NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PLACEHOLDER_MODEL_RE = /^<[^>]+>$/;

/**
 * Filter CLI-internal placeholder model names such as `<synthetic>` that
 * Claude Code writes into JSONL transcripts when no upstream model was called.
 */
export function sanitizeObservedModelName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || PLACEHOLDER_MODEL_RE.test(trimmed)) return null;
  return trimmed;
}

export function logClaudeDiagnostic(
  context: string,
  code: string,
  extra: Record<string, unknown> = {},
): void {
  try {
    process.stderr.write(`[claude] ${JSON.stringify({ context, code, ...extra })}\n`);
  } catch {
    /* diagnostics are best-effort */
  }
}

/** Error identity only: messages can embed transcript or home paths. */
export function claudeDiagnosticCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code).slice(0, 40);
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name) return name.slice(0, 40);
  }
  return typeof error === "string" ? error.slice(0, 40) : "unknown";
}

export function isMissingPathError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

export class ClaudeTranscriptError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "ClaudeTranscriptError";
    this.status = status;
    this.code = code;
  }
}

export function isClaudeNativeId(value: string): boolean {
  return CLAUDE_NATIVE_ID.test(value) && !value.includes("..");
}

export interface ClaudeSessionSummary extends SessionSummary {
  provider: "claude-code";
  nativeId: string;
}

export interface ClaudeSessionFile {
  path: string;
  updatedAt: number;
  size: number;
}

export function timestampOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const record = part as Record<string, unknown>;
      return record.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

export function clipped(value: string, limit = 240): string {
  return value.replace(/\s+/g, " ").trim().slice(0, limit);
}

export function projectsPath(home: string): string {
  const expanded = home === "~" || home.startsWith("~/")
    ? path.join(os.homedir(), home === "~" ? "" : home.slice(2))
    : home;
  return path.basename(expanded).toLowerCase() === "projects"
    ? expanded
    : path.join(expanded, "projects");
}

export function localClaudeHome(home: string): string {
  return home.startsWith("~")
    ? path.join(os.homedir(), home.slice(1).replace(/^[\\/]/, ""))
    : home;
}
