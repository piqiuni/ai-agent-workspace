import type { HostConfig } from "../../db.js";
import type { MediaRef, SessionSummary, TranscriptTurn } from "../../sessions.js";

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_PROVIDER_ID = "agy";
export const ACP_SESSION_PREFIX = "agy:";
export const ACP_REQUEST_PREFIX = "acp:";

export const MAX_LINE_BYTES = 2 * 1024 * 1024;
export const MAX_STDERR_BYTES = 8 * 1024;
export const MAX_TRANSCRIPT_TURNS = 40;
export const MAX_TRANSCRIPT_ITEMS = 240;
export const MAX_ITEM_TEXT = 16_000;
export const MAX_TOOL_OUTPUT = 16_000;
export const MAX_CONFIG_OPTIONS = 32;
export const MAX_COMMANDS = 64;
export const MAX_PERMISSION_OPTIONS = 32;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const PROMPT_TIMEOUT_MS = 30 * 60_000;

export interface AcpProviderDefinition {
  id: string;
  label: string;
  command: string;
  args: string[];
  envNames: string[];
  argsEnvName: string;
}

export interface AcpUsage {
  used: number | null;
  size: number | null;
  cost: { amount: number; currency: string } | null;
  steps: number;
  updatedAt: number;
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  lastInputTokens?: number | null;
  lastCachedInputTokens?: number | null;
  cacheHitRate?: number | null;
  autoCompactWindow?: number | null;
  outputTokens?: number | null;
  lastOutputTokens?: number | null;
  lastDurationMs?: number | null;
  tokensPerSecond?: number | null;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  description: string | null;
  category: string | null;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options: Array<{ value: string; name: string; description: string | null }> | null;
}

export interface AcpAvailableCommand {
  name: string;
  description: string;
  hint: string | null;
}

export interface AcpPendingPermission {
  requestId: string;
  agentRequestId: number | string;
  sessionId: string;
  canonicalSessionId: string;
  hostId: string;
  title: string;
  toolCallId: string | null;
  options: Array<{
    optionId: string;
    name: string;
    kind: string;
    scope?: AcpPermissionOptionScope;
  }>;
  at: number;
}

export type AcpPermissionOptionScope =
  | "once"
  | "session"
  | "persistent"
  | "unknown";

export function acpPermissionOptionScope(
  kind: string,
  rawScope?: unknown,
): AcpPermissionOptionScope {
  if (rawScope === "once" || rawScope === "session" || rawScope === "persistent") {
    return rawScope;
  }
  if (kind === "allow_once" || kind === "reject_once") return "once";
  if (kind === "allow_always" || kind === "reject_always") return "persistent";
  return "unknown";
}

export interface AcpSessionSnapshot {
  session: SessionSummary;
  turns: TranscriptTurn[];
  usage: AcpUsage | null;
  configOptions: AcpConfigOption[];
  availableCommands: AcpAvailableCommand[];
}

export interface AcpPromptCapabilities {
  image: boolean | null;
  audio: boolean;
  embeddedContext: boolean;
}

export interface AcpPromptImage {
  mimeType: string;
  data: string;
  media?: MediaRef;
}

export class AcpProviderError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AcpProviderError";
  }
}

export function fail(status: number, code: string, message: string): never {
  throw new AcpProviderError(status, code, message);
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function bounded(textValue: string, limit: number): string {
  const value = String(textValue ?? "");
  return value.length > limit ? `${value.slice(0, limit)}\n[truncated]` : value;
}

export function jsonText(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized ?? String(value);
  } catch {
    return "[unserializable]";
  }
}

export function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface AcpTransportOptions {
  host: HostConfig;
  command: string;
  args: string[];
  cwd?: string | null;
  env?: NodeJS.ProcessEnv;
}
