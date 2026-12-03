import { useCallback, useEffect, useMemo, useState } from 'react';
import type { TurnView } from '../../lib/transcriptStore';
import {
  flattenTranscript,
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
  loadOlder: () => void;
  loadNewer: () => void;
  latest: () => void;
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
 * Keeps only a fixed number of transcript rows mounted. The newest page is the
 * default; paging older history pins the window instead of growing it, so a
 * long session cannot accumulate DOM nodes while it streams.
 */
export function useTranscriptWindow(
  structure: readonly TurnView[],
  pageSize = 120,
): TranscriptWindowView {
  const rows = useMemo(() => flattenTranscript(structure), [structure]);
  const [anchor, setAnchor] = useState<number | null>(null);
  const step = Math.max(1, Math.trunc(pageSize));

  // A transcript reset (session switch) must start from the newest page again.
  useEffect(() => {
    if (rows.length === 0) setAnchor(null);
  }, [rows.length]);

  // Two pages stay mounted. Paging older history only moves the window by one
  // page, so the row under the cursor keeps content below it and the scroll
  // anchor can be held in place.
  const windowSize = step * 2;
  const slice = transcriptWindowSlice(rows, windowSize, anchor);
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

  return {
    turns,
    rows: slice.rows,
    start: slice.start,
    end: slice.end,
    total: slice.total,
    hiddenOlder: slice.hiddenOlder,
    hiddenNewer: slice.hiddenNewer,
    loadOlder,
    loadNewer,
    latest,
  };
}
