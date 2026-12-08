import type { HostProviderCapability, ProviderId } from './api';

export function quickComposeCanSend(
  provider: ProviderId | undefined,
  descriptor: HostProviderCapability | undefined,
): boolean {
  if (provider !== 'codex' && provider !== 'agy' && provider !== 'claude-code') return false;
  return descriptor?.provider === provider
    && descriptor.capabilities.send === 'supported';
}
