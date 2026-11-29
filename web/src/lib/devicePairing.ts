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
