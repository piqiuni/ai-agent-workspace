import type { SessionSummary } from './api';
import { normalizeSessionOwnership } from './readonlySession';

export type SessionMarkTone = 'running' | 'done' | 'error' | 'unknown';

/**
 * Static history sessions (read-only Paseo mirrors, local AGY brain snapshots,
 * or linked-readonly transcripts) have no Sovrel-managed live turn and must
 * never display a spinning "in progress" indicator in the sidebar.
 */
export function isStaticReadonlySession(
  session:
    | Pick<
        SessionSummary,
        'id' | 'source' | 'ownership' | 'status' | 'liveOwner' | 'externalBusy' | 'externalActivity'
      >
    | null
    | undefined,
): boolean {
  if (!session) return false;
  const normalized = normalizeSessionOwnership(session);
  if (normalized.liveOwner === 'hub' || normalized.ownership === 'hub-owned') return false;
  if (
    normalized.externalBusy === true &&
    normalized.liveOwner === 'external'
  ) {
    return false;
  }
  if (session.ownership === 'linked-readonly') return true;
  if (session.source === 'paseo' || session.source === 'agy-local') return true;
  return session.id.startsWith('paseo:');
}

export function isSessionActivelyRunning(
  session:
    | Pick<
        SessionSummary,
        'id' | 'source' | 'ownership' | 'status' | 'liveOwner' | 'externalBusy' | 'externalActivity'
      >
    | null
    | undefined,
): boolean {
  if (!session || isStaticReadonlySession(session)) return false;
  return normalizeSessionOwnership(session).status === 'running';
}

export function isSessionWaitingApproval(
  session:
    | Pick<
        SessionSummary,
        'id' | 'source' | 'ownership' | 'status' | 'liveOwner' | 'externalBusy' | 'externalActivity'
      >
    | null
    | undefined,
): boolean {
  if (!session || isStaticReadonlySession(session)) return false;
  return normalizeSessionOwnership(session).status === 'waiting';
}

/**
 * Resolves the sidebar / history / tab status mark.
 * Only genuinely active (`running` / `waiting`) live sessions spin; stale
 * `lastTurnStatus: "inProgress"` from historical sessions never revives a
 * ghost spinner once `status` is idle or unknown.
 */
export function resolveSessionMark(
  session: Pick<
    SessionSummary,
    'id' | 'source' | 'ownership' | 'status' | 'lastTurnStatus' | 'liveOwner' | 'externalBusy' | 'externalActivity'
  >,
): SessionMarkTone {
  session = normalizeSessionOwnership(session);
  if (isStaticReadonlySession(session)) {
    return session.status === 'error' ? 'error' : 'done';
  }
  if (session.status === 'running' || session.status === 'waiting') {
    return 'running';
  }
  const last = (session.lastTurnStatus ?? '').toLowerCase();
  if (/fail|error/.test(last) || session.status === 'error') return 'error';
  if (/abort|interrupt|cancel/.test(last)) return 'unknown';
  if (session.status === 'idle') return 'done';
  return 'unknown';
}
