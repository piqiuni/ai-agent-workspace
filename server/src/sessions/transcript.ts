import { withoutHarnessContext } from "../chatProjection.js";
import { collectMedia } from "./media.js";
import { boundTranscriptRaw } from "./transcriptBounds.js";
import { pairToolCalls, TOOL_CALL_TYPES, toolInfoOf } from "./toolItems.js";
import { sanitizeTitleOrNull } from "./titleSanitize.js";
import type {
  MediaRef,
  SessionStatus,
  SessionSummary,
  TranscriptItem,
  TranscriptTurn,
} from "./types.js";

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const entry of content) {
      if (typeof entry === "string") parts.push(entry);
      else if (entry && typeof entry === "object") {
        const record = entry as Record<string, unknown>;
        if (typeof record.text === "string") parts.push(record.text);
        else if (typeof record.content === "string") parts.push(record.content);
      }
    }
    return parts.join("\n");
  }
  return "";
}

/** `function_call` -> `functionCall`, `CommandExecution` -> `commandExecution`. */
function normalizeItemType(type: string): string {
  if (!type) return "unknown";
  const camel = type.replace(/_([A-Za-z0-9])/g, (_, char: string) => char.toUpperCase());
  return `${camel.charAt(0).toLowerCase()}${camel.slice(1)}`;
}

export function mapItem(raw: unknown, hostId: string, cwd: string | null): TranscriptItem {
  const record = (raw ?? {}) as Record<string, unknown>;
  const type = normalizeItemType(String(record.type ?? "unknown"));
  const collected: MediaRef[] = [];
  collectMedia(record, hostId, cwd, collected);
  const seen = new Set<string>();
  const media = collected.filter((entry) => {
    if (seen.has(entry.url)) return false;
    seen.add(entry.url);
    return true;
  });

  const tool = toolInfoOf(record, type);
  let text: string | null = null;
  if (type === "agentMessage" || type === "userMessage" || type === "reasoning") {
    text = textOfContent(record.content) || (typeof record.text === "string" ? record.text : null);
    if (!text && Array.isArray(record.summary_text)) text = record.summary_text.join("\n");
  } else if (type === "commandExecution") {
    const command = record.command;
    text = Array.isArray(command) ? command.map(String).join(" ") : String(command ?? "");
  } else if (type === "webSearch") {
    text = String((record.action as Record<string, unknown> | undefined)?.query ?? record.query ?? "");
  } else if (type === "mcpToolCall") {
    text = `${String(record.server ?? "")} · ${String(record.tool ?? "")}`;
  } else if (TOOL_CALL_TYPES.has(type)) {
    // The summary stays a short label; tool output is never message text.
    text = tool?.command ?? tool?.name ?? type;
  } else if (typeof record.text === "string") {
    text = record.text;
  }

  return {
    id: String(record.id ?? `${type}-${Math.random().toString(36).slice(2)}`),
    type,
    text,
    media,
    tool: tool ?? undefined,
    raw: boundTranscriptRaw(record),
  };
}

export function mapTurn(raw: unknown, hostId: string, cwd: string | null): TranscriptTurn {
  const record = (raw ?? {}) as Record<string, unknown>;
  const items = Array.isArray(record.items) ? record.items : [];
  const startedAt = normalizeEpoch(record.startedAt);
  const completedAt = normalizeEpoch(record.completedAt);
  return {
    id: String(record.id ?? ""),
    status: String(record.status ?? "unknown"),
    startedAt,
    completedAt,
    durationMs: Number.isFinite(Number(record.durationMs)) ? Number(record.durationMs) : null,
    items: pairToolCalls(withoutHarnessContext(items).map((item) => mapItem(item, hostId, cwd))),
    error: record.error ? String((record.error as Record<string, unknown>).message ?? record.error) : null,
  };
}

function secondsToMs(value: unknown): number | null {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return seconds > 1e11 ? seconds : Math.round(seconds * 1000);
}

/** The protocol mixes epoch seconds (threads) and epoch milliseconds (turns). */
export function normalizeEpoch(value: unknown): number | null {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return raw >= 1e11 ? Math.round(raw) : Math.round(raw * 1000);
}

export function normalizeStatus(value: unknown): SessionStatus {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const discriminant =
      typeof record.type === "string"
        ? record.type
        : typeof record.status === "string"
          ? record.status
          : typeof record.state === "string"
            ? record.state
            : "";
    if (discriminant) {
      const normalized = discriminant.trim().toLowerCase();
      if (/^(idle|notloaded|not_loaded|completed|done|stopped)$/.test(normalized)) {
        return "idle";
      }
      if (/wait|approval|pending/.test(normalized)) return "waiting";
      if (/error|fail/.test(normalized)) return "error";
      if (/active|running|inprogress|in_progress/.test(normalized)) {
        const flags = Array.isArray(record.activeFlags)
          ? record.activeFlags.map((flag) => String(flag).toLowerCase())
          : [];
        if (flags.some((flag) => /wait|approval|pending/.test(flag))) return "waiting";
        return "running";
      }
      return "unknown";
    }
  }
  const text = typeof value === "string" ? value.toLowerCase() : JSON.stringify(value ?? "").toLowerCase();
  if (/wait|approval|pending/.test(text)) return "waiting";
  if (/error|fail/.test(text)) return "error";
  if (/active|running|inprogress/.test(text)) return "running";
  if (/idle|notloaded|completed/.test(text)) return "idle";
  return "unknown";
}

export function mapThread(raw: unknown): SessionSummary {
  const record = (raw ?? {}) as Record<string, unknown>;
  const preview = typeof record.preview === "string" ? record.preview : null;
  const nativeProjectId =
    typeof record.nativeProjectId === "string" && record.nativeProjectId
      ? record.nativeProjectId
      : typeof record.projectId === "string" && record.projectId
        ? record.projectId
        : null;
  const name = sanitizeTitleOrNull(typeof record.name === "string" ? record.name : null, 120) ?? "";
  const title = name || (preview ? sanitizeTitleOrNull(preview, 120) : null) || "Untitled session";
  return {
    id: String(record.id ?? record.sessionId ?? ""),
    title: title || "Untitled session",
    cwd: typeof record.cwd === "string" ? record.cwd : null,
    nativeProjectId,
    projectId: nativeProjectId,
    source: typeof record.source === "string" ? record.source : null,
    updatedAt: secondsToMs(record.updatedAt ?? record.recencyAt),
    createdAt: secondsToMs(record.createdAt),
    status: normalizeStatus(record.status),
    model: typeof record.model === "string" ? record.model : null,
    reasoningEffort:
      typeof record.reasoningEffort === "string" ? record.reasoningEffort : null,
    preview,
    liveOwner: null,
    ownership: "unknown",
    rolloutPath: typeof record.path === "string" ? record.path : null,
  };
}
