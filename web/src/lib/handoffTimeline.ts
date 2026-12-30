import type { TurnLinkSegment } from './api';

export interface PartitionedHandoffTimeline {
  activeIdx: number;
  beforeSegments: TurnLinkSegment[];
  afterSegments: TurnLinkSegment[];
  excludedCurrentTurnIds: ReadonlySet<string>;
}

function turnTimestamp(turn: { startedAt?: number | null; completedAt?: number | null }): number {
  const ts = turn.startedAt ?? turn.completedAt ?? null;
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : Number.POSITIVE_INFINITY;
}

/**
 * Splits cross-agent handoff segments chronologically relative to the active
 * session's latest occurrence. When a user resumes back into an earlier
 * session (e.g. Codex -> AGY -> Codex), turns belonging to the same sessionId
 * are partitioned across its occurrences using subsequent link `createdAt`
 * timestamps, and pre-handoff turns are returned in `excludedCurrentTurnIds`
 * so the active tail transcript does not render them out of order at the end.
 */
export function partitionHandoffTimeline(
  segments: readonly TurnLinkSegment[],
  currentSessionId?: string | null,
): PartitionedHandoffTimeline {
  const empty: PartitionedHandoffTimeline = {
    activeIdx: -1,
    beforeSegments: [],
    afterSegments: [],
    excludedCurrentTurnIds: new Set<string>(),
  };
  if (segments.length <= 1) return empty;

  let activeIdx = -1;
  if (currentSessionId) {
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (segments[i]!.link.sessionId === currentSessionId) {
        activeIdx = i;
        break;
      }
    }
  }
  if (activeIdx < 0) {
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (segments[i]!.active) {
        activeIdx = i;
        break;
      }
    }
  }
  if (activeIdx < 0) return empty;

  const occMap = new Map<string, number[]>();
  segments.forEach((seg, idx) => {
    const sid = seg.link.sessionId;
    const list = occMap.get(sid) ?? [];
    list.push(idx);
    occMap.set(sid, list);
  });

  const ownedTurnsByIdx = new Map<number, TurnLinkSegment['turns']>();
  for (const [, indices] of occMap.entries()) {
    if (indices.length === 1) {
      const idx = indices[0]!;
      const seenIds = new Set<string>();
      const unique: TurnLinkSegment['turns'] = [];
      for (const turn of segments[idx]!.turns) {
        if (seenIds.has(turn.id)) continue;
        seenIds.add(turn.id);
        unique.push(turn);
      }
      ownedTurnsByIdx.set(idx, unique);
      continue;
    }

    const seenIds = new Set<string>();
    const unionTurns: TurnLinkSegment['turns'] = [];
    for (const idx of indices) {
      for (const turn of segments[idx]!.turns) {
        if (seenIds.has(turn.id)) continue;
        seenIds.add(turn.id);
        unionTurns.push(turn);
      }
    }
    unionTurns.sort((a, b) => turnTimestamp(a) - turnTimestamp(b));

    for (const idx of indices) ownedTurnsByIdx.set(idx, []);
    for (const turn of unionTurns) {
      const ts = turnTimestamp(turn);
      let placed = false;
      for (let j = 0; j < indices.length - 1; j += 1) {
        const idx = indices[j]!;
        const nextSeg = segments[idx + 1];
        const cutoff = nextSeg?.link.createdAt;
        if (typeof cutoff === 'number' && Number.isFinite(cutoff) && cutoff > 0 && ts < cutoff) {
          ownedTurnsByIdx.get(idx)!.push(turn);
          placed = true;
          break;
        }
      }
      if (!placed) {
        ownedTurnsByIdx.get(indices[indices.length - 1]!)!.push(turn);
      }
    }
  }

  const partitioned: TurnLinkSegment[] = segments.map((seg, idx) => ({
    ...seg,
    turns: ownedTurnsByIdx.get(idx) ?? [],
  }));

  const beforeSegments = partitioned.slice(0, activeIdx).filter((seg) => seg.turns.length > 0);
  const afterSegments = partitioned.slice(activeIdx + 1).filter((seg) => seg.turns.length > 0);

  const excludedCurrentTurnIds = new Set<string>();
  const activeSessionId = currentSessionId ?? segments[activeIdx]!.link.sessionId;
  for (const seg of [...beforeSegments, ...afterSegments]) {
    if (seg.link.sessionId !== activeSessionId) continue;
    for (const turn of seg.turns) {
      excludedCurrentTurnIds.add(turn.id);
    }
  }

  return {
    activeIdx,
    beforeSegments,
    afterSegments,
    excludedCurrentTurnIds,
  };
}
