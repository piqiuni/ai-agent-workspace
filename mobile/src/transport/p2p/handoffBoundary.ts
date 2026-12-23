import type { CloseReason } from '@sovrel/p2p-transport';
import type { P2pSessionCloseResult } from '../routes/p2pHandoffTypes';
import type { P2pAttemptCloseResult, P2pAttemptHandle } from './types';

/**
 * Thin boundary translating #466 P2pAttemptHandle close semantics into
 * explicit P2pSessionCloseResult values without modifying WebRTC/ICE/SDP internals.
 */
export function toSessionCloseResultFromAttemptClose(
  result: P2pAttemptCloseResult,
): P2pSessionCloseResult {
  if (result.cleanup === 'complete') {
    return Object.freeze({ ok: true });
  }
  return Object.freeze({
    ok: false,
    error: new Error(`p2p_attempt_cleanup_failed:${result.reason}`),
  });
}

export async function closeAttemptHandleWithResult(
  handle: Pick<P2pAttemptHandle, 'close' | 'getSnapshot'>,
  reason: CloseReason = 'normal',
): Promise<P2pSessionCloseResult> {
  try {
    await handle.close(reason);
    const snapshot = handle.getSnapshot();
    if (snapshot.cleanup !== 'complete') {
      return Object.freeze({
        ok: false,
        error: new Error(`p2p_attempt_cleanup_failed:${reason}:${snapshot.cleanup}`),
      });
    }
    return Object.freeze({ ok: true });
  } catch (error) {
    return Object.freeze({ ok: false, error });
  }
}
