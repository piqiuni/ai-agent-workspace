export type SessionOpenPhase =
  | 'connecting'
  | 'loading-transcript'
  | 'restoring'
  | 'retrying'
  | 'ready'
  | 'timed-out'
  | 'failed';

export interface SessionOpenProgress {
  phase: SessionOpenPhase;
  startedAt: number;
  attempt: number;
  detail: string;
  finishedAt: number | null;
}

export const SESSION_OPEN_TIMEOUT_MS = 20_000;

export function beginSessionOpen(startedAt = Date.now()): SessionOpenProgress {
  return {
    phase: 'connecting',
    startedAt,
    attempt: 0,
    detail: '',
    finishedAt: null,
  };
}

function isTerminal(phase: SessionOpenPhase): boolean {
  return phase === 'ready' || phase === 'timed-out' || phase === 'failed';
}

export function advanceSessionOpen(
  current: SessionOpenProgress,
  phase: SessionOpenPhase,
  options: {
    attempt?: number;
    detail?: string;
    at?: number;
  } = {},
): SessionOpenProgress {
  if (isTerminal(current.phase)) return current;
  const at = options.at ?? Date.now();
  return {
    ...current,
    phase,
    attempt: options.attempt ?? current.attempt,
    detail: options.detail ?? '',
    finishedAt: isTerminal(phase) ? at : null,
  };
}

export function timeoutSessionOpen(
  current: SessionOpenProgress,
  now = Date.now(),
): SessionOpenProgress {
  if (isTerminal(current.phase)) return current;
  return {
    ...current,
    phase: 'timed-out',
    detail: '',
    finishedAt: now,
  };
}

export function failSessionOpen(
  current: SessionOpenProgress,
  detail: string,
  now = Date.now(),
): SessionOpenProgress {
  if (isTerminal(current.phase)) return current;
  return {
    ...current,
    phase: 'failed',
    detail,
    finishedAt: now,
  };
}

export function isSessionOpenPending(
  progress: SessionOpenProgress | null | undefined,
): boolean {
  if (!progress) return false;
  return (
    progress.phase === 'connecting' ||
    progress.phase === 'loading-transcript' ||
    progress.phase === 'restoring' ||
    progress.phase === 'retrying'
  );
}

export function isSessionOpenFailure(
  progress: SessionOpenProgress | null | undefined,
): boolean {
  return progress?.phase === 'timed-out' || progress?.phase === 'failed';
}
