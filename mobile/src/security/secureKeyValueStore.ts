export interface SecureKeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  deleteItem(key: string): Promise<void>;
}

export interface ExpoSecureStoreModule {
  readonly WHEN_UNLOCKED_THIS_DEVICE_ONLY: unknown;
  getItemAsync(key: string, options?: Record<string, unknown>): Promise<string | null>;
  setItemAsync(
    key: string,
    value: string,
    options?: Record<string, unknown>,
  ): Promise<void>;
  deleteItemAsync(key: string, options?: Record<string, unknown>): Promise<void>;
}

function loadExpoSecureStore(): ExpoSecureStoreModule {
  // Lazy loading keeps unit tests in Node independent from the native Expo module.
  const loaded = require('expo-secure-store') as Partial<ExpoSecureStoreModule>;
  if (
    typeof loaded.getItemAsync !== 'function' ||
    typeof loaded.setItemAsync !== 'function' ||
    typeof loaded.deleteItemAsync !== 'function'
  ) {
    throw new Error('expo_secure_store_unavailable');
  }
  return loaded as ExpoSecureStoreModule;
}

/**
 * Persists non-secret connection metadata in the platform keychain/keystore.
 * Callers still receive records in JS; private keys and pairing secrets must
 * never be placed in this store.
 */
export function createExpoSecureKeyValueStore(
  loader: () => ExpoSecureStoreModule = loadExpoSecureStore,
): SecureKeyValueStore {
  let nativeModule: ExpoSecureStoreModule | null = null;
  const module = (): ExpoSecureStoreModule => {
    nativeModule ??= loader();
    return nativeModule;
  };
  const options = (): Record<string, unknown> => ({
    keychainAccessible: module().WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    requireAuthentication: false,
    keychainService: 'sovrel.mobile.connection.v1',
  });

  return {
    async getItem(key) {
      return module().getItemAsync(key, options());
    },
    async setItem(key, value) {
      await module().setItemAsync(key, value, options());
    },
    async deleteItem(key) {
      await module().deleteItemAsync(key, options());
    },
  };
}
