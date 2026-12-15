import type {
  HostProviderAuthMatrix,
  HostProviderAuthProvider,
  ProviderAuthRefreshTarget,
  ProviderId,
} from './api';
import type { MessageKey } from '../i18n/types';

export const PROVIDER_AUTH_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  'claude-code': 'Claude',
  agy: 'AGY',
};

export type ProviderAuthBadgeTone = 'ok' | 'warn' | 'error' | 'muted';

export interface ProviderAuthBadge {
  tone: ProviderAuthBadgeTone;
  labelKey: MessageKey;
  detailKey: MessageKey;
}

/**
 * Collapse a cached CLI probe into one of the four user-facing states. The
 * probe never exposes raw output, paths, or tokens, so this stays a pure enum
 * projection. Claude and AGY do not report login state through the probe and
 * therefore legitimately land on "login unknown".
 */
export function providerAuthBadge(row: HostProviderAuthProvider): ProviderAuthBadge {
  if (row.availability === null) {
    return {
      tone: 'muted',
      labelKey: 'settings.providerAuth.notChecked',
      detailKey: 'settings.providerAuth.notCheckedDetail',
    };
  }
  if (row.availability === 'missing') {
    if (row.errorKind === 'cli-not-executable') {
      return {
        tone: 'error',
        labelKey: 'settings.providerAuth.cliNotExecutable',
        detailKey: 'settings.providerAuth.cliNotExecutableDetail',
      };
    }
    return {
      tone: 'error',
      labelKey: 'settings.providerAuth.cliMissing',
      detailKey: 'settings.providerAuth.cliMissingDetail',
    };
  }
  if (row.availability === 'unsupported') {
    return {
      tone: 'muted',
      labelKey: 'settings.providerAuth.notConfigured',
      detailKey: 'settings.providerAuth.notConfiguredDetail',
    };
  }
  if (row.availability !== 'available') {
    if (row.errorKind === 'host-key') {
      return {
        tone: 'error',
        labelKey: 'settings.providerAuth.hostKey',
        detailKey: 'settings.providerAuth.hostKeyDetail',
      };
    }
    if (row.errorKind === 'auth-required') {
      return {
        tone: 'warn',
        labelKey: 'settings.providerAuth.sshAuthRequired',
        detailKey: 'settings.providerAuth.sshAuthRequiredDetail',
      };
    }
    if (row.errorKind === 'unreachable') {
      return {
        tone: 'warn',
        labelKey: 'settings.providerAuth.unreachable',
        detailKey: 'settings.providerAuth.unreachableDetail',
      };
    }
    if (row.errorKind === 'timeout') {
      return {
        tone: 'warn',
        labelKey: 'settings.providerAuth.probeTimeout',
        detailKey: 'settings.providerAuth.probeTimeoutDetail',
      };
    }
    if (row.errorKind === 'internal' || row.errorKind === 'transport') {
      return {
        tone: 'warn',
        labelKey: 'settings.providerAuth.probeFailed',
        detailKey: 'settings.providerAuth.probeFailedDetail',
      };
    }
    if (row.errorKind === 'failed') {
      return {
        tone: 'warn',
        labelKey: 'settings.providerAuth.cliCheckFailed',
        detailKey: 'settings.providerAuth.cliCheckFailedDetail',
      };
    }
    return {
      tone: 'warn',
      labelKey: 'settings.providerAuth.unknown',
      detailKey: 'settings.providerAuth.unknownDetail',
    };
  }
  if (row.loginStatus === 'authenticated') {
    return {
      tone: 'ok',
      labelKey: 'settings.providerAuth.signedIn',
      detailKey: 'settings.providerAuth.signedInDetail',
    };
  }
  if (row.loginStatus === 'unauthenticated') {
    return {
      tone: 'warn',
      labelKey: 'settings.providerAuth.notSignedIn',
      detailKey: 'settings.providerAuth.notSignedInDetail',
    };
  }
  return {
    tone: 'warn',
    labelKey: 'settings.providerAuth.loginUnknown',
    detailKey: 'settings.providerAuth.loginUnknownDetail',
  };
}

/** True when a CLI is available and already authenticated (persistent login state). */
export function isProviderAuthAuthenticated(row: HostProviderAuthProvider): boolean {
  return row.availability === 'available' && row.loginStatus === 'authenticated';
}

/**
 * Only surface the stale cache pill when a row is NOT already authenticated.
 * Signed-in CLI credentials persist beyond the probe cache TTL, so tagging them
 * "stale / 已过期" just because a probe is >10m old creates false alarm noise.
 */
export function shouldShowProviderAuthStaleBadge(row: HostProviderAuthProvider): boolean {
  return Boolean(row.stale && !isProviderAuthAuthenticated(row));
}

/** Flatten the matrix into explicit refresh targets; optional Host narrowing
 * backs the per-Host Refresh button. */
export function providerAuthTargets(
  matrix: HostProviderAuthMatrix | null,
  hostIds?: readonly string[],
): ProviderAuthRefreshTarget[] {
  if (!matrix) return [];
  const allowed = hostIds ? new Set(hostIds) : null;
  const targets: ProviderAuthRefreshTarget[] = [];
  for (const group of matrix.groups) {
    if (allowed && !allowed.has(group.hostId)) continue;
    for (const provider of group.providers) {
      targets.push({ hostId: group.hostId, provider: provider.provider });
    }
  }
  return targets;
}
