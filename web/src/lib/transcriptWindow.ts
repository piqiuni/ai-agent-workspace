import type { TurnView } from './transcriptStore';

export interface TranscriptRow {
  turnId: string;
  itemId: string;
  turnIndex: number;
}

export interface TranscriptWindowSlice {
  rows: TranscriptRow[];
  start: number;
  end: number;
  total: number;
  hiddenOlder: number;
  hiddenNewer: number;
}

/** Flatten turns into render rows without reading item contents. */
export function flattenTranscript(structure: readonly TurnView[]): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  for (let turnIndex = 0; turnIndex < structure.length; turnIndex += 1) {
    const turn = structure[turnIndex]!;
    for (const itemId of turn.itemIds) {
      rows.push({ turnId: turn.id, itemId, turnIndex });
    }
  }
  return rows;
}

/**
 * Resolve a fixed-size row window. `anchor === null` follows the newest rows;
 * a numeric anchor pins the window while older history is being read.
 */
export function transcriptWindowSlice(
  rows: readonly TranscriptRow[],
  pageSize: number,
  anchor: number | null,
): TranscriptWindowSlice {
  const size = Math.max(1, Math.trunc(pageSize));
  const total = rows.length;
  const tailStart = Math.max(0, total - size);
  const start =
    anchor === null
      ? tailStart
      : Math.min(Math.max(0, Math.trunc(anchor)), tailStart);
  const end = Math.min(total, start + size);
  return {
    rows: rows.slice(start, end),
    start,
    end,
    total,
    hiddenOlder: start,
    hiddenNewer: Math.max(0, total - end),
  };
}
