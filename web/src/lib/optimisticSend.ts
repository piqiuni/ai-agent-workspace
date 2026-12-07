import { useSyncExternalStore } from 'react';
import type { TranscriptStore, TurnView } from './transcriptStore';

export const SEND_ACTIVITY_EVENT = 'sovrel:send-activity';

export interface OptimisticSendEntry {
  id: string;
  hostId: string;
  sessionId: string;
  text: string;
  startedAt: number;
  baselineTurnCount: number;
  baselineTailTurnId: string | null;
  phase: 'sending' | 'streaming';
}

export interface OptimisticSendDisplayState {
  entry: OptimisticSendEntry;
  showUserMessage: boolean;
  phase: 'sending' | 'streaming';
}

interface SessionTailInfo {
  turnCount: number;
  tailTurnId: string | null;
}

const OPTIMISTIC_STALE_MS = 90_000;
const EMPTY_LIST: readonly OptimisticSendEntry[] = [];

const entriesBySession = new Map<string, OptimisticSendEntry[]>();
const tailBySession = new Map<string, SessionTailInfo>();
const listeners = new Set<() => void>();
let nextIdSeq = 1;

function sessionKey(hostId: string, sessionId: string): string {
  return `${hostId}::${sessionId}`;
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function dispatchSendActivity(active: boolean, hostId?: string | null, sessionId?: string | null): void {
  if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent(SEND_ACTIVITY_EVENT, { detail: { active, hostId: hostId ?? null, sessionId: sessionId ?? null } }),
  );
}

export function reportSessionTranscriptTail(
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
  tailTurnId: string | null,
  turnCount: number,
): void {
  if (!hostId || !sessionId) return;
  tailBySession.set(sessionKey(hostId, sessionId), { tailTurnId, turnCount });
}

export function beginOptimisticSend(options: {
  hostId: string;
  sessionId: string;
  text: string;
  phase?: 'sending' | 'streaming';
  startedAt?: number;
}): string {
  const { hostId, sessionId, text, phase = 'sending', startedAt = Date.now() } = options;
  const key = sessionKey(hostId, sessionId);
  const tail = tailBySession.get(key) ?? { turnCount: 0, tailTurnId: null };
  const id = `opt-send-${Date.now()}-${nextIdSeq++}`;
  const existing = entriesBySession.get(key) ?? [];
  const nextEntry: OptimisticSendEntry = {
    id,
    hostId,
    sessionId,
    text,
    startedAt,
    baselineTurnCount: tail.turnCount,
    baselineTailTurnId: tail.tailTurnId,
    phase,
  };
  entriesBySession.set(key, [...existing.filter((item) => Date.now() - item.startedAt < OPTIMISTIC_STALE_MS), nextEntry]);
  dispatchSendActivity(true, hostId, sessionId);
  emit();
  return id;
}

export function markOptimisticSendStreaming(id: string): void {
  let changed = false;
  for (const [key, list] of entriesBySession.entries()) {
    const idx = list.findIndex((entry) => entry.id === id);
    if (idx === -1) continue;
    if (list[idx]!.phase === 'streaming') return;
    const next = [...list];
    next[idx] = { ...list[idx]!, phase: 'streaming' };
    entriesBySession.set(key, next);
    changed = true;
    break;
  }
  if (changed) emit();
}

export function cancelOptimisticSend(id: string): void {
  let changed = false;
  let clearedEntry: OptimisticSendEntry | null = null;
  for (const [key, list] of entriesBySession.entries()) {
    const idx = list.findIndex((entry) => entry.id === id);
    if (idx === -1) continue;
    clearedEntry = list[idx] ?? null;
    const next = list.filter((entry) => entry.id !== id);
    if (next.length === 0) entriesBySession.delete(key);
    else entriesBySession.set(key, next);
    changed = true;
    break;
  }
  if (changed) {
    if (clearedEntry && entriesBySession.size === 0) {
      dispatchSendActivity(false, clearedEntry.hostId, clearedEntry.sessionId);
    }
    emit();
  }
}

export function hasAnyActiveOptimisticSend(): boolean {
  const now = Date.now();
  for (const list of entriesBySession.values()) {
    if (list.some((entry) => now - entry.startedAt < OPTIMISTIC_STALE_MS)) return true;
  }
  return false;
}

export function resetOptimisticSendStoreForTests(): void {
  entriesBySession.clear();
  tailBySession.clear();
  emit();
}

/**
 * Determines whether a live optimistic send entry is still needed for display
 * and whether the real SSE user message is already rendered by `TurnSection`.
 */
export function resolveOptimisticDisplayState(
  entry: OptimisticSendEntry,
  structure: readonly TurnView[],
  store: TranscriptStore,
  now = Date.now(),
): OptimisticSendDisplayState | null {
  if (now - entry.startedAt >= OPTIMISTIC_STALE_MS) return null;

  const candidateTurn =
    structure.length > entry.baselineTurnCount
      ? structure[structure.length - 1]
      : structure.length > 0 && structure[structure.length - 1]!.id !== entry.baselineTailTurnId
        ? structure[structure.length - 1]
        : null;

  if (!candidateTurn) {
    return { entry, showUserMessage: true, phase: entry.phase };
  }

  let hasUserItem = false;
  let hasResponseItem = false;
  for (const itemId of candidateTurn.itemIds) {
    const item = store.getItem(itemId);
    if (!item) continue;
    if (item.type === 'userMessage') hasUserItem = true;
    else hasResponseItem = true;
  }

  if (hasResponseItem || candidateTurn.status !== 'running') {
    return null;
  }

  return {
    entry,
    showUserMessage: !hasUserItem,
    phase: 'streaming',
  };
}

export function useOptimisticSends(
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
): readonly OptimisticSendEntry[] {
  const key = hostId && sessionId ? sessionKey(hostId, sessionId) : '';
  return useSyncExternalStore(
    (onStoreChange) => {
      listeners.add(onStoreChange);
      return () => {
        listeners.delete(onStoreChange);
      };
    },
    () => (key ? entriesBySession.get(key) ?? EMPTY_LIST : EMPTY_LIST),
    () => EMPTY_LIST,
  );
}
