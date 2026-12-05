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
export { cachedSession, cachedSummary } from "./sessions/cache.js";
export { listSessions, readSession, searchFiles } from "./sessions/read.js";
