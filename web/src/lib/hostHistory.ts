import type { HostHistoryEvent } from './api';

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

function failureDetail(event: HostHistoryEvent): string {
  if (event.status === 'auth-required' || event.errorKind === 'auth-required') {
    return event.error ?? 'Provider requires login';
  }
  if (event.error) return event.error;
  switch (event.errorKind) {
    case 'unreachable':
      return 'Host could not be reached';
    case 'timeout':
      return 'Host did not respond before the deadline';
    case 'cli-missing':
      return 'Codex CLI was not found on the Host';
    case 'protocol-error':
      return 'Provider rejected the connection';
    default:
      return 'Host connection failed';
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
        ? event.status === 'auth-required'
          ? 'Login required'
          : 'Offline'
        : 'Recovered',
      detail: failure ? failureDetail(event) : 'Host connection restored',
      at: event.at,
    });
  }
  items.sort((left, right) => right.at - left.at);
  return items.slice(0, Math.max(0, limit));
}

export function hostHistoryEmptyMessage(
  items: HostHistoryItem[] | null,
  error: boolean,
): string {
  if (!items) return error ? 'Host history is unavailable' : 'Checking Host history';
  return 'No Host failures or recoveries recorded';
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
export function reconnectFailureMessage({
  kind,
  status,
  code,
}: {
  kind?: string | null;
  status?: number | null;
  code?: string | null;
}): string {
  if (status === 409 && code === 'conflict') return 'Host is disabled';
  switch (kind) {
    case 'auth-required':
      return 'Login is still required';
    case 'timeout':
      return 'Host did not respond';
    case 'cli-missing':
      return 'Codex CLI is missing on the Host';
    case 'protocol-error':
      return 'Provider rejected the connection';
    case 'disabled':
      return 'Host is disabled';
    case 'unreachable':
      return 'Host is still unreachable';
    default:
      return 'Host could not be reconnected';
  }
}
