import type { SessionFailure } from './api';

export interface SessionFailureItem {
  key: string;
  hostId: string;
  hostName: string;
  hostKind: SessionFailure['hostKind'];
  threadId: string;
  threadTitle: string;
  turnId: string;
  detail: string;
  errorCode: string | null;
  at: number;
}

/**
 * Project only persisted Provider terminal failures. The server writes these
 * from explicit `turn/completed` notifications; this projection never infers a
 * failure from session status or a rollout snapshot.
 */
export function buildSessionFailures(failures: SessionFailure[]): SessionFailureItem[] {
  const seen = new Set<string>();
  return failures
    .filter((failure) => failure.status === 'failed' && failure.hostId && failure.threadId)
    .sort((left, right) => right.at - left.at)
    .flatMap((failure) => {
      const key = `${failure.hostId}:${failure.threadId}:${failure.turnId}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [
        {
          key,
          hostId: failure.hostId,
          hostName: failure.hostName || failure.hostId,
          hostKind: failure.hostKind,
          threadId: failure.threadId,
          threadTitle:
            failure.threadTitle?.trim() || `Session ${failure.threadId.slice(0, 8)}`,
          turnId: failure.turnId,
          detail: failure.error?.trim() || failure.errorCode?.trim() || 'Turn failed',
          errorCode: failure.errorCode,
          at: failure.at,
        },
      ];
    });
}

export function sessionFailuresEmptyMessage(
  items: SessionFailureItem[] | null,
  failed: boolean,
): string {
  if (failed) return 'Session failures are unavailable';
  if (!items) return 'Checking session failures';
  return 'No Provider terminal session failures recorded';
}
