import type { P2pCapabilityResult } from './types';
import { P2pTransportError } from './errors';

export const SOVREL_P2P_NATIVE_MODULE = 'SovrelP2p' as const;
export const SOVREL_P2P_CONTRACT_VERSION = 1 as const;
export const SOVREL_P2P_RUNTIME_VERSION = 'react-native-webrtc@155.0.2' as const;
export const SOVREL_P2P_NATIVE_DEPENDENCY_VERSIONS = Object.freeze([
  'org.jitsi:webrtc:155.0.1',
  'pod:JitsiWebRTC:155.0.1',
] as const);

export type P2pLocalNetworkPolicy =
  | 'implicit-internet'
  | 'runtime-permission'
  | 'system-prompt-on-use';
export type P2pLocalNetworkPermission =
  | 'not_required'
  | 'not_determined'
  | 'granted'
  | 'denied'
  | 'on_use';
export type P2pNetworkObserverState = 'not_started' | 'ready' | 'failed';

export interface P2pNativeCapabilities {
  readonly contractVersion: 1;
  readonly runtimeVersion: typeof SOVREL_P2P_RUNTIME_VERSION;
  readonly nativeDependencyVersion:
    | (typeof SOVREL_P2P_NATIVE_DEPENDENCY_VERSIONS)[number];
  readonly platform: 'android' | 'ios';
  readonly dataOnly: true;
  readonly mediaPermissions: false;
  readonly bluetoothPermissions: false;
  readonly overlayPermissions: false;
  readonly wakeLockPermissions: false;
  readonly localNetworkPolicy: P2pLocalNetworkPolicy;
  readonly localNetworkPermission: P2pLocalNetworkPermission;
  readonly networkObserver: P2pNetworkObserverState;
  readonly androidTargetSdk?: number | null;
}

export interface P2pNativeNetworkSnapshot {
  readonly online: boolean | null;
  readonly validated: boolean | null;
  readonly vpnActive: boolean | null;
  readonly proxyConfigured: boolean | null;
  readonly source: string;
}

export interface P2pNativeEventListenerHandle {
  remove(): void;
}

export interface P2pNativeModuleBridge {
  readonly contractVersion: 1;
  getCapabilities(): Promise<unknown>;
  getNetworkSnapshot(): Promise<unknown>;
  requestLocalNetworkPermission(): Promise<unknown>;
  addListener(
    eventName: 'onNetworkChanged' | 'onAppBackgrounded',
    listener: (event: unknown) => void,
  ): P2pNativeEventListenerHandle;
}

export type P2pNativeUnavailableReason =
  | 'expo_go'
  | 'native_module_missing'
  | 'native_module_incompatible';

export type P2pNativeBindingResolution =
  | Readonly<{ status: 'available'; bridge: P2pNativeModuleBridge }>
  | Readonly<{ status: 'unavailable'; reason: P2pNativeUnavailableReason }>;

const CAPABILITY_KEYS = new Set([
  'contractVersion',
  'runtimeVersion',
  'nativeDependencyVersion',
  'platform',
  'dataOnly',
  'mediaPermissions',
  'bluetoothPermissions',
  'overlayPermissions',
  'wakeLockPermissions',
  'localNetworkPolicy',
  'localNetworkPermission',
  'networkObserver',
  'androidTargetSdk',
]);
const NETWORK_KEYS = new Set([
  'online',
  'validated',
  'vpnActive',
  'proxyConfigured',
  'source',
]);
const POLICIES = new Set<P2pLocalNetworkPolicy>([
  'implicit-internet',
  'runtime-permission',
  'system-prompt-on-use',
]);
const PERMISSIONS = new Set<P2pLocalNetworkPermission>([
  'not_required',
  'not_determined',
  'granted',
  'denied',
  'on_use',
]);
const NETWORK_OBSERVERS = new Set<P2pNetworkObserverState>([
  'not_started',
  'ready',
  'failed',
]);
const BRIDGE_METHODS = [
  'getCapabilities',
  'getNetworkSnapshot',
  'requestLocalNetworkPermission',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isNativeModuleBridge(value: unknown): value is P2pNativeModuleBridge {
  if (!isRecord(value) || value.contractVersion !== SOVREL_P2P_CONTRACT_VERSION) return false;
  if (!BRIDGE_METHODS.every((method) => typeof value[method] === 'function')) return false;
  return typeof value.addListener === 'function';
}

export function validateNativeCapabilities(input: unknown): P2pNativeCapabilities {
  if (!isRecord(input) || Object.keys(input).some((key) => !CAPABILITY_KEYS.has(key))) {
    throw new Error('native_module_incompatible');
  }
  const platform = input.platform;
  const policy = input.localNetworkPolicy;
  const permission = input.localNetworkPermission;
  const dependency = input.nativeDependencyVersion;
  const targetSdk = input.androidTargetSdk;
  const networkObserver = input.networkObserver;
  if (
    input.contractVersion !== SOVREL_P2P_CONTRACT_VERSION ||
    input.runtimeVersion !== SOVREL_P2P_RUNTIME_VERSION ||
    typeof dependency !== 'string' ||
    !(SOVREL_P2P_NATIVE_DEPENDENCY_VERSIONS as readonly string[]).includes(dependency) ||
    (platform !== 'android' && platform !== 'ios') ||
    (platform === 'android' && dependency !== 'org.jitsi:webrtc:155.0.1') ||
    (platform === 'ios' && dependency !== 'pod:JitsiWebRTC:155.0.1') ||
    input.dataOnly !== true ||
    input.mediaPermissions !== false ||
    input.bluetoothPermissions !== false ||
    input.overlayPermissions !== false ||
    input.wakeLockPermissions !== false ||
    typeof policy !== 'string' ||
    !POLICIES.has(policy as P2pLocalNetworkPolicy) ||
    typeof permission !== 'string' ||
    !PERMISSIONS.has(permission as P2pLocalNetworkPermission) ||
    typeof networkObserver !== 'string' ||
    !NETWORK_OBSERVERS.has(networkObserver as P2pNetworkObserverState) ||
    (policy === 'implicit-internet' && permission !== 'not_required') ||
    (policy === 'system-prompt-on-use' && permission !== 'on_use') ||
    (policy === 'runtime-permission' &&
      permission !== 'not_determined' &&
      permission !== 'granted' &&
      permission !== 'denied') ||
    (targetSdk !== undefined &&
      targetSdk !== null &&
      (typeof targetSdk !== 'number' ||
        !Number.isSafeInteger(targetSdk) ||
        targetSdk < 24 ||
        targetSdk > 99)) ||
    (platform === 'ios' && targetSdk !== undefined && targetSdk !== null) ||
    (policy === 'runtime-permission' &&
      (typeof targetSdk !== 'number' || targetSdk < 37))
  ) {
    throw new Error('native_module_incompatible');
  }
  return Object.freeze({
    contractVersion: 1,
    runtimeVersion: SOVREL_P2P_RUNTIME_VERSION,
    nativeDependencyVersion: dependency as P2pNativeCapabilities['nativeDependencyVersion'],
    platform,
    dataOnly: true,
    mediaPermissions: false,
    bluetoothPermissions: false,
    overlayPermissions: false,
    wakeLockPermissions: false,
    localNetworkPolicy: policy as P2pLocalNetworkPolicy,
    localNetworkPermission: permission as P2pLocalNetworkPermission,
    networkObserver: networkObserver as P2pNetworkObserverState,
    ...(targetSdk === undefined || targetSdk === null ? {} : { androidTargetSdk: targetSdk }),
  });
}

export function validateNetworkSnapshot(input: unknown): P2pNativeNetworkSnapshot {
  if (!isRecord(input) || Object.keys(input).some((key) => !NETWORK_KEYS.has(key))) {
    throw new Error('native_module_incompatible');
  }
  const field = (key: string): boolean | null => {
    const value = input[key];
    if (value === null || value === undefined) return null;
    if (typeof value !== 'boolean') throw new Error('native_module_incompatible');
    return value;
  };
  const source = input.source;
  if (
    typeof source !== 'string' ||
    source.length < 1 ||
    source.length > 64 ||
    !/^[a-z0-9-]+$/u.test(source)
  ) {
    throw new Error('native_module_incompatible');
  }
  return Object.freeze({
    online: field('online'),
    validated: field('validated'),
    vpnActive: field('vpnActive'),
    proxyConfigured: field('proxyConfigured'),
    source,
  });
}

export function detectExpoGoRuntime(): boolean {
  try {
    const constants = require('expo-constants') as {
      readonly default?: {
        readonly appOwnership?: string | null;
        readonly expoGoConfig?: unknown;
        readonly expoVersion?: string | null;
      };
      readonly appOwnership?: string | null;
      readonly expoGoConfig?: unknown;
      readonly expoVersion?: string | null;
    };
    const value = constants.default ?? constants;
    return (
      value.appOwnership === 'expo' ||
      (value.expoGoConfig !== undefined && value.expoGoConfig !== null) ||
      (typeof value.expoVersion === 'string' && value.expoVersion.length > 0)
    );
  } catch {
    return false;
  }
}

export function unavailableResolution(
  reason: P2pNativeUnavailableReason,
): P2pNativeBindingResolution {
  return Object.freeze({ status: 'unavailable', reason });
}

export function resolveP2pNativeBinding(
  options: Readonly<{
    detectExpoGo?: () => boolean;
    loadOptionalModule?: (name: string) => unknown;
  }> = {},
): P2pNativeBindingResolution {
  const detectExpoGo = options.detectExpoGo ?? detectExpoGoRuntime;
  let expoGo = false;
  try {
    expoGo = detectExpoGo();
  } catch {
    expoGo = false;
  }
  if (expoGo) return unavailableResolution('expo_go');
  let nativeModule: unknown = null;
  try {
    if (options.loadOptionalModule) {
      nativeModule = options.loadOptionalModule(SOVREL_P2P_NATIVE_MODULE);
    } else {
      const modules = require('expo-modules-core') as {
        readonly requireOptionalNativeModule?: (name: string) => unknown;
      };
      if (typeof modules.requireOptionalNativeModule !== 'function') {
        return unavailableResolution('native_module_missing');
      }
      nativeModule = modules.requireOptionalNativeModule(SOVREL_P2P_NATIVE_MODULE);
    }
  } catch {
    return unavailableResolution('native_module_missing');
  }
  if (nativeModule === null || nativeModule === undefined) {
    return unavailableResolution('native_module_missing');
  }
  if (!isNativeModuleBridge(nativeModule)) {
    return unavailableResolution('native_module_incompatible');
  }
  return Object.freeze({ status: 'available', bridge: nativeModule });
}

export function normalizeNativeOption(
  value: P2pNativeBindingResolution | P2pNativeModuleBridge | undefined,
): P2pNativeBindingResolution {
  if (value === undefined) return resolveP2pNativeBinding();
  if (
    typeof value === 'object' &&
    value !== null &&
    'status' in value &&
    (value.status === 'available' || value.status === 'unavailable')
  ) {
    if (value.status === 'unavailable') return value;
    return isNativeModuleBridge(value.bridge)
      ? Object.freeze({ status: 'available', bridge: value.bridge })
      : unavailableResolution('native_module_incompatible');
  }
  return isNativeModuleBridge(value)
    ? Object.freeze({ status: 'available', bridge: value })
    : unavailableResolution('native_module_incompatible');
}

export function capabilityFailureForNative(
  resolution: P2pNativeBindingResolution,
): P2pCapabilityResult | null {
  if (resolution.status === 'available') return null;
  if (resolution.reason === 'expo_go') {
    return Object.freeze({ available: false, reason: 'expo_go' });
  }
  return Object.freeze({ available: false, reason: resolution.reason });
}

export function subscribeNativeEvents(
  bridge: P2pNativeModuleBridge,
  onNetworkChanged: () => void,
  onAppBackgrounded: () => void,
): () => void {
  if (typeof bridge.addListener !== 'function') {
    throw new P2pTransportError('native_module_incompatible');
  }
  const listeners: P2pNativeEventListenerHandle[] = [];
  try {
    const networkListener = bridge.addListener('onNetworkChanged', () => onNetworkChanged());
    if (typeof networkListener?.remove !== 'function') {
      throw new P2pTransportError('native_module_incompatible');
    }
    listeners.push(networkListener);
    const backgroundListener = bridge.addListener('onAppBackgrounded', () => onAppBackgrounded());
    if (typeof backgroundListener?.remove !== 'function') {
      throw new P2pTransportError('native_module_incompatible');
    }
    listeners.push(backgroundListener);
  } catch {
    for (const listener of listeners) {
      try {
        listener.remove();
      } catch {
        // Cleanup remains best-effort at the JS event boundary.
      }
    }
    throw new P2pTransportError('native_module_incompatible');
  }
  return () => {
    for (const listener of listeners) {
      try {
        listener.remove();
      } catch {
        // Cleanup remains best-effort at the JS event boundary.
      }
    }
    listeners.length = 0;
  };
}
