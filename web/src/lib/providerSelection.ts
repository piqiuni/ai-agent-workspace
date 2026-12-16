import type {
  ClaudeResumeMode,
  Host,
  HostProviderCapability,
  ProviderId,
} from './api';
import { hostProviderEnabled, providersSupportedByHostKind } from './hostProviders';

export type ProviderSelectionReason =
  | 'host-disabled'
  | 'disabled-on-host'
  | 'unsupported-host'
  | 'claude-pty-only'
  | 'missing-cli'
  | 'send-unsupported'
  | 'unknown';

export interface ProviderSelection {
  selectable: boolean;
  enabled: boolean;
  reason: ProviderSelectionReason | null;
}

export function providerSelection(
  host: Host | null,
  provider: ProviderId,
  capabilities: readonly HostProviderCapability[],
  claudeResumeMode: ClaudeResumeMode = 'turn-resume',
): ProviderSelection {
  if (!host || host.enabled === false) {
    return { selectable: false, enabled: false, reason: 'host-disabled' };
  }
  const enabled = hostProviderEnabled(host, provider);
  if (!enabled) {
    return { selectable: false, enabled: false, reason: 'disabled-on-host' };
  }
  if (!providersSupportedByHostKind(host.kind).includes(provider)) {
    return { selectable: false, enabled, reason: 'unsupported-host' };
  }
  if (provider === 'claude-code') {
    if (claudeResumeMode === 'pty-only') {
      return { selectable: false, enabled, reason: 'claude-pty-only' };
    }
    if (host.kind !== 'local') {
      return { selectable: false, enabled, reason: 'unsupported-host' };
    }
  }

  const descriptor = capabilities.find(
    (entry) => entry.hostId === host.id && entry.provider === provider,
  );
  if (!descriptor) {
    if (provider === 'agy') {
      return {
        selectable: enabled && (host.kind === 'agent' || host.kind === 'local' || host.kind === 'ssh'),
        enabled,
        reason: null,
      };
    }
    return { selectable: enabled, enabled, reason: null };
  }
  if (
    descriptor.probe?.availability === 'missing' ||
    descriptor.availability === 'missing'
  ) {
    return { selectable: false, enabled, reason: 'missing-cli' };
  }
  if (descriptor.availability === 'unsupported') {
    return { selectable: false, enabled, reason: 'unsupported-host' };
  }
  if (descriptor.availability === 'unknown') {
    return { selectable: false, enabled, reason: 'unknown' };
  }
  if (descriptor.capabilities.send !== 'supported') {
    return { selectable: false, enabled, reason: 'send-unsupported' };
  }
  return { selectable: true, enabled, reason: null };
}

export function providerSelectable(
  host: Host | null,
  provider: ProviderId,
  capabilities: readonly HostProviderCapability[],
  claudeResumeMode: ClaudeResumeMode = 'turn-resume',
): boolean {
  return providerSelection(host, provider, capabilities, claudeResumeMode).selectable;
}
