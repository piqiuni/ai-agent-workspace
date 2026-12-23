import type { MobilePreferenceStorage } from './types';

export const MOBILE_PREFERENCES_SECURE_KEY = 'sovrel.mobile.preferences.v1';

type SecureStoreModule = typeof import('expo-secure-store');
let secureStoreModule: SecureStoreModule | null = null;

function secureStore(): SecureStoreModule {
  if (!secureStoreModule) {
    secureStoreModule = require('expo-secure-store') as SecureStoreModule;
  }
  return secureStoreModule;
}

export function createDevicePreferenceStorage(): MobilePreferenceStorage {
  return {
    read: () => secureStore().getItemAsync(MOBILE_PREFERENCES_SECURE_KEY),
    write: (serialized) =>
      secureStore().setItemAsync(MOBILE_PREFERENCES_SECURE_KEY, serialized),
    remove: () => secureStore().deleteItemAsync(MOBILE_PREFERENCES_SECURE_KEY),
  };
}
