import type { ToolCallInfo, TranscriptItem } from "./types.js";

export const TOOL_OUTPUT_LIMIT = 16 * 1024;

export const TOOL_CALL_TYPES = new Set([
  "functionCall",
  "customToolCall",
  "webSearchCall",
  "toolSearchCall",
]);

const TOOL_OUTPUT_TYPES = new Set([
  "functionCallOutput",
  "customToolCallOutput",
  "toolSearchOutput",
]);

const TOOL_ITEM_TYPES = new Set([
  ...TOOL_CALL_TYPES,
  ...TOOL_OUTPUT_TYPES,
  "commandExecution",
  "mcpToolCall",
  "webSearch",
]);

export function isToolItemType(type: string): boolean {
  return TOOL_ITEM_TYPES.has(type);
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function boundText(value: string, limit = TOOL_OUTPUT_LIMIT): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  return {
    text: `${value.slice(0, limit)}\n\n[truncated ${value.length - limit} chars of ${value.length}]`,
    truncated: true,
  };
}

function serializeForTool(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** function_call_output.output is either a string or content parts. */
function toolOutputText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const entry of value) {
      if (typeof entry === "string") {
        parts.push(entry);
        continue;
      }
      const record = recordOf(entry);
      if (!record) continue;
      const text =
        stringOf(record.text) ??
        stringOf(record.output_text) ??
        stringOf(record.content) ??
        serializeForTool(record);
      if (text) parts.push(text);
    }
    return parts.join("\n");
  }
  const record = recordOf(value);
  if (record) {
    const nested = record.content ?? record.output;
    if (nested !== undefined && nested !== value) {
      const text = toolOutputText(nested);
      if (text) return text;
    }
  }
  return serializeForTool(value);
}

function parseToolArguments(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

function commandOf(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value;
  if (Array.isArray(value)) {
    const parts = value.map((entry) => String(entry));
    return parts.length > 0 ? parts.join(" ") : null;
  }
  return null;
}

function normalizeCwd(value: unknown): string | null {
  const text = stringOf(value);
  if (!text) return null;
  if (!text.startsWith("file://")) return text;
  try {
    const url = new URL(text);
    return decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, "$1");
  } catch {
    return text;
  }
}

/** Drop the exec wrapper lines so the preview starts at actual stdout. */
function outputBody(text: string): string {
  const marker = text.search(/\r?\nOutput:\r?\n/);
  return marker >= 0 ? text.slice(text.indexOf("\n", marker + 1) + 1) : text;
}

function exitCodeOfOutput(text: string): number | null {
  const match =
    /Process exited with code (-?\d+)/i.exec(text) ??
    /exit(?:ed)?\s+(?:with\s+)?code\s*[:=]?\s*(-?\d+)/i.exec(text);
  return match ? Number(match[1]) : null;
}

function durationOfOutput(text: string): number | null {
  const match = /Wall time:\s*([\d.]+)\s*seconds/i.exec(text);
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
}

function durationOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  const record = recordOf(value);
  if (record) {
    const seconds = Number(record.secs ?? record.seconds);
    const nanos = Number(record.nanos ?? 0);
    if (Number.isFinite(seconds)) return Math.round(seconds * 1000 + nanos / 1_000_000);
  }
  return null;
}

function toolSearchTools(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names: string[] = [];
  for (const entry of value) {
    const record = recordOf(entry);
    if (!record) continue;
    const name = stringOf(record.name);
    if (record.type === "namespace" && Array.isArray(record.tools)) {
      for (const tool of record.tools) {
        const toolName = stringOf(recordOf(tool)?.name);
        if (name && toolName) names.push(`${name}.${toolName}`);
      }
    } else if (name) {
      names.push(name);
    }
  }
  return names.length > 0 ? names : null;
}

export function toolInfoOf(record: Record<string, unknown>, type: string): ToolCallInfo | null {
  if (!isToolItemType(type)) return null;

  const callId =
    stringOf(record.call_id) ?? stringOf(record.callId) ?? (stringOf(record.id) || null);
  const rawOutput =
    record.output ?? record.result ?? record.aggregated_output ?? record.aggregatedOutput;
  const output = toolOutputText(rawOutput);
  const boundedOutput = boundText(output);
  const rawArguments =
    type === "customToolCall"
      ? record.input
      : type === "webSearchCall" || type === "webSearch"
        ? record.action ?? record.query
        : record.arguments ?? record.args;
  const parsedArguments = parseToolArguments(rawArguments);
  const argumentRecord = recordOf(parsedArguments);
  const command =
    type === "commandExecution"
      ? commandOf(record.command ?? record.cmd)
      : commandOf(argumentRecord?.cmd ?? argumentRecord?.command ?? record.command);
  const argumentsText = boundText(serializeForTool(parsedArguments));
  const exitCode =
    typeof record.exitCode === "number"
      ? record.exitCode
      : typeof record.exit_code === "number"
        ? record.exit_code
        : exitCodeOfOutput(output);
  const durationMs =
    typeof record.durationMs === "number"
      ? Math.round(record.durationMs)
      : durationOf(record.duration) ?? durationOfOutput(output);
  const status = stringOf(record.status);
  const name =
    stringOf(record.name) ??
    stringOf(record.tool) ??
    (type === "webSearch" || type === "webSearchCall" ? "web_search" : null);
  const namespace = stringOf(record.namespace) ?? stringOf(record.server);
  const cwd =
    normalizeCwd(record.cwd) ??
    normalizeCwd(argumentRecord?.cwd) ??
    normalizeCwd(argumentRecord?.workdir);
  const stdout =
    type === "functionCallOutput" || type === "commandExecution"
      ? boundText(outputBody(output)).text
      : stringOf(record.stdout);
  const stderr = stringOf(record.stderr);
  const errorValue = record.error;
  const error =
    errorValue === undefined || errorValue === null
      ? null
      : boundText(
          typeof errorValue === "string"
            ? errorValue
            : serializeForTool(recordOf(errorValue)?.message ?? errorValue),
        ).text;

  return {
    type,
    name,
    namespace,
    callId,
    status,
    arguments: parsedArguments,
    argumentsText: argumentsText.text,
    command,
    cwd,
    exitCode,
    durationMs,
    output: boundedOutput.text || null,
    stdout,
    stderr,
    error,
    tools: toolSearchTools(record.tools),
    truncated: boundedOutput.truncated || argumentsText.truncated,
  };
}

const TOOL_TYPE_PRIORITY: Record<string, number> = {
  functionCall: 40,
  customToolCall: 40,
  webSearchCall: 40,
  toolSearchCall: 40,
  mcpToolCall: 30,
  commandExecution: 20,
  webSearch: 20,
  functionCallOutput: 10,
  customToolCallOutput: 10,
  toolSearchOutput: 10,
};

function toolPriority(type: string): number {
  return TOOL_TYPE_PRIORITY[type] ?? 0;
}

export function mergeToolInfo(target: ToolCallInfo, source: ToolCallInfo): ToolCallInfo {
  const status =
    target.status === null ||
    /in[\s_-]?progress|running|pending|wait/i.test(target.status)
      ? source.status ?? target.status
      : target.status;
  return {
    type: target.type,
    name: target.name?.trim() ? target.name : source.name,
    namespace: target.namespace?.trim() ? target.namespace : source.namespace,
    callId: target.callId ?? source.callId,
    status,
    arguments:
      target.arguments === undefined || target.arguments === null
        ? source.arguments
        : target.arguments,
    argumentsText: target.argumentsText?.trim()
      ? target.argumentsText
      : source.argumentsText,
    command: target.command?.trim() ? target.command : source.command,
    cwd: target.cwd?.trim() ? target.cwd : source.cwd,
    exitCode: target.exitCode ?? source.exitCode,
    durationMs: target.durationMs ?? source.durationMs,
    output: source.output ?? target.output,
    stdout: source.stdout ?? target.stdout,
    stderr: source.stderr ?? target.stderr,
    error: source.error ?? target.error,
    tools: source.tools ?? target.tools,
    truncated: target.truncated || source.truncated,
  };
}

function mergeToolItem(target: TranscriptItem, source: TranscriptItem): void {
  const merged = target.tool && source.tool
    ? mergeToolInfo(target.tool, source.tool)
    : target.tool ?? source.tool;
  if (merged) target.tool = merged;
  if (toolPriority(source.type) > toolPriority(target.type)) {
    target.type = source.type;
    target.text = source.text;
    target.raw = source.raw;
  }
  if (target.media.length === 0 && source.media.length > 0) target.media = source.media;
}

/**
 * Fold a tool output (and any duplicate app-server item such as
 * CommandExecution/McpToolCall) into the originating call. Output-only items
 * stay visible if their call is outside the requested window.
 */
export function pairToolCalls(items: TranscriptItem[]): TranscriptItem[] {
  const byCallId = new Map<string, TranscriptItem>();
  const absorbed = new Set<TranscriptItem>();
  for (const item of items) {
    const callId = item.tool?.callId;
    if (!callId) continue;
    const existing = byCallId.get(callId);
    if (!existing) {
      byCallId.set(callId, item);
      continue;
    }
    mergeToolItem(existing, item);
    absorbed.add(item);
  }
  return items.filter((item) => !absorbed.has(item));
}

/** Incremental counterpart of pairToolCalls for the rollout tail scanner. */
export function upsertToolItem(items: TranscriptItem[], mapped: TranscriptItem): void {
  const callId = mapped.tool?.callId;
  if (callId) {
    const existing = items.find((item) => item.tool?.callId === callId);
    if (existing) {
      mergeToolItem(existing, mapped);
      return;
    }
  }
  if (items.some((item) => item.id === mapped.id)) return;
  items.push(mapped);
}
