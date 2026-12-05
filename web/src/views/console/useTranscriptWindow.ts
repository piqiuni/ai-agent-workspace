import { useCallback, useEffect, useMemo, useState } from 'react';
import type { TurnView } from '../../lib/transcriptStore';
import {
  DEFAULT_TRANSCRIPT_TURN_WINDOW,
  flattenTranscript,
  resolveTurnRevealAnchor,
  transcriptWindowSlice,
  type TranscriptRow,
} from '../../lib/transcriptWindow';

export interface TranscriptWindowTurn {
  id: string;
  view: TurnView;
  itemIds: string[];
  turnIndex: number;
}

export interface TranscriptWindowView {
  turns: TranscriptWindowTurn[];
  rows: TranscriptRow[];
  start: number;
  end: number;
  total: number;
  hiddenOlder: number;
  hiddenNewer: number;
  totalTurns: number;
  hiddenOlderTurns: number;
  hiddenNewerTurns: number;
  loadOlder: () => void;
  loadNewer: () => void;
  latest: () => void;
  revealTurn: (turnId: string) => void;
}

function groupTurns(
  rows: readonly TranscriptRow[],
  structure: readonly TurnView[],
): TranscriptWindowTurn[] {
  const grouped: TranscriptWindowTurn[] = [];
  let current: TranscriptWindowTurn | null = null;
  for (const row of rows) {
    if (!current || current.id !== row.turnId) {
      const view = structure[row.turnIndex];
      if (!view) continue;
      current = {
        id: row.turnId,
        view,
        itemIds: [],
        turnIndex: row.turnIndex,
      };
      grouped.push(current);
    }
    current.itemIds.push(row.itemId);
  }
  return grouped;
}

/**
 * Keeps only a fixed number of transcript rows and turns mounted. The newest
 * window is the default; paging older history pins the window instead of
 * growing it, so a 200+ turn session cannot accumulate tens of thousands of
 * DOM nodes in WebView2.
 */
export function useTranscriptWindow(
  structure: readonly TurnView[],
  pageSize = 120,
  maxTurns = DEFAULT_TRANSCRIPT_TURN_WINDOW,
): TranscriptWindowView {
  const rows = useMemo(() => flattenTranscript(structure), [structure]);
  const [anchor, setAnchor] = useState<number | null>(null);
  const step = Math.max(1, Math.trunc(pageSize));

  // A transcript reset (session switch) must start from the newest page again.
  useEffect(() => {
    if (rows.length === 0) setAnchor(null);
  }, [rows.length]);

  const windowSize = step * 2;
  const slice = transcriptWindowSlice(rows, windowSize, anchor, maxTurns);
  const turns = groupTurns(slice.rows, structure);

  const loadOlder = useCallback(() => {
    setAnchor(Math.max(0, slice.start - step));
  }, [step, slice.start]);

  const loadNewer = useCallback(() => {
    const tailStart = Math.max(0, slice.total - windowSize);
    const next = Math.min(tailStart, slice.start + step);
    setAnchor(next >= tailStart ? null : next);
  }, [step, slice.start, slice.total, windowSize]);

  const latest = useCallback(() => setAnchor(null), []);

  const revealTurn = useCallback(
    (turnId: string) => {
      setAnchor(resolveTurnRevealAnchor(rows, turnId, windowSize));
    },
    [rows, windowSize],
  );

  return {
    turns,
    rows: slice.rows,
    start: slice.start,
    end: slice.end,
    total: slice.total,
    hiddenOlder: slice.hiddenOlder,
    hiddenNewer: slice.hiddenNewer,
    totalTurns: slice.totalTurns,
    hiddenOlderTurns: slice.hiddenOlderTurns,
    hiddenNewerTurns: slice.hiddenNewerTurns,
    loadOlder,
    loadNewer,
    latest,
    revealTurn,
  };
}
