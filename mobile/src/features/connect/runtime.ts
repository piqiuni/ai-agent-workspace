import type { NativeSecurityAdapter } from '../../security/contracts';
import { createNativeSecurityAdapter } from '../../security/nativeSecurityAdapter';
import {
  isSshRuntimeNativeBridge,
  resolveNativeRuntimeBridge,
  type NativeBridgeResolution,
} from '../../security/nativeRuntimeBridge';
import {
  createExpoSecureKeyValueStore,
  type SecureKeyValueStore,
} from '../../security/secureKeyValueStore';
import { createUnavailableNativeSecurityAdapter } from '../../security/unavailableNativeSecurity';
import {
  createUnavailableE2eeFactory,
  type MobileE2eeFactory,
  type MobileProtocolClientFactory,
} from '../../transport/e2eeContracts';
import { createNativeE2eeFactory } from '../../transport/nativeE2eeFactory';
import { createMobileProtocolClientFactory } from '../../transport/mobileProtocolClient';
import {
  type RelayDialer,
} from '../../transport/relay/relayTransport';
import {
  createNativeRelayDialer,
  createUnavailableRelayDialer,
} from '../../transport/relay/nativeRelayDialer';
import {
  SSH_DIRECT_HOST_KEY_ALGORITHMS,
  type SshDirectDialer,
  type SshDirectHostKeyAlgorithm,
} from '../../transport/ssh/contracts';
import { createNativeSshDirectDialer } from '../../transport/ssh/nativeSshDialer';
import {
  createNativeSshCredentialManager,
  type SshRouteCredentialManager,
} from '../../transport/ssh/routeCredentials';
import { createSshRouteDialerFromDialer } from '../../transport/ssh/routeDialer';
import {
  type ConnectionMetadataStore,
  SecureConnectionMetadataStore,
} from './connectionStore';
import type { SshRouteDialer } from './routeDialer';

export type MobileNativeRuntimeState =
  | 'native_bridge_available'
  | 'native_module_missing'
  | 'native_module_incompatible';

export interface MobileConnectionRuntime {
  readonly security: NativeSecurityAdapter;
  readonly relay: RelayDialer;
  readonly e2ee: MobileE2eeFactory;
  readonly protocol: MobileProtocolClientFactory;
  readonly store: ConnectionMetadataStore;
  readonly recoveryStorage?: SecureKeyValueStore;
  readonly ssh?: SshDirectDialer;
  readonly sshCredentials?: SshRouteCredentialManager;
  readonly sshRoute?: SshRouteDialer;
  readonly nativeState: MobileNativeRuntimeState;
  readonly metadataPersistence: 'expo-secure-store';
}

export interface MobileConnectionRuntimeOptions {
  readonly nativeBridge?: NativeBridgeResolution;
  readonly secureStorage?: SecureKeyValueStore;
  readonly relay?: RelayDialer;
  readonly protocol?: MobileProtocolClientFactory;
  readonly ssh?: SshRouteDialer;
  readonly sshDirect?: SshDirectDialer;
  readonly sshCredentials?: SshRouteCredentialManager;
  readonly sshHostKeyAlgorithm?: SshDirectHostKeyAlgorithm;
}

function resolveMobileAppVersion(): string {
  try {
    const constants = require('expo-constants') as {
      default?: { expoConfig?: { version?: unknown } };
      expoConfig?: { version?: unknown };
    };
    const version = constants.default?.expoConfig?.version ?? constants.expoConfig?.version;
    return typeof version === 'string' && /^[0-9A-Za-z.+-]{1,64}$/.test(version)
      ? version
      : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function resolveConfiguredSshHostKeyAlgorithm(): SshDirectHostKeyAlgorithm | undefined {
  try {
    const constants = require('expo-constants') as {
      default?: { expoConfig?: { extra?: { sshHostKeyAlgorithm?: unknown } } };
      expoConfig?: { extra?: { sshHostKeyAlgorithm?: unknown } };
    };
    const candidate =
      constants.default?.expoConfig?.extra?.sshHostKeyAlgorithm ??
      constants.expoConfig?.extra?.sshHostKeyAlgorithm;
    return typeof candidate === 'string' &&
      (SSH_DIRECT_HOST_KEY_ALGORITHMS as readonly string[]).includes(candidate)
      ? (candidate as SshDirectHostKeyAlgorithm)
      : undefined;
  } catch {
    return undefined;
  }
}

export function createMobileConnectionRuntime(
  options: MobileConnectionRuntimeOptions = {},
): MobileConnectionRuntime {
  const nativeBridge = options.nativeBridge ?? resolveNativeRuntimeBridge();
  const nativeSecurity =
    nativeBridge.status === 'available'
      ? createNativeSecurityAdapter(nativeBridge.bridge)
      : null;
  const e2ee =
    nativeBridge.status === 'available'
      ? createNativeE2eeFactory(nativeBridge.bridge)
      : createUnavailableE2eeFactory();
  const relay =
    nativeBridge.status === 'available'
      ? createNativeRelayDialer(nativeBridge.bridge)
      : createUnavailableRelayDialer();
  let sshDirect: SshDirectDialer | undefined = options.sshDirect;
  let sshCredentials: SshRouteCredentialManager | undefined = options.sshCredentials;
  let sshRoute = options.ssh ?? resolveDefaultSshRouteDialer();
  const secureStorage = options.secureStorage ?? createExpoSecureKeyValueStore();
  const sshHostKeyAlgorithm =
    options.sshHostKeyAlgorithm ?? resolveConfiguredSshHostKeyAlgorithm();
  if (sshDirect !== undefined && sshRoute === undefined) {
    sshRoute = createSshRouteDialerFromDialer(sshDirect);
  } else if (
    sshDirect === undefined &&
    sshRoute === undefined &&
    nativeBridge.status === 'available' &&
    isSshRuntimeNativeBridge(nativeBridge.bridge) &&
    sshHostKeyAlgorithm !== undefined
  ) {
    sshDirect = createNativeSshDirectDialer(nativeBridge.bridge, {
      hostKeyAlgorithm: sshHostKeyAlgorithm,
    });
    sshCredentials = createNativeSshCredentialManager(nativeBridge.bridge, {
      hostKeyAlgorithm: sshHostKeyAlgorithm,
    });
    sshRoute = createSshRouteDialerFromDialer(sshDirect);
  }
  return {
    security: nativeSecurity ?? createUnavailableNativeSecurityAdapter(),
    relay: options.relay ?? relay,
    e2ee,
    protocol:
      options.protocol ?? createMobileProtocolClientFactory({ appVersion: resolveMobileAppVersion() }),
    store: new SecureConnectionMetadataStore(
      secureStorage,
    ),
    recoveryStorage: secureStorage,
    ...(sshDirect !== undefined ? { ssh: sshDirect } : {}),
    ...(sshCredentials !== undefined ? { sshCredentials } : {}),
    ...(sshRoute !== undefined ? { sshRoute } : {}),
    nativeState:
      nativeBridge.status === 'available'
        ? 'native_bridge_available'
        : nativeBridge.reason,
    metadataPersistence: 'expo-secure-store',
  };
}

function resolveDefaultSshRouteDialer(): SshRouteDialer | undefined {
  try {
    const module = require('../../transport/ssh') as Record<string, unknown>;
    const factory =
      module.createDefaultSshRouteDialer ?? module.createSshRouteDialer;
    if (typeof factory !== 'function') return undefined;
    const candidate = (factory as () => SshRouteDialer | undefined)();
    return candidate && typeof candidate.dial === 'function'
      ? candidate
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Production entrypoint. In a native Development Build it binds the opaque
 * SovrelMobileSecurity module; Expo Go receives an explicit missing-module
 * state and connection actions fail closed. Metadata is always persistent and
 * the protocol-v1 client is always the concrete implementation.
 */
export function createDefaultMobileConnectionRuntime(): MobileConnectionRuntime {
  return createMobileConnectionRuntime();
}
