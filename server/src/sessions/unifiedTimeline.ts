import type { DatabaseSync } from "node:sqlite";

import type { ProviderId } from "../contracts.js";
import type { HostRow } from "../db.js";
import {
  listTurnLinkGroup,
  type TurnLinkGroupResult,
  type TurnLinkRecord,
} from "../db/turnLinks.js";
import { readSourceSessionContext, type SourceSessionContext } from "./handoffDispatch.js";
import type { TranscriptTurn } from "./types.js";

export interface UnifiedTimelineSegment {
  link: TurnLinkRecord;
  turns: TranscriptTurn[];
  active: boolean;
}

export interface UnifiedTimelineResult extends TurnLinkGroupResult {
  segments: UnifiedTimelineSegment[];
}

export interface LoadUnifiedTimelineOptions {
  userId: string;
  host: HostRow;
  sessionId: string;
  maxTurnsPerSegment?: number;
  database?: DatabaseSync;
  readContext?: (
    userId: string,
    host: HostRow,
    sessionId: string,
    provider: ProviderId,
    maxTurns?: number,
  ) => Promise<SourceSessionContext>;
}

export async function loadUnifiedTurnLinkTimeline(
  options: LoadUnifiedTimelineOptions,
): Promise<UnifiedTimelineResult> {
  const {
    userId,
    host,
    sessionId,
    maxTurnsPerSegment = 200,
    database,
    readContext = readSourceSessionContext,
  } = options;

  const group = listTurnLinkGroup(userId, host.id, sessionId, database);
  if (group.links.length === 0) {
    return { ...group, segments: [] };
  }

  const sameHostLinks = group.links.filter((link) => link.hostId === host.id);
  const bySession = new Map<string, Promise<TranscriptTurn[]>>();

  const loadTurnsFor = (link: TurnLinkRecord): Promise<TranscriptTurn[]> => {
    const existing = bySession.get(link.sessionId);
    if (existing) return existing;
    const promise = readContext(userId, host, link.sessionId, link.provider, maxTurnsPerSegment)
      .then((ctx) => ctx.turns)
      .catch(() => [] as TranscriptTurn[]);
    bySession.set(link.sessionId, promise);
    return promise;
  };

  const segments = await Promise.all(
    sameHostLinks.map(async (link): Promise<UnifiedTimelineSegment> => ({
      link,
      turns: await loadTurnsFor(link),
      active: link.sessionId === sessionId,
    })),
  );

  return { ...group, segments };
}
