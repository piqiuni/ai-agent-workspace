import {
  ApiError,
  type Host,
  type HostProviderCapability,
  type ProviderId,
  type ProviderProbe,
} from '../lib/api';
import { providerSelectable } from '../lib/providerSelection';
import { isWorkspaceScopeError, localizedWorkspaceError } from '../lib/workspaceVerification';
import { tNow, type Translator } from '../i18n/store';

export function supportsProvider(
  host: Host,
  provider: ProviderId,
  descriptors: HostProviderCapability[],
  claudeResumeMode: 'turn-resume' | 'pty-only',
): boolean {
  return providerSelectable(host, provider, descriptors, claudeResumeMode);
}

export function canStartOnHost(host: Host): boolean {
  return host.status !== 'offline' && host.status !== 'auth-required';
}

export function initialProvider(
  requested: ProviderId,
  hosts: Host[],
  descriptors: HostProviderCapability[],
  claudeResumeMode: 'turn-resume' | 'pty-only',
): ProviderId {
  if (hosts.some((host) => supportsProvider(host, requested, descriptors, claudeResumeMode))) {
    return requested;
  }
  if (hosts.some((host) => supportsProvider(host, 'codex', descriptors, claudeResumeMode))) {
    return 'codex';
  }
  if (hosts.some((host) => supportsProvider(host, 'agy', descriptors, claudeResumeMode))) {
    return 'agy';
  }
  if (hosts.some((host) => supportsProvider(host, 'claude-code', descriptors, claudeResumeMode))) {
    return 'claude-code';
  }
  return 'codex';
}

export function newSessionErrorMessage(cause: unknown, fallback: string): string {
  if (isWorkspaceScopeError(cause)) return localizedWorkspaceError(cause, tNow);
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function providerLabel(provider: ProviderId): string {
  return provider === 'agy' ? 'AGY' : provider === 'claude-code' ? 'Claude Code' : 'Codex';
}

export function hostStartBlock(
  host: Host,
  descriptor: HostProviderCapability | undefined,
  provider: ProviderId,
  t: Translator['t'],
): string | null {
  if (host.status === 'offline' || descriptor?.runtimeStatus === 'offline') {
    return t('dialog.newSession.offline');
  }
  if (host.status === 'auth-required' || descriptor?.runtimeStatus === 'auth-required') {
    return t('dialog.newSession.signInRequired');
  }
  if (descriptor?.availability === 'missing') {
    return t('dialog.newSession.cliMissing', { provider: providerLabel(provider) });
  }
  return null;
}

export function loginStatusLabel(
  status: ProviderProbe['loginStatus'] | undefined,
  t: Translator['t'],
): string {
  if (status === 'authenticated') return t('dialog.newSession.loginSignedIn');
  if (status === 'unauthenticated') return t('dialog.newSession.loginNotSignedIn');
  return t('dialog.newSession.loginUnknown');
}
