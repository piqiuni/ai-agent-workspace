import type { Host, HostProviderCapability, ProviderId } from '../../lib/api';
import { desktopBridge, type KeyValueStore } from '../../lib/desktop';
import { providerSelectable } from '../../lib/providerSelection';
import { QUICK_WINDOW_PROVIDER_ORDER } from './types';

export const LAST_QUICK_WINDOW_PROVIDER_KEY = 'sovrel.quickWindow.lastProvider.v1';

const VALID_PROVIDERS = new Set<string>(QUICK_WINDOW_PROVIDER_ORDER);

function isProviderId(value: string | null | undefined): value is ProviderId {
  return typeof value === 'string' && VALID_PROVIDERS.has(value);
}

export function readLastUsedQuickWindowProvider(
  storage: KeyValueStore = desktopBridge.storage,
): ProviderId | null {
  try {
    const raw = storage.getItem(LAST_QUICK_WINDOW_PROVIDER_KEY);
    return isProviderId(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function rememberLastUsedQuickWindowProvider(
  provider: ProviderId,
  storage: KeyValueStore = desktopBridge.storage,
): void {
  if (!isProviderId(provider)) return;
  try {
    storage.setItem(LAST_QUICK_WINDOW_PROVIDER_KEY, provider);
  } catch {
    /* ignore storage errors in restricted contexts */
  }
}

export function resolveQuickWindowEffectiveProvider(input: {
  sessionProvider?: ProviderId | null;
  selectedProvider: 'auto' | ProviderId;
  lastUsedProvider: ProviderId | null;
  targetHost: Host | null;
  targetHostId: string;
  capabilities: readonly HostProviderCapability[];
}): ProviderId | undefined {
  if (input.sessionProvider) return input.sessionProvider;
  const { targetHost, targetHostId, selectedProvider, lastUsedProvider, capabilities } = input;
  if (selectedProvider !== 'auto') {
    return providerSelectable(targetHost, selectedProvider, capabilities)
      ? selectedProvider
      : undefined;
  }
  const canSendOnHost = (candidate: ProviderId): boolean => {
    if (!providerSelectable(targetHost, candidate, capabilities)) return false;
    const cap = capabilities.find(
      (item) => item.hostId === targetHostId && item.provider === candidate,
    );
    return cap?.capabilities.send === 'supported';
  };
  if (lastUsedProvider && canSendOnHost(lastUsedProvider)) {
    return lastUsedProvider;
  }
  for (const candidate of QUICK_WINDOW_PROVIDER_ORDER) {
    if (canSendOnHost(candidate)) return candidate;
  }
  return undefined;
}
