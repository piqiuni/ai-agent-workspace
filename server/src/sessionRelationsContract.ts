import type {
  ConversationArchiveAncestor,
  ProviderId,
} from "./contracts.js";
import type { TaskAvailability } from "./taskProjection.js";

/**
 * Read-only relation vocabulary shared by the Gateway route and task rows.
 *
 * A relation endpoint is a conversation identity plus Hub archive metadata.
 * `bound` means the stored binding names a conversation on a Host owned by the
 * current user. `unbound` means no binding was recorded. `invalid` means a
 * partial, malformed, or no-longer-owned binding; it must never be displayed as
 * a live source conversation.
 */
export const SESSION_RELATION_RESOLUTIONS = ["bound", "unbound", "invalid"] as const;
export type SessionRelationResolution = (typeof SESSION_RELATION_RESOLUTIONS)[number];

export interface SessionRelationEndpoint {
  identityKey: string | null;
  hostId: string | null;
  sessionId: string | null;
  resolution: SessionRelationResolution;
  archived: boolean;
  archivedBy: ConversationArchiveAncestor[];
  archivedByUnresolved: boolean;
}

export interface SessionRelationAvailability {
  source: TaskAvailability;
  target: TaskAvailability;
}

/**
 * One bounded lineage edge. `source` is the fork/delegation origin, or null
 * when no lineage is recorded. `target` is always the queried conversation so
 * archive metadata remains available for ordinary sessions.
 */
export interface SessionRelationsView {
  identityKey: string;
  source: SessionRelationEndpoint | null;
  target: SessionRelationEndpoint;
  availability: SessionRelationAvailability;
  /** Bounded count of delegation plans whose source binding is the query. */
  delegationCount: number;
  generatedAt: number;
}
