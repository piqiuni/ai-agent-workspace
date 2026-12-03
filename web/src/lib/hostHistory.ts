import type { HostHistoryEvent } from './api';
import '../i18n/dialogCatalogs';
import type { Translator } from '../i18n/store';

export type HostHistoryTone = 'failure' | 'recovery';

export interface HostHistoryItem {
  key: string;
  hostId: string;
  hostName: string;
  tone: HostHistoryTone;
  label: string;
  detail: string;
  at: number;
}

const FAILURE_STATUSES = new Set<HostHistoryEvent['status']>(['offline', 'auth-required']);

function failureLabel(event: HostHistoryEvent, t?: Translator['t']): string {
  if (event.errorKind === 'host-key') {
    return t ? t('dialog.approval.history.hostKey') : 'Host key verification failed';
  }
  if (event.status === 'auth-required') {
    return t ? t('dialog.approval.history.loginRequired') : 'Login required';
  }
  return t ? t('dialog.approval.history.offline') : 'Offline';
}

function failureDetail(event: HostHistoryEvent, t?: Translator['t']): string {
  if (event.errorKind === 'host-key') {
    return (
      event.error ??
      (t
        ? t('dialog.approval.history.hostKeyDetail')
        : 'SSH host key verification failed; verify the host key before reconnecting')
    );
  }
  if (event.status === 'auth-required' || event.errorKind === 'auth-required') {
    return (
      event.error ??
      (t ? t('dialog.approval.history.providerLogin') : 'Provider requires login')
    );
  }
  if (event.error) return event.error;
  switch (event.errorKind) {
    case 'unreachable':
      return t ? t('dialog.approval.history.unreachable') : 'Host could not be reached';
    case 'timeout':
      return t
        ? t('dialog.approval.history.timeout')
        : 'Host did not respond before the deadline';
    case 'cli-missing':
      return t
        ? t('dialog.approval.history.cliMissing')
        : 'Codex CLI was not found on the Host';
    case 'protocol-error':
      return t
        ? t('dialog.approval.history.protocolError')
        : 'Provider rejected the connection';
    default:
      return t ? t('dialog.approval.history.failed') : 'Host connection failed';
  }
}

/**
 * Project durable Host lifecycle events into the inbox. A recovery must have a
 * recorded failure before it; an `online` event whose previous status was
 * unknown is a first connection, not a recovery, and stays out of this slice.
 */
export function buildHostHistory(
  events: HostHistoryEvent[],
  limit = 12,
  t?: Translator['t'],
): HostHistoryItem[] {
  const items: HostHistoryItem[] = [];
  for (const event of events) {
    const failure = FAILURE_STATUSES.has(event.status);
    const recovered =
      event.status === 'online' &&
      (event.previousStatus === 'offline' || event.previousStatus === 'auth-required');
    if (!failure && !recovered) continue;
    items.push({
      key: event.id,
      hostId: event.hostId,
      hostName: event.hostName,
      tone: failure ? 'failure' : 'recovery',
      label: failure
        ? failureLabel(event, t)
        : t
          ? t('dialog.approval.history.recovered')
          : 'Recovered',
      detail: failure
        ? failureDetail(event, t)
        : t
          ? t('dialog.approval.history.restored')
          : 'Host connection restored',
      at: event.at,
    });
  }
  items.sort((left, right) => right.at - left.at);
  return items.slice(0, Math.max(0, limit));
}

export function hostHistoryEmptyMessage(
  items: HostHistoryItem[] | null,
  error: boolean,
  t?: Translator['t'],
): string {
  if (!items) {
    return error
      ? t
        ? t('dialog.approval.history.unavailable')
        : 'Host history is unavailable'
      : t
        ? t('dialog.approval.history.checking')
        : 'Checking Host history';
  }
  return t
    ? t('dialog.approval.history.empty')
    : 'No Host failures or recoveries recorded';
}

/**
 * Pick the newest Host history row per Host, then return only unresolved
 * failures whose Host is currently enabled. A later recovery makes an older
 * failure non-actionable, and a disabled Host must not be probed from here.
 */
export function unresolvedFailureKeys(
  items: HostHistoryItem[],
  enabledHostIds: ReadonlySet<string>,
): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const item of items) {
    if (seen.has(item.hostId)) continue;
    seen.add(item.hostId);
    if (item.tone === 'failure' && enabledHostIds.has(item.hostId)) keys.push(item.key);
  }
  return keys;
}

/**
 * Fixed reconnect feedback for the inbox. Unknown Provider kinds and internal
 * failures get a generic message instead of claiming the Host is unreachable.
 */
export function reconnectFailureMessage(
  {
    kind,
    status,
    code,
  }: {
    kind?: string | null;
    status?: number | null;
    code?: string | null;
  },
  t?: Translator['t'],
): string {
  if (status === 409 && code === 'conflict') {
    return t
      ? t('dialog.approval.history.reconnectDisabled')
      : 'Host is disabled';
  }
  switch (kind) {
    case 'auth-required':
      return t
        ? t('dialog.approval.history.reconnectAuthRequired')
        : 'Login is still required';
    case 'host-key':
      return t
        ? t('dialog.approval.history.reconnectHostKey')
        : 'SSH host key verification still fails';
    case 'timeout':
      return t ? t('dialog.approval.history.reconnectTimeout') : 'Host did not respond';
    case 'cli-missing':
      return t
        ? t('dialog.approval.history.reconnectCliMissing')
        : 'Codex CLI is missing on the Host';
    case 'protocol-error':
      return t
        ? t('dialog.approval.history.reconnectProtocolError')
        : 'Provider rejected the connection';
    case 'disabled':
      return t
        ? t('dialog.approval.history.reconnectDisabled')
        : 'Host is disabled';
    case 'unreachable':
      return t
        ? t('dialog.approval.history.reconnectUnreachable')
        : 'Host is still unreachable';
    default:
      return t
        ? t('dialog.approval.history.reconnectFailed')
        : 'Host could not be reconnected';
  }
}
