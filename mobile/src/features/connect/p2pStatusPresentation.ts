import type { AppCopy } from '../../i18n/copy';
import type {
  P2pPathStatusSnapshot,
  P2pStayOnRelayReason,
} from '../../transport/routes/p2pPathTypes';

export type P2pPathStatusTone = 'neutral' | 'accent' | 'success';

export interface P2pPathStatusPresentation {
  readonly label: string;
  readonly reason: string;
  readonly tone: P2pPathStatusTone;
  readonly isDirect: boolean;
}

export function isDirectPathActive(snapshot: P2pPathStatusSnapshot): boolean {
  return (
    snapshot.effectivePath === 'direct' &&
    snapshot.switchState === 'committed' &&
    snapshot.authState === 'authenticated' &&
    snapshot.qualityState === 'passed'
  );
}

export function isBackgroundDirectCheckActive(snapshot: P2pPathStatusSnapshot): boolean {
  return (
    snapshot.candidateState === 'gathering' ||
    snapshot.iceState === 'checking' ||
    snapshot.authState === 'handshaking' ||
    snapshot.qualityState === 'sampling' ||
    snapshot.switchState === 'preparing' ||
    snapshot.switchState === 'barrier' ||
    snapshot.switchState === 'committing' ||
    snapshot.stayOnRelayReason === 'checking_direct'
  );
}

function reasonCopyKey(
  reason: P2pStayOnRelayReason,
): keyof AppCopy['connect'] {
  switch (reason) {
    case 'none':
      return 'p2pReasonNone';
    case 'direct_not_attempted':
      return 'p2pReasonDirectNotAttempted';
    case 'checking_direct':
      return 'p2pReasonCheckingDirect';
    case 'policy_unavailable':
      return 'p2pReasonPolicyUnavailable';
    case 'policy_disabled':
      return 'p2pReasonPolicyDisabled';
    case 'kill_switched':
      return 'p2pReasonKillSwitched';
    case 'platform_unsupported':
      return 'p2pReasonPlatformUnsupported';
    case 'permission_denied':
      return 'p2pReasonPermissionDenied';
    case 'strict_route_preference':
      return 'p2pReasonStrictRoutePreference';
    case 'direct_unavailable':
      return 'p2pReasonDirectUnavailable';
    case 'quality_not_better':
      return 'p2pReasonQualityNotBetter';
    case 'backoff_cooling':
      return 'p2pReasonBackoffCooling';
    case 'attempt_limit_reached':
      return 'p2pReasonAttemptLimitReached';
    case 'app_backgrounded':
      return 'p2pReasonAppBackgrounded';
    case 'network_changed':
      return 'p2pReasonNetworkChanged';
    case 'auth_invalidated':
      return 'p2pReasonAuthInvalidated';
    case 'cleanup_blocked':
      return 'p2pReasonCleanupBlocked';
    case 'handoff_disabled':
      return 'p2pReasonHandoffDisabled';
  }
}

/**
 * Projects the 6 orthogonal P2P states into strictly read-only, non-technical
 * user-facing copy. Direct is claimed ONLY when effectivePath=direct,
 * switchState=committed, authState=authenticated, and qualityState=passed.
 */
export function presentP2pPathStatus(
  snapshot: P2pPathStatusSnapshot,
  copy: AppCopy['connect'],
): P2pPathStatusPresentation {
  if (isDirectPathActive(snapshot)) {
    return Object.freeze({
      label: copy.p2pPathDirect,
      reason: copy.p2pReasonNone,
      tone: 'success',
      isDirect: true,
    });
  }
  const reason = copy[reasonCopyKey(snapshot.stayOnRelayReason)];
  if (snapshot.effectivePath === 'relay' || snapshot.relayReady) {
    const checking = isBackgroundDirectCheckActive(snapshot);
    return Object.freeze({
      label: checking ? copy.p2pPathRelayChecking : copy.p2pPathRelay,
      reason: checking ? copy.p2pReasonCheckingDirect : reason,
      tone: checking ? 'accent' : 'success',
      isDirect: false,
    });
  }
  return Object.freeze({
    label: copy.p2pPathIdle,
    reason,
    tone: 'neutral',
    isDirect: false,
  });
}
