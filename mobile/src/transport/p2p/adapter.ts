import { P2pAttempt, P2P_ATTEMPT_DEFAULT_TIMEOUTS } from './attempt';
import { loadExpoSha256 } from './binding';
import { assertTicketActive, normalizeTicket } from './config';
import { P2pTransportError, normalizeP2pError } from './errors';
import {
  capabilityFailureForNative,
  normalizeNativeOption,
  subscribeNativeEvents,
  validateNativeCapabilities,
  validateNetworkSnapshot,
  type P2pNativeBindingResolution,
  type P2pNativeCapabilities,
  type P2pNativeModuleBridge,
} from './nativeCapability';
import { loadReactNativeWebRtcRuntime } from './webRtcRuntime';
import type { P2pNoiseEngine } from './noiseAuth';
import type {
  P2pAdapterStartInput,
  P2pAsyncSha256,
  P2pAttemptHandle,
  P2pCapabilityResult,
  P2pSelfHostedStunServer,
  P2pTimers,
  P2pWebRtcAdapterOptions,
  P2pWebRtcRuntime,
} from './types';

const DEFAULT_TIMERS: P2pTimers = Object.freeze({
  setTimeout(callback: () => void, milliseconds: number): unknown {
    return globalThis.setTimeout(callback, milliseconds);
  },
  clearTimeout(handle: unknown): void {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateBoundedTimeout(
  value: number | undefined,
  fallback: number,
  maximum: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > maximum) {
    throw new P2pTransportError('invalid_configuration');
  }
  return resolved;
}

function capabilityErrorCode(
  result: Extract<P2pCapabilityResult, { available: false }>,
): P2pTransportError['code'] {
  switch (result.reason) {
    case 'expo_go':
      return 'expo_go_unavailable';
    case 'native_module_missing':
      return 'native_module_missing';
    case 'native_module_incompatible':
      return 'native_module_incompatible';
    case 'webrtc_runtime_unavailable':
      return 'webrtc_runtime_unavailable';
    case 'crypto_unavailable':
      return 'crypto_unavailable';
    case 'noise_auth_unavailable':
      return 'noise_auth_unavailable';
    case 'network_observer_unavailable':
      return 'network_observer_unavailable';
  }
}

/**
 * Owns at most one mobile P2P attempt. It never chooses a route, opens Relay,
 * performs STUN/TURN deployment, or mutates user-visible connection state.
 */
export class P2pWebRtcAdapter {
  readonly #native: P2pNativeBindingResolution;
  readonly #runtimeOption: P2pWebRtcRuntime | null | undefined;
  readonly #shaOption: P2pAsyncSha256 | null | undefined;
  readonly #noiseEngine: P2pNoiseEngine | null | undefined;
  readonly #eventSubscriptionError: P2pCapabilityResult | null;
  readonly #timers: P2pTimers;
  readonly #now: () => number;
  readonly #createAttemptId: ((ticketSessionId: string, sequence: number) => string) | null;
  readonly #stunServers: readonly P2pSelfHostedStunServer[] | undefined;
  readonly #signalingTimeoutMs: number;
  readonly #iceTimeoutMs: number;
  readonly #noiseHandshakeTimeoutMs: number;
  readonly #unsubscribeNative: () => void;
  #runtime: P2pWebRtcRuntime | null | undefined;
  #sha256: P2pAsyncSha256 | null | undefined;
  #active: P2pAttempt | null = null;
  #starting = false;
  #preflightAbort: AbortController | null = null;
  #preflightCancelReason: 'cancelled' | 'app_backgrounded' | 'network_changed' | null = null;
  #abortCleanup: (() => void) | null = null;
  #cleanupPoisoned = false;
  #localNetworkPermissionDenied = false;
  #disposed = false;
  #sequence = 0;

  constructor(options: P2pWebRtcAdapterOptions = {}) {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw new P2pTransportError('invalid_configuration');
    }
    this.#native = normalizeNativeOption(options.native);
    this.#runtimeOption = options.runtime;
    this.#shaOption = options.sha256;
    this.#noiseEngine = options.noiseEngine;
    this.#timers = options.timers ?? DEFAULT_TIMERS;
    this.#now = options.now ?? Date.now;
    this.#createAttemptId =
      typeof options.createAttemptId === 'function'
        ? (ticketSessionId, sequence) => {
            const value = options.createAttemptId!(ticketSessionId, sequence);
            if (typeof value !== 'string' || value.length < 1 || value.length > 96) {
              throw new P2pTransportError('invalid_configuration');
            }
            return value;
          }
        : null;
    this.#stunServers = options.stunServers;
    this.#signalingTimeoutMs = validateBoundedTimeout(
      options.signalingTimeoutMs,
      P2P_ATTEMPT_DEFAULT_TIMEOUTS.signalingTimeoutMs,
      15_000,
    );
    this.#iceTimeoutMs = validateBoundedTimeout(
      options.iceTimeoutMs,
      P2P_ATTEMPT_DEFAULT_TIMEOUTS.iceTimeoutMs,
      15_000,
    );
    this.#noiseHandshakeTimeoutMs = validateBoundedTimeout(
      options.noiseHandshakeTimeoutMs,
      P2P_ATTEMPT_DEFAULT_TIMEOUTS.noiseHandshakeTimeoutMs,
      5_000,
    );
    this.#unsubscribeNative = () => undefined;
    let eventSubscriptionError: P2pCapabilityResult | null = null;
    if (this.#native.status === 'available') {
      try {
        this.#unsubscribeNative = subscribeNativeEvents(
          this.#native.bridge,
          () => {
            this.#cancelPreflight('network_changed');
            void this.#cancelActive('network_changed');
          },
          () => {
            this.#cancelPreflight('app_backgrounded');
            void this.#cancelActive('app_backgrounded');
          },
        );
      } catch {
        eventSubscriptionError = Object.freeze({
          available: false,
          reason: 'native_module_incompatible',
        });
      }
    }
    this.#eventSubscriptionError = eventSubscriptionError;
  }

  async getCapability(): Promise<P2pCapabilityResult> {
    if (this.#eventSubscriptionError !== null) return this.#eventSubscriptionError;
    const nativeFailure = this.#nativeCapabilityFailure();
    if (nativeFailure !== null) return nativeFailure;
    let capabilities;
    try {
      const bridge = this.#requireNativeBridge();
      capabilities = validateNativeCapabilities(await bridge.getCapabilities());
    } catch {
      return Object.freeze({ available: false, reason: 'native_module_incompatible' });
    }
    if (capabilities.networkObserver !== 'ready') {
      return Object.freeze({ available: false, reason: 'network_observer_unavailable' });
    }
    if (this.#resolveRuntime() === null) {
      return Object.freeze({ available: false, reason: 'webrtc_runtime_unavailable' });
    }
    if (this.#resolveSha256() === null) {
      return Object.freeze({ available: false, reason: 'crypto_unavailable' });
    }
    if (this.#noiseEngine === null || this.#noiseEngine === undefined) {
      return Object.freeze({ available: false, reason: 'noise_auth_unavailable' });
    }
    return Object.freeze({ available: true });
  }

  async startAttempt(input: P2pAdapterStartInput): Promise<P2pAttemptHandle> {
    if (this.#disposed) throw new P2pTransportError('attempt_closed');
    if (this.#cleanupPoisoned) {
      throw new P2pTransportError('resource_cleanup_failed');
    }
    if (
      this.#active !== null ||
      this.#starting ||
      !isRecord(input) ||
      !isRecord(input.callbacks) ||
      typeof input.callbacks.onOffer !== 'function'
    ) {
      throw new P2pTransportError(
        this.#active !== null || this.#starting
          ? 'attempt_in_progress'
          : 'invalid_configuration',
      );
    }
    this.#starting = true;
    this.#preflightAbort = new AbortController();
    this.#preflightCancelReason = null;
    const externalAbort = (): void => {
      this.#cancelPreflight('cancelled');
    };
    input.signal?.addEventListener('abort', externalAbort, { once: true });
    try {
      return await this.#startAttempt(input);
    } catch (error) {
      throw normalizeP2pError(error, 'native_failure');
    } finally {
      input.signal?.removeEventListener('abort', externalAbort);
      this.#preflightAbort = null;
      this.#preflightCancelReason = null;
      this.#starting = false;
    }
  }

  async #startAttempt(input: P2pAdapterStartInput): Promise<P2pAttemptHandle> {
    if (input.signal?.aborted) throw new P2pTransportError('cancelled');
    const ticket = normalizeTicket(input.ticket);
    assertTicketActive(ticket, this.#now());
    const capability = await this.#racePreflight(this.getCapability());
    if (!capability.available) throw new P2pTransportError(capabilityErrorCode(capability));
    this.#assertCanStart(input.signal, ticket);
    const bridge = this.#requireNativeBridge();
    const capabilities = await this.#racePreflight(this.#readNativeCapabilities(bridge));
    this.#assertCanStart(input.signal, ticket);
    await this.#racePreflight(this.#ensureLocalNetworkPermission(bridge, capabilities));
    this.#assertCanStart(input.signal, ticket);
    await this.#racePreflight(this.#assertNetworkAvailable(bridge));
    this.#assertCanStart(input.signal, ticket);
    const runtime = this.#resolveRuntime();
    const sha256 = this.#resolveSha256();
    if (runtime === null) throw new P2pTransportError('webrtc_runtime_unavailable');
    if (sha256 === null) throw new P2pTransportError('crypto_unavailable');
    const attemptId =
      this.#createAttemptId?.(ticket.p2pSessionId, this.#sequence + 1) ??
      `attempt-${ticket.p2pSessionId.slice(0, 8)}-${this.#sequence + 1}`;
    this.#sequence += 1;
    let attempt: P2pAttempt;
    try {
      attempt = await P2pAttempt.create({
        attemptId,
        ticket,
        runtime,
        sha256,
        timers: this.#timers,
        now: this.#now,
        stunServers: this.#stunServers,
        noiseEngine: this.#noiseEngine!,
        signalingTimeoutMs: this.#signalingTimeoutMs,
        iceTimeoutMs: this.#iceTimeoutMs,
        noiseHandshakeTimeoutMs: this.#noiseHandshakeTimeoutMs,
        callbacks: input.callbacks,
        onReleased: (released, cleanupFailed) => {
          if (this.#active === released) {
            this.#active = null;
            this.#abortCleanup?.();
            this.#abortCleanup = null;
          }
          if (cleanupFailed) this.#cleanupPoisoned = true;
        },
        onSetupCleanupFailed: () => {
          this.#cleanupPoisoned = true;
        },
      });
    } catch (error) {
      throw normalizeP2pError(error, 'native_failure');
    }
    this.#active = attempt;
    if (input.signal !== undefined) {
      const onAbort = (): void => {
        void attempt.cancel('cancelled');
      };
      input.signal.addEventListener('abort', onAbort, { once: true });
      this.#abortCleanup = () => input.signal?.removeEventListener('abort', onAbort);
    }
    try {
      await this.#racePreflight(attempt.start());
      if (input.signal?.aborted) {
        await attempt.cancel('cancelled');
        throw new P2pTransportError('cancelled');
      }
      return attempt;
    } catch (error) {
      const cancellation = this.#activeCancellationReason(input.signal);
      if (cancellation !== null) {
        if (this.#active === attempt) await attempt.cancel(cancellation);
        throw new P2pTransportError(cancellation);
      }
      if (this.#active === attempt) await attempt.close('failed');
      throw normalizeP2pError(error, 'native_failure');
    }
  }

  notifyAppBackgrounded(): Promise<void> {
    this.#cancelPreflight('app_backgrounded');
    return this.#cancelActive('app_backgrounded');
  }

  notifyNetworkChanged(): Promise<void> {
    this.#cancelPreflight('network_changed');
    return this.#cancelActive('network_changed');
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubscribeNative();
    this.#cancelPreflight('cancelled');
    await this.#cancelActive('cancelled');
    this.#abortCleanup?.();
    this.#abortCleanup = null;
  }

  #nativeCapabilityFailure(): P2pCapabilityResult | null {
    return capabilityFailureForNative(this.#native);
  }

  #requireNativeBridge(): P2pNativeModuleBridge {
    if (this.#native.status !== 'available') {
      const failure = capabilityFailureForNative(this.#native);
      throw new P2pTransportError(
        failure === null || failure.available
          ? 'native_module_missing'
          : capabilityErrorCode(failure),
      );
    }
    return this.#native.bridge;
  }

  async #readNativeCapabilities(
    bridge: P2pNativeModuleBridge,
  ): Promise<P2pNativeCapabilities> {
    try {
      return validateNativeCapabilities(await bridge.getCapabilities());
    } catch {
      throw new P2pTransportError('native_module_incompatible');
    }
  }

  async #ensureLocalNetworkPermission(
    bridge: P2pNativeModuleBridge,
    capabilities: P2pNativeCapabilities,
  ): Promise<void> {
    if (capabilities.localNetworkPolicy !== 'runtime-permission') return;
    if (capabilities.localNetworkPermission === 'granted') {
      this.#localNetworkPermissionDenied = false;
      return;
    }
    if (
      this.#localNetworkPermissionDenied ||
      capabilities.localNetworkPermission === 'denied'
    ) {
      this.#localNetworkPermissionDenied = true;
      throw new P2pTransportError('local_network_permission_denied');
    }
    let result: unknown;
    try {
      result = await bridge.requestLocalNetworkPermission();
    } catch {
      this.#localNetworkPermissionDenied = true;
      throw new P2pTransportError('local_network_permission_denied');
    }
    if (result !== 'granted') {
      this.#localNetworkPermissionDenied = true;
      throw new P2pTransportError('local_network_permission_denied');
    }
    this.#localNetworkPermissionDenied = false;
  }

  async #assertNetworkAvailable(bridge: P2pNativeModuleBridge): Promise<void> {
    let snapshot;
    try {
      snapshot = validateNetworkSnapshot(await bridge.getNetworkSnapshot());
    } catch {
      throw new P2pTransportError('native_module_incompatible');
    }
    if (snapshot.online === false) throw new P2pTransportError('network_unavailable');
  }

  #assertCanStart(signal: AbortSignal | undefined, ticket: ReturnType<typeof normalizeTicket>): void {
    if (this.#preflightCancelReason !== null) {
      throw new P2pTransportError(this.#preflightCancelReason);
    }
    if (signal?.aborted) throw new P2pTransportError('cancelled');
    if (this.#disposed) throw new P2pTransportError('attempt_closed');
    if (this.#cleanupPoisoned) throw new P2pTransportError('resource_cleanup_failed');
    if (this.#active !== null) throw new P2pTransportError('attempt_in_progress');
    assertTicketActive(ticket, this.#now());
  }

  #resolveRuntime(): P2pWebRtcRuntime | null {
    if (this.#runtime === undefined) {
      this.#runtime =
        this.#runtimeOption === undefined
          ? loadReactNativeWebRtcRuntime()
          : this.#runtimeOption;
    }
    return this.#runtime;
  }

  #resolveSha256(): P2pAsyncSha256 | null {
    if (this.#sha256 === undefined) {
      this.#sha256 =
        this.#shaOption === undefined ? loadExpoSha256() : this.#shaOption;
    }
    return this.#sha256;
  }

  #cancelActive(
    reason: 'cancelled' | 'app_backgrounded' | 'network_changed',
  ): Promise<void> {
    const active = this.#active;
    if (active === null) return Promise.resolve();
    return active.cancel(reason).catch(() => undefined);
  }

  #cancelPreflight(
    reason: 'cancelled' | 'app_backgrounded' | 'network_changed',
  ): void {
    if (this.#preflightCancelReason === null) this.#preflightCancelReason = reason;
    if (this.#preflightAbort !== null && !this.#preflightAbort.signal.aborted) {
      this.#preflightAbort.abort();
    }
  }

  #activeCancellationReason(
    signal: AbortSignal | undefined,
  ): 'cancelled' | 'app_backgrounded' | 'network_changed' | null {
    if (this.#preflightCancelReason !== null) return this.#preflightCancelReason;
    if (signal?.aborted) return 'cancelled';
    if (this.#disposed) return 'cancelled';
    return null;
  }

  async #racePreflight<T>(promise: Promise<T>): Promise<T> {
    const signal = this.#preflightAbort?.signal;
    if (signal === undefined) return promise;
    if (signal.aborted) {
      throw new P2pTransportError(this.#preflightCancelReason ?? 'cancelled');
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort);
        reject(new P2pTransportError(this.#preflightCancelReason ?? 'cancelled'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }
}
