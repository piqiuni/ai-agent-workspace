import { requireOptionalNativeModule } from 'expo-modules-core';

export const SOVREL_P2P_MODULE_NAME = 'SovrelP2p' as const;
export const SOVREL_P2P_CONTRACT_VERSION = 1 as const;

export interface SovrelP2pEventListener {
  remove(): void;
}

export interface SovrelP2pNativeModule {
  readonly contractVersion: 1;
  getCapabilities(): Promise<Record<string, unknown>>;
  getNetworkSnapshot(): Promise<Record<string, unknown>>;
  requestLocalNetworkPermission(): Promise<string>;
  addListener(
    eventName: 'onNetworkChanged' | 'onAppBackgrounded',
    listener: (event: Record<string, unknown>) => void,
  ): SovrelP2pEventListener;
}

/**
 * Optional lookup is safe in Expo Go, where this custom module is absent.
 * Callers receive null and report the capability unavailable without crashing.
 */
export function getOptionalSovrelP2pModule(): SovrelP2pNativeModule | null {
  try {
    return (
      requireOptionalNativeModule<SovrelP2pNativeModule>(SOVREL_P2P_MODULE_NAME) ?? null
    );
  } catch {
    return null;
  }
}
