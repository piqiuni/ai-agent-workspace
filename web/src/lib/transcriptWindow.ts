import type { TurnView } from './transcriptStore';

export const DEFAULT_TRANSCRIPT_TURN_WINDOW = 40;
export const MEMORY_TRIM_EVENT = 'sovrel:trim-memory';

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
  totalTurns: number;
  hiddenOlderTurns: number;
  hiddenNewerTurns: number;
}

export interface MemoryDiagnosticsSnapshot {
  jsHeapUsedMb: number | null;
  jsHeapTotalMb: number | null;
  jsHeapLimitMb: number | null;
  domNodes: number;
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

function normalizeTurnCap(maxTurns?: number): number | null {
  return typeof maxTurns === 'number' && Number.isFinite(maxTurns) && maxTurns > 0
    ? Math.trunc(maxTurns)
    : null;
}

function countDistinctTurns(rows: readonly TranscriptRow[], from: number, to: number): number {
  let count = 0;
  let lastTurnId: string | null = null;
  for (let i = from; i < to; i += 1) {
    const turnId = rows[i]?.turnId ?? null;
    if (turnId !== null && turnId !== lastTurnId) {
      count += 1;
      lastTurnId = turnId;
    }
  }
  return count;
}

/**
 * Compute the exact start row of the newest (tail) window when bounded by both
 * `pageSize` (rows) and optional `maxTurns` (distinct turns).
 */
export function effectiveTailStart(
  rows: readonly TranscriptRow[],
  pageSize: number,
  maxTurns?: number,
): number {
  const size = Math.max(1, Math.trunc(pageSize));
  const total = rows.length;
  const rowTailStart = Math.max(0, total - size);
  const turnCap = normalizeTurnCap(maxTurns);
  if (turnCap === null || total === 0) return rowTailStart;

  let seenTurns = 0;
  let lastTurnId: string | null = null;
  let boundedStart = total;
  for (let i = total - 1; i >= rowTailStart; i -= 1) {
    const turnId = rows[i]!.turnId;
    if (turnId !== lastTurnId) {
      if (seenTurns >= turnCap) break;
      seenTurns += 1;
      lastTurnId = turnId;
    }
    boundedStart = i;
  }
  return boundedStart;
}

/**
 * Resolve a bounded row and turn window. `anchor === null` follows the newest
 * rows; a numeric anchor pins the window while older history is being read.
 * When `maxTurns` is set, long 200+ turn conversations stay bounded to at most
 * `maxTurns` distinct turns in the DOM without breaking few-turn heavy sessions.
 */
export function transcriptWindowSlice(
  rows: readonly TranscriptRow[],
  pageSize: number,
  anchor: number | null,
  maxTurns?: number,
): TranscriptWindowSlice {
  const size = Math.max(1, Math.trunc(pageSize));
  const total = rows.length;
  const tailStart = effectiveTailStart(rows, size, maxTurns);
  const start =
    anchor === null
      ? tailStart
      : Math.min(Math.max(0, Math.trunc(anchor)), tailStart);
  let end = Math.min(total, start + size);

  const turnCap = normalizeTurnCap(maxTurns);
  if (turnCap !== null && anchor !== null && end > start) {
    let seenTurns = 0;
    let lastTurnId: string | null = null;
    let boundedEnd = start;
    for (let i = start; i < end; i += 1) {
      const turnId = rows[i]!.turnId;
      if (turnId !== lastTurnId) {
        if (seenTurns >= turnCap) break;
        seenTurns += 1;
        lastTurnId = turnId;
      }
      boundedEnd = i + 1;
    }
    end = boundedEnd;
  }

  const totalTurns = countDistinctTurns(rows, 0, total);
  const splitBeforeStart =
    start > 0 && start < total && rows[start - 1]?.turnId === rows[start]?.turnId ? 1 : 0;
  const splitAfterEnd =
    end > 0 && end < total && rows[end - 1]?.turnId === rows[end]?.turnId ? 1 : 0;
  const hiddenOlderTurns = Math.max(0, countDistinctTurns(rows, 0, start) - splitBeforeStart);
  const hiddenNewerTurns = Math.max(0, countDistinctTurns(rows, end, total) - splitAfterEnd);

  return {
    rows: rows.slice(start, end),
    start,
    end,
    total,
    hiddenOlder: start,
    hiddenNewer: Math.max(0, total - end),
    totalTurns,
    hiddenOlderTurns,
    hiddenNewerTurns,
  };
}

/** Step one page older while keeping overlap so the scroll anchor stays mounted. */
export function stepOlderAnchor(
  slice: Pick<TranscriptWindowSlice, 'start' | 'end'>,
  stepRows: number,
): number {
  const rendered = Math.max(1, slice.end - slice.start);
  const delta = Math.max(1, Math.min(Math.trunc(stepRows), Math.max(1, Math.floor(rendered / 2))));
  return Math.max(0, slice.start - delta);
}

/** Step one page newer without skipping turns, snapping to tail (`null`) at the end. */
export function stepNewerAnchor(
  rows: readonly TranscriptRow[],
  slice: Pick<TranscriptWindowSlice, 'start' | 'end'>,
  stepRows: number,
  windowSize: number,
  maxTurns?: number,
): number | null {
  const tailStart = effectiveTailStart(rows, windowSize, maxTurns);
  const rendered = Math.max(1, slice.end - slice.start);
  const delta = Math.max(1, Math.min(Math.trunc(stepRows), Math.max(1, Math.floor(rendered / 2))));
  const next = Math.min(tailStart, slice.start + delta);
  return next >= tailStart ? null : next;
}

/** Resolve a row anchor that brings a target turn (e.g. from search) into view. */
export function resolveTurnRevealAnchor(
  rows: readonly TranscriptRow[],
  targetTurnId: string,
  windowSize: number,
  maxTurns?: number,
): number | null {
  const index = rows.findIndex((row) => row.turnId === targetTurnId);
  if (index < 0) return null;
  const size = Math.max(1, Math.trunc(windowSize));
  const tailStart = effectiveTailStart(rows, size, maxTurns);
  if (index >= tailStart) return null;

  const rowLead = Math.floor(size / 4);
  const minRow = Math.max(0, index - rowLead);
  const turnCap = normalizeTurnCap(maxTurns);
  if (turnCap === null) return Math.min(minRow, tailStart);

  const turnLead = Math.max(1, Math.floor(turnCap / 4));
  let seenTurns = 0;
  let lastTurnId: string | null = rows[index]!.turnId;
  let candidate = index;
  for (let i = index - 1; i >= minRow; i -= 1) {
    const turnId = rows[i]!.turnId;
    if (turnId !== lastTurnId) {
      if (seenTurns >= turnLead) break;
      seenTurns += 1;
      lastTurnId = turnId;
    }
    candidate = i;
  }
  return Math.min(candidate, tailStart);
}

export function captureMemoryDiagnostics(): MemoryDiagnosticsSnapshot {
  const domNodes =
    typeof document !== 'undefined' && typeof document.getElementsByTagName === 'function'
      ? document.getElementsByTagName('*').length
      : 0;
  const perf =
    typeof performance !== 'undefined'
      ? (performance as Performance & {
          memory?: {
            usedJSHeapSize?: number;
            totalJSHeapSize?: number;
            jsHeapSizeLimit?: number;
          };
        })
      : undefined;
  const mem = perf?.memory;
  const toMb = (bytes: number | undefined): number | null =>
    typeof bytes === 'number' && Number.isFinite(bytes)
      ? Math.round((bytes / (1024 * 1024)) * 10) / 10
      : null;

  return {
    jsHeapUsedMb: toMb(mem?.usedJSHeapSize),
    jsHeapTotalMb: toMb(mem?.totalJSHeapSize),
    jsHeapLimitMb: toMb(mem?.jsHeapSizeLimit),
    domNodes,
  };
}

/** Notify mounted views to drop hidden/expanded caches and ask Tauri to trim working set. */
export async function releaseHiddenCaches(): Promise<MemoryDiagnosticsSnapshot> {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(MEMORY_TRIM_EVENT));
    const tauriWindow = window as Window & {
      __TAURI_INTERNALS__?: { invoke?: (cmd: string) => Promise<unknown> };
    };
    try {
      await tauriWindow.__TAURI_INTERNALS__?.invoke?.('trim_webview_memory');
    } catch {
      /* browser preview or command unavailable */
    }
  }
  return captureMemoryDiagnostics();
}
