import { useCallback, useEffect, useMemo, useState } from 'react';
import type { TurnView } from '../../lib/transcriptStore';
import {
  DEFAULT_TRANSCRIPT_TURN_WINDOW,
  flattenTranscript,
  resolveTurnRevealAnchor,
  stepNewerAnchor,
  stepOlderAnchor,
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
  showingAll: boolean;
  loadOlder: () => void;
  loadAll: () => void;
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
  pageSize = 80,
  maxTurns = DEFAULT_TRANSCRIPT_TURN_WINDOW,
): TranscriptWindowView {
  const rows = useMemo(() => flattenTranscript(structure), [structure]);
  const [anchor, setAnchor] = useState<number | null>(null);
  const [showingAll, setShowingAll] = useState(false);
  const step = Math.max(1, Math.trunc(pageSize));

  // A transcript reset (session switch) must start from the newest page again.
  useEffect(() => {
    if (rows.length === 0) {
      setAnchor(null);
      setShowingAll(false);
    }
  }, [rows.length]);

  const windowSize = step * 2;
  const slice = useMemo(
    () =>
      showingAll
        ? {
            rows,
            start: 0,
            end: rows.length,
            total: rows.length,
            hiddenOlder: 0,
            hiddenNewer: 0,
            totalTurns: structure.length,
            hiddenOlderTurns: 0,
            hiddenNewerTurns: 0,
          }
        : transcriptWindowSlice(rows, windowSize, anchor, maxTurns),
    [anchor, maxTurns, rows, showingAll, structure.length, windowSize],
  );
  const turns = useMemo(
    () => groupTurns(slice.rows, structure),
    [slice.rows, structure],
  );

  const loadOlder = useCallback(() => {
    setShowingAll(false);
    setAnchor(stepOlderAnchor(slice, step));
  }, [slice.end, slice.start, step]);

  const loadAll = useCallback(() => {
    setShowingAll(true);
    setAnchor(0);
  }, []);

  const loadNewer = useCallback(() => {
    setShowingAll(false);
    setAnchor(stepNewerAnchor(rows, slice, step, windowSize, maxTurns));
  }, [maxTurns, rows, slice.end, slice.start, step, windowSize]);

  const latest = useCallback(() => {
    setShowingAll(false);
    setAnchor(null);
  }, []);

  const revealTurn = useCallback(
    (turnId: string) => {
      setShowingAll(false);
      setAnchor(resolveTurnRevealAnchor(rows, turnId, windowSize, maxTurns));
    },
    [maxTurns, rows, windowSize],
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
    showingAll,
    loadOlder,
    loadAll,
    loadNewer,
    latest,
    revealTurn,
  };
}
