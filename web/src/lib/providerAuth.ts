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
