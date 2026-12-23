import * as SecureStore from 'expo-secure-store';
import type { MobilePreferenceStorage } from './types';

export const MOBILE_PREFERENCES_SECURE_KEY = 'sovrel.mobile.preferences.v1';

export function createDevicePreferenceStorage(): MobilePreferenceStorage {
  return {
    read: () => SecureStore.getItemAsync(MOBILE_PREFERENCES_SECURE_KEY),
    write: (serialized) =>
      SecureStore.setItemAsync(MOBILE_PREFERENCES_SECURE_KEY, serialized),
    remove: () => SecureStore.deleteItemAsync(MOBILE_PREFERENCES_SECURE_KEY),
  };
}
