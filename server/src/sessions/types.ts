import type { SessionLiveOwner, SessionOwnership } from "../contracts.js";
import type { SessionExternalActivityEvidence } from "./ownershipEvidence.js";

export type SessionStatus = "running" | "waiting" | "idle" | "error" | "unknown";

export interface MediaRef {
  kind: "image" | "video" | "audio" | "file";
  url: string;
  /** Opaque hub token; the only way to read this reference. */
  media?: string;
  /** Verified Workspace scope, when the Hub minted a scoped reference. */
  workspaceId?: string | null;
  path?: string;
  mime?: string;
  name?: string;
  bytes?: number;
}

export interface SessionSummary {
  id: string;
  title: string;
  cwd: string | null;
  nativeProjectId: string | null;
  /** @deprecated Provider-native project ID; use nativeProjectId. */
  projectId: string | null;
  source: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  status: SessionStatus;
  model: string | null;
  reasoningEffort: string | null;
  preview: string | null;
  liveOwner: SessionLiveOwner;
  ownership: SessionOwnership;
  rolloutPath: string | null;
  lastTurnStatus?: string | null;
  originSource?: "paseo" | null;
  paseoAgentId?: string | null;
  paseoProvider?: string | null;
  externalBusy?: boolean;
  /** Bounded evidence for an external writer; required by ownership-aware UI. */
  externalActivity?: SessionExternalActivityEvidence | null;
  canDirectResume?: boolean;
  /** Number of active wait targets (background tasks, subagents, PR checks, approvals). */
  waitingCount?: number;
  /** Epoch ms of most recent live heartbeat while running/waiting. */
  heartbeatAt?: number | null;
  /** True only when live activity/waiting heartbeat is fresh and daemon is active. */
  heartbeatActive?: boolean;
  /** Count of stale "running" subagents cleared during crash/exit recovery. */
  staleSubagentsCleared?: number;
}

export interface TranscriptItem {
  id: string;
  type: string;
  text: string | null;
  media: MediaRef[];
  /** Normalized tool-call data. Never a user or assistant message. */
  tool?: ToolCallInfo;
  raw: unknown;
}

export interface ToolCallInfo {
  type: string;
  name: string | null;
  namespace: string | null;
  callId: string | null;
  status: string | null;
  arguments: unknown;
  argumentsText: string | null;
  command: string | null;
  cwd: string | null;
  exitCode: number | null;
  durationMs: number | null;
  output: string | null;
  stdout: string | null;
  stderr: string | null;
  error: string | null;
  /** Namespaced tool names discovered by tool_search_output. */
  tools: string[] | null;
  truncated: boolean;
}

export interface TranscriptTurn {
  id: string;
  status: string;
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
  outputDurationMs?: number | null;
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheHitRate?: number | null;
  outputTokens?: number | null;
  tokensPerSecond?: number | null;
  items: TranscriptItem[];
  error: string | null;
}

export interface ListOptions {
  limit?: number;
  cursor?: string | null;
  search?: string | null;
  requestTimeoutMs?: number;
  ownershipTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface SessionReadResult {
  session: SessionSummary;
  turns: TranscriptTurn[];
  nextCursor: string | null;
  warning: string | null;
  /** True when earlier turns exist in storage beyond the returned window. */
  hasOlder?: boolean;
  /** Rollout content revision; SSE uses it to skip unchanged snapshots. */
  version?: string;
  /**
   * Latest rollout token_count sample. `steps` is the number of tool calls
   * observed in the bounded rollout scan, not a fabricated session total.
   */
  usage?: SessionUsage | null;
}

export interface CodexRateLimitWindow {
  usedPercent: number | null;
  windowMinutes: number | null;
  resetsAt: number | null;
}

export interface CodexRateLimitsSnapshot {
  limitId: string;
  limitName: string | null;
  planType: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
  credits: {
    hasCredits: boolean | null;
    unlimited: boolean | null;
    balance: number | null;
  } | null;
  spendControlReached: boolean | null;
  sampledAt: number | null;
}

export interface SessionUsage {
  /** Latest turn context usage (`last_token_usage.input_tokens`). */
  used: number | null;
  /** Highest latest-turn context usage observed in this rollout scan. */
  peakUsed?: number | null;
  /** Model context window (`model_context_window`). */
  size: number | null;
  /** Cumulative session tokens (`total_token_usage.total_tokens`). */
  totalTokens: number | null;
  /** Tool/function calls observed in the bounded rollout scan. */
  steps: number;
  /** Rollout timestamp of the newest token_count sample, epoch milliseconds. */
  sampledAt: number | null;
  // Wave 8 optional fields (backward-compatible)
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheWriteTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  /** Input tokens for the most recent turn/response. */
  lastInputTokens?: number | null;
  /** Cached input tokens for the most recent turn/response. */
  lastCachedInputTokens?: number | null;
  /** Cache hit rate percentage (0-100) for the latest turn or session. */
  cacheHitRate?: number | null;
  /** Effective auto-compact context threshold reported by the CLI, when lower than raw model size. */
  autoCompactWindow?: number | null;
  /** Output tokens produced by the most recent turn/response. */
  lastOutputTokens?: number | null;
  /** Duration in milliseconds of the most recent turn. */
  lastDurationMs?: number | null;
  /** Observed generation speed (tokens/sec) for the active or latest turn. */
  tokensPerSecond?: number | null;
  model?: string | null;
  rateLimits?: CodexRateLimitsSnapshot | null;
}

export interface FileHit {
  path: string;
  root: string;
  name: string;
  kind?: "file" | "dir";
}
