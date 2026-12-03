import { ApiError, type DevicePairingDescriptor, type Host, type PairingScopeEntry } from './api';
import { formatTelemetryExpiry } from './format';
import type { Translator } from '../i18n/store';

export type DevicePairingTone = 'ok' | 'warn' | 'muted';

export interface DevicePairingRow {
  label: string;
  value: string;
  tone: DevicePairingTone;
}

export interface DevicePairingPendingView {
  code: string;
  expiresAt: number;
  ttlSeconds: number;
  expiryLabel: string;
  requestedScope: PairingScopeEntry[];
}

export interface DevicePairingView {
  state: DevicePairingDescriptor['state'];
  stateLabel: string;
  rows: DevicePairingRow[];
  pending: DevicePairingPendingView | null;
  warnings: string[];
}

/**
 * Project the pairing descriptor into operator-facing text. This helper never
 * infers authorization from a pending code and never hides the descriptor's
 * explicit "not granted" posture.
 */
export function describeDevicePairingView(
  descriptor: DevicePairingDescriptor,
  now = Date.now(),
  t?: Translator['t'],
): DevicePairingView {
  const pending = descriptor.pending;
  return {
    state: descriptor.state,
    stateLabel:
      descriptor.state === 'pending_confirmation'
        ? t ? t('settings.security.pairingPending') : 'Pending confirmation'
        : t ? t('settings.security.pairingBlocked') : 'Blocked',
    rows: [
      {
        label: t ? t('common.label.state') : 'State',
        value: descriptor.state,
        tone: descriptor.state === 'pending_confirmation' ? 'warn' : 'muted',
      },
      {
        label: t ? t('common.label.authorization') : 'Authorization',
        value:
          descriptor.authorization.status === 'not_granted'
            ? t ? t('settings.security.notGranted') : 'not granted; human confirmation required'
            : descriptor.authorization.status,
        tone: 'warn',
      },
      {
        label: t ? t('common.label.session') : 'Session',
        value:
          descriptor.sessionBoundary.createsSession ||
          descriptor.sessionBoundary.modifiesCookie
            ? t ? t('settings.security.sessionChanged') : 'session boundary changed'
            : t
              ? t('settings.security.sessionRequired')
              : 'current user required; does not create a session',
        tone:
          descriptor.sessionBoundary.createsSession ||
          descriptor.sessionBoundary.modifiesCookie
            ? 'warn'
            : 'muted',
      },
      {
        label: t ? t('common.label.entrypoint') : 'Entrypoint',
        value:
          descriptor.exposure.publicBindCreated ||
          descriptor.exposure.entrypoint !== 'none'
            ? descriptor.exposure.entrypoint
            : 'none',
        tone:
          descriptor.exposure.publicBindCreated ||
          descriptor.exposure.entrypoint !== 'none'
            ? 'warn'
            : 'muted',
      },
    ],
    pending: pending
      ? {
          code: pending.code,
          expiresAt: pending.expiresAt,
          ttlSeconds: pending.ttlSeconds,
          expiryLabel: formatTelemetryExpiry(pending.expiresAt, now),
          requestedScope: pending.requestedScope ?? [],
        }
      : null,
    warnings: descriptor.warnings,
  };
}

export function pairingIntentError(
  status: number,
  message?: string,
  t?: Translator['t'],
): string {
  if (status === 401) {
    return t
      ? t('settings.security.pairingSignIn')
      : 'Not signed in. Sign in again before creating a pairing intent.';
  }
  if (status === 409) {
    return t
      ? t('settings.security.pairingPendingError')
      : 'A pairing intent is already pending. Wait for it to expire before creating another.';
  }
  const detail = message?.trim();
  return detail
    ? detail
    : t
      ? t('settings.security.pairingHttpError', { status })
      : `Device pairing request failed (HTTP ${status}).`;
}

/** Stable server code for an API failure, or an empty string for opaque errors. */
export function pairingErrorCodeOf(cause: unknown): string {
  if (!(cause instanceof ApiError)) return '';
  const payloadCode = cause.payload?.code;
  return typeof payloadCode === 'string' ? payloadCode : cause.code ?? '';
}

export function pairingScopeHasEntry(
  scope: readonly PairingScopeEntry[],
  entry: PairingScopeEntry,
): boolean {
  return scope.some((current) => current.type === entry.type && current.id === entry.id);
}

/** Toggle one explicit object without introducing a global/all sentinel. */
export function togglePairingScopeEntry(
  scope: readonly PairingScopeEntry[],
  entry: PairingScopeEntry,
): PairingScopeEntry[] {
  if (pairingScopeHasEntry(scope, entry)) {
    return scope.filter(
      (current) => current.type !== entry.type || current.id !== entry.id,
    );
  }
  return [...scope, entry].sort((left, right) =>
    left.type === right.type
      ? left.id.localeCompare(right.id)
      : left.type.localeCompare(right.type),
  );
}

/** Readable, bounded summary of object IDs; never substitutes "all". */
export function describePairingScope(
  scope: readonly PairingScopeEntry[],
  hosts: readonly Host[],
): string {
  return scope
    .map((entry) => {
      if (entry.type === 'host') {
        const host = hosts.find((candidate) => candidate.id === entry.id);
        return `host:${host?.name ?? entry.id}`;
      }
      return `${entry.type}:${entry.id}`;
    })
    .join(', ');
}

export const DEVICE_PAIRING_NOTE =
  'Pairing metadata is not a login and grants no session, cookie, or Host access.';

/** Compare operator copy ignoring whitespace, case, and trailing punctuation. */
export function normalizePairingText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase().replace(/[\s.;!]+$/, '');
}

/**
 * The server may echo the persistent note as a warning. Keep the note in its
 * fixed location and render only genuinely different warnings below it.
 */
export function dedupePairingWarnings(
  warnings: readonly string[],
  note: string = DEVICE_PAIRING_NOTE,
): string[] {
  const normalizedNote = normalizePairingText(note);
  const hasNote = normalizedNote.length > 0;
  return warnings.filter((warning) => {
    const normalized = normalizePairingText(warning);
    if (normalized === normalizedNote) return false;
    // The server restates the same "not a login" boundary in slightly
    // different words. One operator-facing note is enough.
    if (hasNote && normalized.startsWith("pairing metadata is not a login")) {
      return false;
    }
    return true;
  });
}
