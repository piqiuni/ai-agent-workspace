import { MAX_NOISE_OUTER_FRAME_BYTES } from '@sovrel/p2p-transport';
import {
  SshDirectNativeError,
  type SshDirectNativeAdapter,
  type SshDirectNativeByteStream,
  type SshDirectNativeFailureCode,
  type SshDirectNativeRequest,
  type SshDirectNativeTunnel,
} from './contracts';
import {
  assertSshDirectNativeRequest,
  isOpaqueSshCredentialHandle,
} from './nativeAdapter';
import type {
  NativeSshBytePayload,
  NativeSshOpenResult,
  NativeSshPollResult,
  SshCredentialPublicView,
  SshDirectNativeBridge,
} from './nativeContracts';

export type {
  NativeSshBytePayload,
  NativeSshOpenResult,
  NativeSshPollResult,
  SshCredentialPublicView,
  SshDirectNativeBridge,
} from './nativeContracts';

const HANDLE_PATTERN = /^sshfwd:v1:[A-Za-z0-9_-]{8,96}$/;
const MAX_POLL_BYTES = MAX_NOISE_OUTER_FRAME_BYTES;
const DEVICE_ID_PATTERN =
  /^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const GATEWAY_ID_PATTERN =
  /^gw:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROUTE_HANDLE_PATTERN =
  /^sshroute:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PUBLIC_KEY_PATTERN = /^ssh-ed25519 [A-Za-z0-9+/]{68}$/;
const FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;
const HOST_KEY_FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
const HOST_KEY_ALGORITHMS = new Set([
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'rsa-sha2-512',
  'rsa-sha2-256',
]);
const NATIVE_ERROR_CODES = new Set<SshDirectNativeFailureCode>([
  'ssh_host_key_mismatch',
  'ssh_credential_rejected',
  'ssh_credential_unavailable',
  'ssh_forward_rejected',
  'ssh_transport_unavailable',
  'ssh_native_connect_failed',
]);

export function isSshDirectNativeBridge(value: unknown): value is SshDirectNativeBridge {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.contractVersion === 1 &&
    typeof candidate.sshOpenFixedForward === 'function' &&
    typeof candidate.sshPoll === 'function' &&
    typeof candidate.sshSend === 'function' &&
    typeof candidate.sshClose === 'function'
  );
}

export function validateSshCredentialPublicView(
  value: unknown,
  expectedDeviceId: string,
): SshCredentialPublicView {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SshDirectNativeError('ssh_credential_unavailable');
  }
  const candidate = value as Record<string, unknown>;
  const route = candidate.route;
  const routeKeys =
    typeof route === 'object' && route !== null && !Array.isArray(route)
      ? Object.keys(route as Record<string, unknown>).sort().join(',')
      : '';
  const keys = Object.keys(candidate).sort().join(',');
  if (
    (keys !== 'algorithm,approvalRevision,createdAt,deviceId,fingerprint,gatewayId,hostKeyAlgorithm,keyHandle,publicKey,revision,route,routeDigest,routeHandle,routeId' &&
      keys !== 'algorithm,approvalRevision,createdAt,deviceId,fingerprint,gatewayId,hostKeyAlgorithm,keyHandle,publicKey,revision,rotatedAt,route,routeDigest,routeHandle,routeId') ||
    !isOpaqueSshCredentialHandle(candidate.keyHandle) ||
    typeof candidate.routeHandle !== 'string' ||
    !ROUTE_HANDLE_PATTERN.test(candidate.routeHandle) ||
    typeof candidate.routeId !== 'string' ||
    !DIGEST_PATTERN.test(candidate.routeId) ||
    typeof candidate.routeDigest !== 'string' ||
    !DIGEST_PATTERN.test(candidate.routeDigest) ||
    candidate.deviceId !== expectedDeviceId ||
    !DEVICE_ID_PATTERN.test(expectedDeviceId) ||
    typeof candidate.gatewayId !== 'string' ||
    !GATEWAY_ID_PATTERN.test(candidate.gatewayId) ||
    typeof candidate.hostKeyAlgorithm !== 'string' ||
    !HOST_KEY_ALGORITHMS.has(candidate.hostKeyAlgorithm) ||
    routeKeys !== 'host,hostKeyFingerprint,kind,mobileProtocolPort,port,username' ||
    typeof route !== 'object' ||
    route === null ||
    Array.isArray(route) ||
    (route as Record<string, unknown>).kind !== 'ssh' ||
    typeof (route as Record<string, unknown>).host !== 'string' ||
    !HOST_PATTERN.test((route as Record<string, unknown>).host as string) ||
    typeof (route as Record<string, unknown>).port !== 'number' ||
    !Number.isSafeInteger((route as Record<string, unknown>).port) ||
    ((route as Record<string, unknown>).port as number) < 1 ||
    ((route as Record<string, unknown>).port as number) > 65_535 ||
    ((route as Record<string, unknown>).port as number) === 8_060 ||
    typeof (route as Record<string, unknown>).username !== 'string' ||
    !((route as Record<string, unknown>).username as string)
      .toLowerCase()
      .startsWith('sovrel-mobile-') ||
    typeof (route as Record<string, unknown>).hostKeyFingerprint !== 'string' ||
    !HOST_KEY_FINGERPRINT_PATTERN.test(
      (route as Record<string, unknown>).hostKeyFingerprint as string,
    ) ||
    typeof (route as Record<string, unknown>).mobileProtocolPort !== 'number' ||
    !Number.isSafeInteger((route as Record<string, unknown>).mobileProtocolPort) ||
    ((route as Record<string, unknown>).mobileProtocolPort as number) < 1_024 ||
    ((route as Record<string, unknown>).mobileProtocolPort as number) > 65_535 ||
    ((route as Record<string, unknown>).mobileProtocolPort as number) === 8_060 ||
    ((route as Record<string, unknown>).mobileProtocolPort as number) ===
      ((route as Record<string, unknown>).port as number) ||
    candidate.algorithm !== 'ssh-ed25519' ||
    typeof candidate.publicKey !== 'string' ||
    !PUBLIC_KEY_PATTERN.test(candidate.publicKey) ||
    typeof candidate.fingerprint !== 'string' ||
    !FINGERPRINT_PATTERN.test(candidate.fingerprint) ||
    typeof candidate.revision !== 'number' ||
    !Number.isSafeInteger(candidate.revision) ||
    candidate.revision < 1 ||
    typeof candidate.approvalRevision !== 'number' ||
    !Number.isSafeInteger(candidate.approvalRevision) ||
    candidate.approvalRevision < 0 ||
    typeof candidate.createdAt !== 'number' ||
    !Number.isSafeInteger(candidate.createdAt) ||
    candidate.createdAt < 1 ||
    (candidate.rotatedAt !== undefined &&
      (typeof candidate.rotatedAt !== 'number' ||
        !Number.isSafeInteger(candidate.rotatedAt) ||
        candidate.rotatedAt < candidate.createdAt))
  ) {
    throw new SshDirectNativeError('ssh_credential_unavailable');
  }
  return Object.freeze({
    routeHandle: candidate.routeHandle,
    keyHandle: candidate.keyHandle,
    gatewayId: candidate.gatewayId,
    deviceId: candidate.deviceId,
    routeId: candidate.routeId,
    routeDigest: candidate.routeDigest,
    hostKeyAlgorithm: candidate.hostKeyAlgorithm as SshCredentialPublicView['hostKeyAlgorithm'],
    route: Object.freeze({ ...(route as SshCredentialPublicView['route']) }),
    algorithm: 'ssh-ed25519',
    publicKey: candidate.publicKey,
    fingerprint: candidate.fingerprint,
    revision: candidate.revision,
    approvalRevision: candidate.approvalRevision,
    createdAt: candidate.createdAt,
    ...(candidate.rotatedAt === undefined ? {} : { rotatedAt: candidate.rotatedAt }),
  });
}

export function createNativeSshDirectAdapter(
  bridge: SshDirectNativeBridge,
): SshDirectNativeAdapter {
  if (!isSshDirectNativeBridge(bridge)) {
    throw new TypeError('native_ssh_bridge_incompatible');
  }
  return Object.freeze({
    async connectFixedForward(request: Readonly<SshDirectNativeRequest>) {
      try {
        assertSshDirectNativeRequest(request);
      } catch {
        throw new SshDirectNativeError('ssh_native_connect_failed');
      }
      let opened: NativeSshOpenResult;
      try {
        opened = await bridge.sshOpenFixedForward(request);
      } catch (error) {
        throw translateNativeError(error);
      }
      if (!opened || typeof opened.handleId !== 'string' || !HANDLE_PATTERN.test(opened.handleId)) {
        throw new SshDirectNativeError('ssh_native_connect_failed');
      }
      // URL validation runs in SshDirectClient after handle ownership transfers.
      // If it fails, the client can retain the handle when sshClose also fails.
      return new NativeSshTunnel(
        bridge,
        opened.handleId,
        opened.localGatewayUrl ?? null,
      );
    },
  });
}

class NativeSshTunnel implements SshDirectNativeTunnel {
  readonly localGatewayUrl: string | null;
  readonly #bridge: SshDirectNativeBridge;
  readonly #handleId: string;
  #closed = false;
  #streamOpened = false;
  #stream: NativeSshByteStream | null = null;
  #closePromise: Promise<void> | null = null;

  constructor(
    bridge: SshDirectNativeBridge,
    handleId: string,
    localGatewayUrl: string | null,
  ) {
    this.#bridge = bridge;
    this.#handleId = handleId;
    this.localGatewayUrl = localGatewayUrl;
  }

  async openMobileProtocolStream(): Promise<SshDirectNativeByteStream> {
    if (this.#closed || this.#streamOpened) {
      throw new SshDirectNativeError('ssh_transport_unavailable');
    }
    this.#streamOpened = true;
    const stream = new NativeSshByteStream(this.#bridge, this.#handleId);
    this.#stream = stream;
    return stream;
  }

  async close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    const stream = this.#stream;
    this.#stream = null;
    const task = stream
      ? stream.close()
      : Promise.resolve().then(() => this.#bridge.sshClose(this.#handleId));
    this.#closePromise = task;
    try {
      await task;
    } catch (error) {
      if (this.#closePromise === task) this.#closePromise = null;
      throw error;
    }
  }
}

class NativeSshByteStream implements SshDirectNativeByteStream {
  readonly #bridge: SshDirectNativeBridge;
  readonly #handleId: string;
  readonly #dataListeners = new Set<(chunk: Uint8Array) => void>();
  readonly #closeListeners = new Set<(event: { readonly code: string }) => void>();
  #closed = false;
  #polling = false;
  #closePromise: Promise<void> | null = null;

  constructor(bridge: SshDirectNativeBridge, handleId: string) {
    this.#bridge = bridge;
    this.#handleId = handleId;
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.#closed) throw new SshDirectNativeError('ssh_transport_unavailable');
    try {
      await this.#bridge.sshSend(this.#handleId, Uint8Array.from(bytes));
    } catch (error) {
      await this.close('write_failed');
      throw translateNativeError(error);
    }
  }

  onData(listener: (chunk: Uint8Array) => void): () => void {
    this.#dataListeners.add(listener);
    if (!this.#closed) this.#ensurePolling();
    return () => this.#dataListeners.delete(listener);
  }

  onClose(listener: (event: { readonly code: string }) => void): () => void {
    this.#closeListeners.add(listener);
    if (this.#closed) listener({ code: 'closed' });
    return () => this.#closeListeners.delete(listener);
  }

  async close(code = 'closed'): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#polling = false;
    const task = Promise.resolve().then(() => this.#bridge.sshClose(this.#handleId));
    this.#closePromise = task;
    try {
      await task;
    } catch (error) {
      if (this.#closePromise === task) this.#closePromise = null;
      throw error;
    } finally {
      const listeners = [...this.#closeListeners];
      this.#dataListeners.clear();
      this.#closeListeners.clear();
      for (const listener of listeners) {
        try {
          listener({ code });
        } catch {
          // A listener cannot suppress a native close failure.
        }
      }
    }
  }

  #ensurePolling(): void {
    if (this.#polling || this.#closed) return;
    this.#polling = true;
    void this.#pollLoop();
  }

  async #pollLoop(): Promise<void> {
    while (this.#polling && !this.#closed) {
      let result: NativeSshPollResult;
      try {
        result = await this.#bridge.sshPoll(this.#handleId, 250);
      } catch (error) {
        await this.close(translateNativeError(error).code).catch(() => {});
        return;
      }
      if (this.#closed || !this.#polling) return;
      if (result.kind === 'timeout') {
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
        continue;
      }
      if (result.kind === 'closed') {
        await this.close(result.code ?? 'closed').catch(() => {});
        return;
      }
      const chunk = copyNativeBytes(result.bytes);
      if (!chunk) {
        await this.close('invalid_frame').catch(() => {});
        return;
      }
      for (const listener of [...this.#dataListeners]) listener(chunk);
    }
  }
}

function translateNativeError(error: unknown): SshDirectNativeError {
  if (error instanceof SshDirectNativeError) return error;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { readonly code?: unknown }).code
      : null;
  if (typeof code === 'string' && NATIVE_ERROR_CODES.has(code as SshDirectNativeFailureCode)) {
    return new SshDirectNativeError(code as SshDirectNativeFailureCode);
  }
  return new SshDirectNativeError('ssh_native_connect_failed');
}

function copyNativeBytes(value: NativeSshBytePayload): Uint8Array | null {
  try {
    let bytes: Uint8Array;
    if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    } else if (ArrayBuffer.isView(value)) {
      bytes = Uint8Array.from(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      );
    } else if (
      Array.isArray(value) &&
      value.length <= MAX_POLL_BYTES &&
      value.every((entry) => Number.isSafeInteger(entry) && entry >= 0 && entry <= 255)
    ) {
      bytes = Uint8Array.from(value);
    } else {
      return null;
    }
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_POLL_BYTES) return null;
    return bytes;
  } catch {
    return null;
  }
}
