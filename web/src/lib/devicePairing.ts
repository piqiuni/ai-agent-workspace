import type { DevicePairingDescriptor } from './api';
import { formatTelemetryExpiry } from './format';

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
): DevicePairingView {
  const pending = descriptor.pending;
  return {
    state: descriptor.state,
    stateLabel:
      descriptor.state === 'pending_confirmation' ? 'Pending confirmation' : 'Blocked',
    rows: [
      {
        label: 'State',
        value: descriptor.state,
        tone: descriptor.state === 'pending_confirmation' ? 'warn' : 'muted',
      },
      {
        label: 'Authorization',
        value:
          descriptor.authorization.status === 'not_granted'
            ? 'not granted; human confirmation required'
            : descriptor.authorization.status,
        tone: 'warn',
      },
      {
        label: 'Session',
        value:
          descriptor.sessionBoundary.createsSession ||
          descriptor.sessionBoundary.modifiesCookie
            ? 'session boundary changed'
            : 'current user required; does not create a session',
        tone:
          descriptor.sessionBoundary.createsSession ||
          descriptor.sessionBoundary.modifiesCookie
            ? 'warn'
            : 'muted',
      },
      {
        label: 'Entrypoint',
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
        }
      : null,
    warnings: descriptor.warnings,
  };
}

export function pairingIntentError(status: number, message?: string): string {
  if (status === 401) {
    return 'Not signed in. Sign in again before creating a pairing intent.';
  }
  if (status === 409) {
    return 'A pairing intent is already pending. Wait for it to expire before creating another.';
  }
  const detail = message?.trim();
  return detail ? detail : `Device pairing request failed (HTTP ${status}).`;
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
