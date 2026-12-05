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
  const tailStart = Math.max(0, total - size);
  let start =
    anchor === null
      ? tailStart
      : Math.min(Math.max(0, Math.trunc(anchor)), tailStart);
  let end = Math.min(total, start + size);

  const turnCap =
    typeof maxTurns === 'number' && Number.isFinite(maxTurns) && maxTurns > 0
      ? Math.trunc(maxTurns)
      : null;

  if (turnCap !== null && end > start) {
    if (anchor === null) {
      let seenTurns = 0;
      let lastTurnId: string | null = null;
      let boundedStart = end;
      for (let i = end - 1; i >= start; i -= 1) {
        const turnId = rows[i]!.turnId;
        if (turnId !== lastTurnId) {
          if (seenTurns >= turnCap) break;
          seenTurns += 1;
          lastTurnId = turnId;
        }
        boundedStart = i;
      }
      start = boundedStart;
    } else {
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

/** Resolve a row anchor that brings a target turn (e.g. from search) into view. */
export function resolveTurnRevealAnchor(
  rows: readonly TranscriptRow[],
  targetTurnId: string,
  windowSize: number,
): number | null {
  const index = rows.findIndex((row) => row.turnId === targetTurnId);
  if (index < 0) return null;
  const size = Math.max(1, Math.trunc(windowSize));
  const tailStart = Math.max(0, rows.length - size);
  if (index >= tailStart) return null;
  return Math.max(0, index - Math.floor(size / 4));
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
