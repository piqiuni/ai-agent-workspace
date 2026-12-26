import {
  ApiError,
  type DeviceAuditEntry,
  type DeviceGrant,
  type DevicePairingDescriptor,
  type DevicePairingRequest,
  type Host,
  type PairingScopeEntry,
} from './api';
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
        value:
          descriptor.state === 'pending_confirmation'
            ? t ? t('settings.security.pairingPending') : 'Pending confirmation'
            : descriptor.state === 'blocked'
              ? t ? t('settings.security.pairingBlocked') : 'Blocked'
              : descriptor.state,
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
            : t ? t('settings.security.entrypointNone') : 'none',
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

export function isExplicitPairingScopeEntry(entry: PairingScopeEntry): boolean {
  return ['profile', 'provider', 'host'].includes(entry.type) &&
    typeof entry.id === 'string' && entry.id.trim().length > 0;
}

/** Keep only concrete, supported object grants; never synthesize a wildcard. */
export function normalizePairingScope(scope: readonly PairingScopeEntry[] | null | undefined): PairingScopeEntry[] {
  const seen = new Set<string>();
  const normalized: PairingScopeEntry[] = [];
  for (const entry of scope ?? []) {
    if (!isExplicitPairingScopeEntry(entry)) continue;
    const key = `${entry.type}:${entry.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({ type: entry.type, id: entry.id });
  }
  return normalized.sort((left, right) => left.type === right.type
    ? left.id.localeCompare(right.id) : left.type.localeCompare(right.type));
}

export function isPairingScopeSubset(candidate: readonly PairingScopeEntry[], requested: readonly PairingScopeEntry[]): boolean {
  return normalizePairingScope(candidate).every((entry) => pairingScopeHasEntry(requested, entry));
}

/** Toggle one explicit object without introducing a global/all sentinel. */
export function togglePairingScopeEntry(
  scope: readonly PairingScopeEntry[],
  entry: PairingScopeEntry,
): PairingScopeEntry[] {
  if (pairingScopeHasEntry(scope, entry)) {
    return normalizePairingScope(scope.filter((current) =>
      current.type !== entry.type || current.id !== entry.id));
  }
  return normalizePairingScope([...scope, entry]);
}

/** Owner selection cannot add anything outside the device's requested scope. */
export function togglePairingApprovalScope(
  requested: readonly PairingScopeEntry[],
  selected: readonly PairingScopeEntry[],
  entry: PairingScopeEntry,
): PairingScopeEntry[] {
  if (!isExplicitPairingScopeEntry(entry) || !pairingScopeHasEntry(requested, entry)) {
    return normalizePairingScope(selected);
  }
  return normalizePairingScope(togglePairingScopeEntry(selected, entry));
}

export function grantScopeEntry(grant: DeviceGrant): PairingScopeEntry | null {
  if (grant.scope && isExplicitPairingScopeEntry(grant.scope)) return grant.scope;
  if (grant.scopeType && grant.scopeId) return { type: grant.scopeType, id: grant.scopeId };
  return null;
}

export function deviceGrants(grants: readonly DeviceGrant[] | undefined): DeviceGrant[] {
  return [...(grants ?? [])];
}

export function boundedDeviceAudit(audit: readonly DeviceAuditEntry[] | undefined, limit = 12): DeviceAuditEntry[] {
  return [...(audit ?? [])]
    .filter((entry) => Number.isFinite(entry.at) && entry.at > 0)
    .sort((left, right) => right.at - left.at)
    .slice(0, Math.max(0, limit));
}

export function auditScopeLabel(entry: DeviceAuditEntry, hosts: readonly Host[]): string {
  return describePairingScope(normalizePairingScope(entry.scope), hosts);
}

export function requestScopeLabel(request: DevicePairingRequest, hosts: readonly Host[]): string {
  return describePairingScope(normalizePairingScope(request.requestedScope), hosts);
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

const STATIC_PAIRING_WARNING_PREFIXES = [
  'pairing metadata is not a login',
  'a pending code is short-lived and single-use',
  'no public entrypoint or relay is created',
  'csrf, csp, and the existing session cookie are unchanged',
] as const;

const INTERNAL_PAIRING_DETAIL_PATTERN =
  /\/api\/auth\/remote-entry|\bcsrf\b|\bcsp\b|\bch_session\b/i;

/** Compare operator copy ignoring whitespace, case, and trailing punctuation. */
export function normalizePairingText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase().replace(/[\s.;!]+$/, '');
}

/**
 * Strip static backend architecture notes and internal implementation details
 * so the UI never presents English internal posture prose as a warning.
 */
export function dedupePairingWarnings(
  warnings: readonly string[],
  note: string = DEVICE_PAIRING_NOTE,
): string[] {
  const normalizedNote = normalizePairingText(note);
  return warnings.filter((warning) => {
    const normalized = normalizePairingText(warning);
    if (!normalized) return false;
    if (normalizedNote && normalized === normalizedNote) return false;
    if (STATIC_PAIRING_WARNING_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
      return false;
    }
    if (INTERNAL_PAIRING_DETAIL_PATTERN.test(warning)) {
      return false;
    }
    return true;
  });
}
