import type { SessionStageErrorCode } from '../features/session/types';
import type { WorkErrorCode } from '../features/work/types';

export type BlockingSourceErrorCode =
  | 'permission_denied'
  | 'unsupported'
  | 'incompatible'
  | 'unknown_result';

export function blockingWorkErrorCode(
  reason: string | null | undefined,
): BlockingSourceErrorCode | null {
  if (reason === 'permission-denied' || reason === 'permission_denied') {
    return 'permission_denied';
  }
  if (reason === 'unsupported') return 'unsupported';
  if (reason === 'incompatible') return 'incompatible';
  if (reason === 'unknown' || reason === 'unknown_result') return 'unknown_result';
  return null;
}

export function blockingSessionErrorCode(
  reason: string | null | undefined,
): SessionStageErrorCode | null {
  return blockingWorkErrorCode(reason);
}

export function sourceReasonForWorkError(
  code: WorkErrorCode | null,
): 'permission-denied' | 'unsupported' | 'incompatible' | 'unknown' | null {
  if (code === 'permission_denied') return 'permission-denied';
  if (code === 'unsupported') return 'unsupported';
  if (code === 'incompatible') return 'incompatible';
  if (code === 'unknown_result') return 'unknown';
  return null;
}
