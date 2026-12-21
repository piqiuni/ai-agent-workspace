import { setMobileOperationUuidSource } from './mobileOperationIds';

export type ExpoCryptoRandomModule = {
  readonly randomUUID?: () => string;
};

function loadExpoCrypto(): ExpoCryptoRandomModule {
  return require('expo-crypto') as ExpoCryptoRandomModule;
}

export function installExpoCryptoRuntime(
  loader: () => ExpoCryptoRandomModule = loadExpoCrypto,
): void {
  let expoCrypto: ExpoCryptoRandomModule | null = null;
  try {
    expoCrypto = loader();
  } catch {
    expoCrypto = null;
  }

  const randomUUID = expoCrypto?.randomUUID;
  if (typeof randomUUID !== 'function') {
    setMobileOperationUuidSource(null);
    return;
  }

  setMobileOperationUuidSource(() => randomUUID.call(expoCrypto));
}
