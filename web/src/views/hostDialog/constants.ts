import {
  ApiError,
  type HostConfigFieldClass,
  type HostConfigInventoryProviderProbe,
  type HostConfigPathReference,
  type HostKind,
  type HostTelemetry,
  type ProbeResult,
  type ProviderProbeErrorKind,
  type SshConfigSkipped,
} from '../../lib/api';
import type { MessageKey } from '../../i18n/types';

export const KINDS: { kind: HostKind; title: MessageKey; hint: MessageKey }[] = [
  { kind: 'local', title: 'dialog.host.local', hint: 'dialog.host.localHint' },
  { kind: 'ssh', title: 'dialog.host.ssh', hint: 'dialog.host.sshHint' },
  { kind: 'ws', title: 'dialog.host.ws', hint: 'dialog.host.wsHint' },
];

export const TELEMETRY_LABELS: Record<HostTelemetry['status'], MessageKey> = {
  fresh: 'dialog.host.telemetryFresh',
  stale: 'dialog.host.telemetryStale',
  offline: 'dialog.host.telemetryOffline',
  unsupported: 'dialog.host.telemetryUnsupported',
  error: 'dialog.host.telemetryError',
};

export const PROBE_KIND_LABELS: Record<NonNullable<ProbeResult['kind']>, MessageKey> = {
  disabled: 'dialog.host.probeKindDisabled',
  'auth-required': 'dialog.host.probeKindLoginRequired',
  'host-key': 'dialog.host.probeKindHostKey',
  unreachable: 'dialog.host.probeKindUnreachable',
  timeout: 'dialog.host.probeKindTimeout',
  'cli-missing': 'dialog.host.probeKindCliMissing',
  'protocol-error': 'dialog.host.probeKindProtocolError',
  internal: 'dialog.host.probeKindInternal',
};

export const PROVIDER_PROBE_KIND_LABELS: Record<ProviderProbeErrorKind, MessageKey> = {
  'cli-missing': 'dialog.host.probeKindCliMissing',
  'cli-not-executable': 'dialog.host.probeKindCliNotExecutable',
  'not-configured': 'dialog.host.probeKindNotConfigured',
  'unsupported-host': 'dialog.host.probeKindUnsupportedHost',
  timeout: 'dialog.host.probeKindTimeout',
  transport: 'dialog.host.probeKindTransport',
  unreachable: 'dialog.host.probeKindUnreachable',
  'auth-required': 'dialog.host.probeKindLoginRequired',
  'host-key': 'dialog.host.probeKindHostKey',
  internal: 'dialog.host.probeKindInternal',
  failed: 'dialog.host.probeKindFailed',
};

export const PROVIDER_PROBE_DETAILS: Record<ProviderProbeErrorKind, MessageKey> = {
  'cli-missing': 'dialog.host.providerProbeDetailCliMissing',
  'cli-not-executable': 'dialog.host.providerProbeDetailCliNotExecutable',
  'not-configured': 'dialog.host.providerProbeDetailNotConfigured',
  'unsupported-host': 'dialog.host.providerProbeDetailUnsupportedHost',
  timeout: 'dialog.host.providerProbeDetailTimeout',
  transport: 'dialog.host.providerProbeDetailTransport',
  unreachable: 'dialog.host.providerProbeDetailUnreachable',
  'auth-required': 'dialog.host.providerProbeDetailAuthRequired',
  'host-key': 'dialog.host.providerProbeDetailHostKey',
  internal: 'dialog.host.providerProbeDetailInternal',
  failed: 'dialog.host.providerProbeDetailFailed',
};

export const INVENTORY_GROUPS: { class: HostConfigFieldClass; label: MessageKey }[] = [
  { class: 'syncable', label: 'dialog.host.syncable' },
  { class: 'reference', label: 'dialog.host.references' },
  { class: 'local-only', label: 'dialog.host.localOnly' },
  { class: 'authorization', label: 'dialog.host.authorization' },
];

export const PATH_STATE_LABELS: Record<HostConfigPathReference['state'], MessageKey> = {
  unset: 'dialog.host.pathStateUnset',
  not_checked: 'dialog.host.pathStateNotChecked',
  resolves: 'dialog.host.pathStateResolves',
  missing: 'dialog.host.pathStateMissing',
  unsupported: 'dialog.host.pathStateUnsupported',
  disabled: 'dialog.host.pathStateDisabled',
  timeout: 'dialog.host.pathStateTimeout',
  error: 'dialog.host.pathStateError',
  invalid: 'dialog.host.pathStateInvalid',
};

export const AVAILABILITY_LABELS: Record<
  NonNullable<HostConfigInventoryProviderProbe['availability']>,
  MessageKey
> = {
  available: 'dialog.host.availabilityAvailable',
  missing: 'dialog.host.availabilityMissing',
  unsupported: 'dialog.host.availabilityUnsupported',
  unknown: 'dialog.host.availabilityUnknown',
};

export function shouldApplyTelemetryResponse(
  requestId: number,
  currentRequestId: number,
): boolean {
  return requestId === currentRequestId;
}

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024 ** 2) return `${Math.round(value / 1024)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(1)} GB`;
}

export function sshSkipLabel(skip: SshConfigSkipped): MessageKey {
  if (skip.reason === 'wildcard') return 'dialog.host.skippedWildcard';
  if (skip.reason === 'duplicate') return 'dialog.host.skippedDuplicate';
  return 'dialog.host.skippedInvalid';
}

export function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
