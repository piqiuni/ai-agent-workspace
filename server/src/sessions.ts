/**
 * Session transcript projection, tool-call pairing, caching, and host reads.
 *
 * Composition root: implementation lives under ./sessions/.
 */

export type {
  CodexRateLimitsSnapshot,
  CodexRateLimitWindow,
  FileHit,
  ListOptions,
  MediaRef,
  SessionReadResult,
  SessionStatus,
  SessionSummary,
  SessionUsage,
  ToolCallInfo,
  TranscriptItem,
  TranscriptTurn,
} from "./sessions/types.js";
export { MEDIA_MIME, extensionOf, mediaKindOf } from "./sessions/media.js";
export {
  TOOL_OUTPUT_LIMIT,
  isToolItemType,
  mergeToolInfo,
  pairToolCalls,
  upsertToolItem,
} from "./sessions/toolItems.js";
export {
  mapItem,
  mapThread,
  mapTurn,
  normalizeEpoch,
  normalizeStatus,
} from "./sessions/transcript.js";
export { cachedSession, cachedSummary, invalidateSessionCache } from "./sessions/cache.js";
export { listSessions, readSession, searchFiles } from "./sessions/read.js";
export {
  DEFAULT_SUBAGENT_STALE_MS,
  HEARTBEAT_FRESH_MS,
  cleanupStaleRunningSubagents,
  normalizeSubagentStatus,
  normalizeTodoStatus,
  projectSessionSubagentTimeline,
  projectWaitingState,
  reconcileStaleParentSessionStatus,
  type ExternalWaitSignal,
  type NormalizedSubagentRun,
  type NormalizedTodoItem,
  type StaleSubagentReason,
  type SubagentCleanupContext,
  type SubagentProvider,
  type SubagentRunStatus,
  type SubagentTimelineProjection,
  type TodoItemStatus,
  type WaitingProjection,
  type WaitingTarget,
  type WaitingTargetKind,
} from "./sessions/subagentProjection.js";
