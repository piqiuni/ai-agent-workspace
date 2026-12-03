import type { ConversationArchiveAncestor } from './api/types';

/**
 * Read-only relation payload used by the lazily loaded relation inspector.
 * Kept outside the first-paint API types so relation work does not enter the
 * Rail or Console entry graph.
 */
export interface SessionRelationEndpoint {
  identityKey: string | null;
  hostId: string | null;
  sessionId: string | null;
  resolution: string;
  archived: boolean;
  archivedBy: ConversationArchiveAncestor[];
  archivedByUnresolved: boolean;
  delegationCount?: number;
  title?: string | null;
}

export interface SessionRelationsResponse {
  identityKey: string;
  source: SessionRelationEndpoint | null;
  target: SessionRelationEndpoint;
  availability: {
    source: 'reachable' | 'offline' | 'unknown';
    target: 'reachable' | 'offline' | 'unknown';
  };
  delegationCount: number;
  generatedAt: number;
}
