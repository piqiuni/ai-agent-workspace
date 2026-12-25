import * as React from 'react';
import { useT, type Translator } from '../i18n/store';
import type { HostStatus } from '../lib/api';

export type NormalizedHostStatus =
  | 'online'
  | 'offline'
  | 'auth_required'
  | 'disabled'
  | 'degraded'
  | 'unknown';

export function normalizeHostStatus(
  status: HostStatus | 'auth_required' | 'degraded' | string | null | undefined,
): NormalizedHostStatus {
  if (status === 'online') return 'online';
  if (status === 'offline') return 'offline';
  if (status === 'auth-required' || status === 'auth_required') return 'auth_required';
  if (status === 'disabled') return 'disabled';
  if (status === 'degraded') return 'degraded';
  return 'unknown';
}

export function hostStatusTone(
  status: NormalizedHostStatus,
): 'ok' | 'bad' | 'warn' | 'idle' {
  if (status === 'online') return 'ok';
  if (status === 'offline') return 'bad';
  if (status === 'auth_required' || status === 'disabled' || status === 'degraded') {
    return 'warn';
  }
  return 'idle';
}

export function hostStatusLabel(
  status: NormalizedHostStatus,
  t: Translator['t'],
): string {
  switch (status) {
    case 'online':
      return t('common.state.online');
    case 'offline':
      return t('common.state.offline');
    case 'auth_required':
      return t('common.state.authRequired');
    case 'disabled':
      return t('common.state.disabled');
    case 'degraded':
      return t('common.state.degraded');
    default:
      return t('common.state.unknown');
  }
}

export interface HostStatusDotProps {
  status: HostStatus | 'auth_required' | 'degraded' | string | null | undefined;
  hostName?: string | null;
  size?: 'sm' | 'md';
  className?: string;
}

/**
 * Unified connection status indicator dot placed consistently next to every
 * Host name across sidebar headers, host pickers, filter bars, and badges.
 */
export function HostStatusDot({
  status,
  hostName,
  size = 'md',
  className,
}: HostStatusDotProps) {
  const { t } = useT();
  const normalized = normalizeHostStatus(status);
  const tone = hostStatusTone(normalized);
  const statusText = hostStatusLabel(normalized, t);
  const accessibleLabel = hostName ? `${hostName}: ${statusText}` : statusText;
  const classes = [
    'status-dot',
    `status-dot--${tone}`,
    'host-status-dot',
    size === 'sm' ? 'host-status-dot--sm' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span
      className={classes}
      role="img"
      title={accessibleLabel}
      aria-label={accessibleLabel}
      data-host-status={normalized}
      data-testid="host-status-dot"
    >
      <span className="status-dot__dot" aria-hidden="true" />
    </span>
  );
}
