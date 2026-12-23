import {
  NativeSecurityError,
  hexDigestToBytes,
  type MobilePlatform,
  type NativeSecurityAdapter,
  type RelayCredentialStatus,
} from '../../security/contracts';
import {
  ProtocolAdapterError,
  type E2eeChannelBinding,
  type MobileE2eeFactory,
  type MobileE2eeHandshake,
  type MobileProtocolClient,
  type MobileProtocolClientFactory,
  type SecureChannel,
} from '../../transport/e2eeContracts';
import { encodeMobileNoisePreamble } from '../../transport/mobileNoisePreamble';
import { RelayTransportError, type RelayDialer } from '../../transport/relay/relayTransport';
import {
  SshDirectClientError,
  sshDirectClientError,
} from '../../transport/ssh/contracts';
import { SecureFrameTransport } from '../../transport/secureFrameTransport';
import { decodeCanonicalPublicKey } from './bootstrap';
import {
  initialConnectionState,
  reduceConnectionState,
  type ConnectionEvent,
} from './connectionState';
import {
  AttemptCancelled,
  AttemptTimeout,
  adaptGatewayStreamSubscription,
  classifyConnectionFailure,
  defaultRandomBytes,
  fatalProtocolError,
  findSupportedMethod,
  isRecord,
  uuidFromRandomBytes,
  validateProtocolReady,
} from './connectionControllerSupport';
import type { ConnectionMetadataStore } from './connectionStore';
import type { GatewayStreamOpenInput, GatewayStreamSubscription } from './gatewaySource';
import {
  GatewaySourceError as GatewaySourceErrorClass,
  normalizeGatewaySourceError,
} from './gatewaySource';
import {
  requestGatewayOperation,
  sendGatewayBinaryFrame,
} from './connectionGatewayRequests';
import {
  classifyRouteCloseEvent,
  selectGatewayRoute,
  type GatewayRouteChannel,
  type SshRouteDialer,
} from './routeDialer';
import {
  DEFAULT_RECONNECT_POLICY,
  isReadyState,
  reconnectDelayMs,
  systemConnectionScheduler,
  type ApprovedGatewayRecord,
  type ConnectionFailure,
  type ConnectionScheduler,
  type ConnectionState,
  type ReconnectPolicy,
} from './types';

export interface ConnectionControllerDependencies {
  readonly security: NativeSecurityAdapter;
  readonly relay: RelayDialer;
  readonly sshRoute?: SshRouteDialer;
  readonly e2ee: MobileE2eeFactory;
  readonly protocol: MobileProtocolClientFactory;
  readonly store: ConnectionMetadataStore;
  readonly platform: MobilePlatform;
  readonly now?: () => number;
  readonly randomBytes?: (length: number) => Uint8Array;
  readonly scheduler?: ConnectionScheduler;
  readonly reconnectPolicy?: ReconnectPolicy;
  readonly handshakeTimeoutMs?: number;
  readonly onMetadataError?: () => void;
  readonly onAuthorizationRevoked?: () => Promise<void> | void;
}

const CREDENTIAL_REFRESH_LEAD_MS = 5 * 60_000;
const CREDENTIAL_REFRESH_RETRY_MS = 30_000;

export class GatewayConnectionController {
  readonly #record: ApprovedGatewayRecord;
  readonly #security: NativeSecurityAdapter;
  readonly #relay: RelayDialer;
  readonly #sshRoute: SshRouteDialer | undefined;
  readonly #e2ee: MobileE2eeFactory;
  readonly #protocolFactory: MobileProtocolClientFactory;
  readonly #store: ConnectionMetadataStore;
  readonly #platform: MobilePlatform;
  readonly #now: () => number;
  readonly #randomBytes: (length: number) => Uint8Array;
  readonly #scheduler: ConnectionScheduler;
  readonly #policy: ReconnectPolicy;
  readonly #handshakeTimeoutMs: number;
  readonly #onMetadataError?: () => void;
  readonly #onAuthorizationRevoked?: () => Promise<void> | void;
  readonly #listeners = new Set<(state: ConnectionState) => void>();
  #state: ConnectionState = initialConnectionState;
  #generation = 0;
  #disposed = false;
  #channel: GatewayRouteChannel | null = null;
  #sshClosePending: GatewayRouteChannel | null = null;
  #closingChannel: GatewayRouteChannel | null = null;
  #handshake: MobileE2eeHandshake | null = null;
  #secureChannel: SecureChannel | null = null;
  #secureTransport: SecureFrameTransport | null = null;
  #protocol: MobileProtocolClient | null = null;
  #stopChannelListeners: (() => void) | null = null;
  #reconnectTimer: unknown = null;
  #credentialRefreshTimer: unknown = null;
  #abortAttempt: ((error: Error) => void) | null = null;
  #attemptInProgress = false;
  #attemptFailure: ProtocolAdapterError | null = null;

  constructor(
    record: ApprovedGatewayRecord,
    dependencies: ConnectionControllerDependencies,
  ) {
    this.#record = record;
    this.#security = dependencies.security;
    this.#relay = dependencies.relay;
    this.#sshRoute = dependencies.sshRoute;
    this.#e2ee = dependencies.e2ee;
    this.#protocolFactory = dependencies.protocol;
    this.#store = dependencies.store;
    this.#platform = dependencies.platform;
    this.#now = dependencies.now ?? Date.now;
    this.#randomBytes = dependencies.randomBytes ?? defaultRandomBytes;
    this.#scheduler = dependencies.scheduler ?? systemConnectionScheduler;
    this.#policy = dependencies.reconnectPolicy ?? DEFAULT_RECONNECT_POLICY;
    this.#handshakeTimeoutMs = dependencies.handshakeTimeoutMs ?? 10_000;
    this.#onMetadataError = dependencies.onMetadataError;
    this.#onAuthorizationRevoked = dependencies.onAuthorizationRevoked;
    this.#dispatch({
      type: 'gateway_selected',
      gateway: record.gateway,
      deviceId: record.deviceId,
      grantRevision: record.grantRevision,
      grants: record.grants,
      route: selectGatewayRoute(record.routes, this.#sshRoute) ?? undefined,
      at: this.#now(),
    });
  }

  getState(): ConnectionState {
    return this.#state;
  }

  subscribe(listener: (state: ConnectionState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown> {
    return requestGatewayOperation({
      protocol: this.#requireReadyProtocol(), capabilities: this.#state.capabilities, method, params,
      ...(options ? { options } : {}),
      observeError: (error) => this.#observeProtocolError(error),
    });
  }

  async sendBinary(payload: Uint8Array): Promise<void> {
    return sendGatewayBinaryFrame({
      protocol: this.#requireReadyProtocol(), capabilities: this.#state.capabilities, payload,
      observeError: (error) => this.#observeProtocolError(error),
    });
  }

  async openStream(input: GatewayStreamOpenInput): Promise<GatewayStreamSubscription> {
    const protocol = this.#requireReadyProtocol();
    const descriptor = findSupportedMethod(this.#state.capabilities, input.method);
    if (!descriptor || descriptor.safety !== 'stream') {
      throw new GatewaySourceErrorClass({
        code: 'unsupported-method',
        safeToRetrySameOperation: false,
        protocolCode: descriptor ? 'method_is_not_stream' : 'unsupported_capability',
      });
    }
    try {
      const subscription = await protocol.openStream({
        method: input.method,
        params: input.params,
        onEvent: input.onEvent,
        onInvalidated: (error) => {
          this.#observeProtocolError(error);
          try {
            input.onInvalidated?.(normalizeGatewaySourceError(error));
          } catch {
            // Consumer invalidation cannot block connection cleanup.
          }
        },
      });
      return adaptGatewayStreamSubscription(subscription);
    } catch (error) {
      this.#observeProtocolError(error);
      throw error;
    }
  }

  async connect(): Promise<ConnectionState> {
    if (this.#disposed || this.#record.gateway.id.length === 0) return this.#state;
    if (!(await this.#retryPendingSshClose())) return this.#state;
    if (
      this.#state.phase === 'connecting' ||
      this.#state.phase === 'authenticating' ||
      this.#state.phase === 'ready' ||
      this.#state.phase === 'revoked'
    ) {
      return this.#state;
    }
    this.#clearReconnectTimer();
    await this.#connectAttempt(1);
    return this.#state;
  }

  async disconnect(): Promise<void> {
    if (this.#disposed) return;
    this.#generation += 1;
    this.#clearReconnectTimer();
    this.#clearCredentialRefreshTimer();
    this.#abortAttempt?.(new AttemptCancelled());
    this.#abortAttempt = null;
    this.#attemptInProgress = false;
    if (!(await this.#runCleanup('client_disconnect'))) return;
    this.#dispatch({ type: 'disconnected', mode: 'manual', at: this.#now() });
  }

  async suspend(): Promise<void> {
    if (this.#disposed) return;
    this.#generation += 1;
    this.#clearReconnectTimer();
    this.#clearCredentialRefreshTimer();
    this.#abortAttempt?.(new AttemptCancelled());
    this.#abortAttempt = null;
    this.#attemptInProgress = false;
    if (!(await this.#runCleanup('app_suspended'))) return;
    this.#dispatch({ type: 'disconnected', mode: 'suspended', at: this.#now() });
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#generation += 1;
    this.#clearReconnectTimer();
    this.#clearCredentialRefreshTimer();
    this.#abortAttempt?.(new AttemptCancelled());
    this.#abortAttempt = null;
    if (!(await this.#runCleanup('controller_disposed'))) return;
    this.#disposed = true;
    this.#listeners.clear();
  }

  async #connectAttempt(attempt: number): Promise<void> {
    if (!(await this.#retryPendingSshClose())) return;
    const route = selectGatewayRoute(this.#record.routes, this.#sshRoute);
    const generation = ++this.#generation;
    if (!route) {
      this.#dispatch({
        type: 'failed',
        failure: Object.freeze({
          code: 'route_unavailable',
          retryable: false,
          at: this.#now(),
        }),
        at: this.#now(),
      });
      return;
    }
    this.#dispatch({
      type: 'connect_started',
      route,
      attempt,
      at: this.#now(),
    });

    let rejectAbort!: (error: Error) => void;
    const abortPromise = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    const dialAbort = new AbortController();
    this.#abortAttempt = (error) => {
      dialAbort.abort();
      rejectAbort(error);
    };
    this.#attemptFailure = null;
    this.#attemptInProgress = true;
    const guarded = <T>(promise: Promise<T>): Promise<T> =>
      Promise.race([promise, abortPromise]);

    try {
      const now = this.#now();
      await guarded(
        this.#security.verifyGatewayIdentity({
          publicBundle: this.#record.gateway.publicBundle,
          expectedFingerprint: this.#record.gateway.keyFingerprint,
        }),
      );
      this.#ensureGeneration(generation);
      this.#dispatch({ type: 'gateway_verified', at: now });

      const identity = await guarded(
        this.#security.getOrCreateDeviceIdentity({
          platform: this.#platform,
          displayLabel: 'Sovrel Mobile',
        }),
      );
      if (
        identity.deviceId !== this.#record.deviceId ||
        identity.keyFingerprint !== this.#record.deviceKeyFingerprint ||
        identity.publicBundle.keyEpoch !== this.#record.deviceKeyEpoch
      ) {
        throw new NativeSecurityError('identity_unavailable');
      }

      let dialPromise: Promise<GatewayRouteChannel>;
      if (route.kind === 'relay') {
        dialPromise = this.#relay.dial({
          origin: route.origin,
          routeId: route.routeId,
          deviceId: this.#record.deviceId,
          signal: dialAbort.signal,
        });
      } else {
        const sshRoute = this.#sshRoute;
        if (!sshRoute) throw new RelayTransportError('route_not_found');
        dialPromise = sshRoute.dial({
          route,
          gatewayId: this.#record.gateway.id,
          deviceId: this.#record.deviceId,
          grantRevision: this.#record.grantRevision,
          signal: dialAbort.signal,
        });
      }
      let channel: GatewayRouteChannel;
      try {
        channel = await guarded(dialPromise);
      } catch (error) {
        void dialPromise.then(
          (late) => late.close(1000, 'attempt_aborted').catch(() => {}),
          () => {},
        );
        throw error;
      }
      this.#channel = channel;
      this.#ensureGeneration(generation);
      this.#dispatch({ type: 'transport_joined', at: this.#now() });

      const gatewayPublicKey = decodeCanonicalPublicKey(
        this.#record.gateway.publicBundle.x25519PublicKey,
      );
      if (!gatewayPublicKey) throw new NativeSecurityError('identity_unavailable');
      const nonce = this.#randomBytes(32);
      if (nonce.byteLength !== 32 || nonce.every((byte) => byte === 0)) {
        throw new NativeSecurityError('identity_unavailable');
      }
      const binding: E2eeChannelBinding = {
        protocol: 'Noise_IK_25519_ChaChaPoly_BLAKE2s',
        protocolVersion: 1,
        gatewayId: this.#record.gateway.id,
        deviceId: this.#record.deviceId,
        gatewayKeyEpoch: this.#record.gateway.publicBundle.keyEpoch,
        deviceKeyEpoch: identity.publicBundle.keyEpoch,
        capabilitySetDigest: hexDigestToBytes(this.#record.capabilitySetDigest),
        route:
          route.kind === 'relay'
            ? { kind: 'relay', routeId: route.routeId }
            : {
                kind: 'ssh',
                host: route.host,
                port: route.port,
                username: route.username,
                hostKeyFingerprint: route.hostKeyFingerprint,
                mobileProtocolPort: route.mobileProtocolPort,
              },
        bootstrapDigest: hexDigestToBytes(this.#record.bootstrapDigest),
        connectionNonce: nonce,
      };
      const handshake = await guarded(
        this.#e2ee.startInitiator({
          keyHandle: identity.keyHandle,
          gatewayX25519PublicKey: gatewayPublicKey,
          binding,
        }),
      );
      this.#handshake = handshake;
      const buffered: Uint8Array[] = [];
      let resolveM2: ((frame: Uint8Array) => void) | null = null;
      const m2Promise = new Promise<Uint8Array>((resolve) => {
        resolveM2 = resolve;
      });
      const stopRaw = channel.onFrame((frame) => {
        if (this.#secureTransport) {
          this.#secureTransport.acceptRaw(frame);
          return;
        }
        if (resolveM2) {
          const resolve = resolveM2;
          resolveM2 = null;
          resolve(frame);
        } else {
          buffered.push(frame);
        }
      });
      const stopClose = channel.onClose((event) => {
        if (generation !== this.#generation || this.#closingChannel === channel) return;
        const close = classifyRouteCloseEvent(event);
        const error = new RelayTransportError(
          close.errorCode,
        );
        if (this.#attemptInProgress) {
          this.#abortAttempt?.(error);
          return;
        }
        void (async () => {
          if (!(await this.#runCleanup(close.cleanupReason))) return;
          await this.#handleFailure(error, 1, generation);
        })();
      });
      this.#stopChannelListeners = () => {
        stopRaw();
        stopClose();
      };
      await guarded(
        channel.send(encodeMobileNoisePreamble(binding, identity.publicBundle)),
      );
      const m1 = await guarded(handshake.createInitiatorMessage());
      await guarded(channel.send(m1));
      const m2 = await guarded(
        this.#withTimeout(m2Promise, 'e2ee'),
      );
      await guarded(handshake.acceptResponderMessage(m2));
      const secure = await guarded(handshake.finish(gatewayPublicKey));
      this.#handshake = null;
      this.#secureChannel = secure;
      const transport = new SecureFrameTransport({
        secure,
        sendFrame: (frame) => channel.send(frame),
        closeUnderlying: () => channel.close(1000, 'session_closed'),
      });
      this.#secureTransport = transport;
      for (const frame of buffered.splice(0)) transport.acceptRaw(frame);
      this.#ensureGeneration(generation);
      this.#dispatch({ type: 'e2ee_established', at: this.#now() });

      const protocol = this.#protocolFactory.create({
        gatewayId: this.#record.gateway.id,
        deviceId: this.#record.deviceId,
        transport,
        approvedGrants: this.#record.grants.map((grant) => grant.capability),
        platform: this.#platform,
        onFailure: (error) => this.#handleProtocolFailure(error, generation),
      });
      this.#protocol = protocol;
      const protocolReady = validateProtocolReady(
        await guarded(this.#withTimeout(protocol.handshake(), 'protocol')),
      );
      this.#ensureGeneration(generation);
      let credentialStatus: RelayCredentialStatus | null = null;
      if (route.kind === 'relay') {
        credentialStatus = await guarded(
          this.#security.getRelayCredentialStatus({
            routeId: route.routeId,
            deviceId: this.#record.deviceId,
          }),
        );
        if (
          credentialStatus.state === 'recovery' ||
          (credentialStatus.state === 'valid' &&
            credentialStatus.expiresAt - this.#now() <= CREDENTIAL_REFRESH_LEAD_MS)
        ) {
          credentialStatus = await guarded(
            this.#performCredentialRefresh(protocol, route.routeId, credentialStatus),
          );
        }
      }
      this.#ensureGeneration(generation);
      this.#attemptInProgress = false;
      this.#abortAttempt = null;
      this.#dispatch({
        type: 'protocol_ready',
        info: protocolReady,
        at: this.#now(),
      });
      if (route.kind === 'relay' && credentialStatus) {
        this.#scheduleCredentialRefresh(generation, route.routeId, credentialStatus);
      }
      try {
        await this.#store.updateLastConnectedAt(this.#record.recordId, this.#now());
      } catch {
        this.#onMetadataError?.();
      }
    } catch (error) {
      if (error instanceof AttemptCancelled || generation !== this.#generation) {
        return;
      }
      this.#attemptInProgress = false;
      this.#abortAttempt = null;
      if (!(await this.#runCleanup('connect_failed'))) return;
      await this.#handleFailure(error, attempt, generation);
    }
  }

  async #handleFailure(
    error: unknown,
    attempt: number,
    generation: number,
  ): Promise<void> {
    if (generation !== this.#generation || this.#disposed) return;
    const at = this.#now();
    let failure = classifyConnectionFailure(error, at);
    if (failure.retryable && attempt < this.#policy.maxAttempts) {
      const delay = reconnectDelayMs(this.#policy, attempt);
      const retryAt = at + delay;
      this.#dispatch({ type: 'failed', failure, retryAt, at });
      this.#clearReconnectTimer();
      this.#reconnectTimer = this.#scheduler.schedule(() => {
        this.#reconnectTimer = null;
        if (this.#generation !== generation || this.#disposed) return;
        if (this.#state.phase !== 'reconnecting') return;
        void this.#connectAttempt(attempt + 1);
      }, delay);
      return;
    }
    if (failure.retryable) {
      failure = Object.freeze({ ...failure, retryable: false });
    }
    this.#dispatch({ type: 'failed', failure, at });
  }

  async #cleanupAttempt(reason: string): Promise<void> {
    this.#clearCredentialRefreshTimer();
    const channel = this.#channel;
    if (channel) {
      this.#closingChannel = channel;
      try {
        await this.#closeChannelWithTimeout(channel, 1000, reason);
      } catch (error) {
        this.#sshClosePending = channel;
        if (
          error instanceof SshDirectClientError &&
          error.code === 'ssh_tunnel_close_failed'
        ) {
          throw error;
        }
        throw sshDirectClientError('ssh_tunnel_close_failed');
      } finally {
        if (this.#closingChannel === channel) this.#closingChannel = null;
      }
      if (this.#channel === channel) this.#channel = null;
      this.#sshClosePending = null;
      this.#clearChannelListeners();
    } else {
      this.#clearChannelListeners();
      this.#sshClosePending = null;
    }
    const protocol = this.#protocol;
    this.#protocol = null;
    if (protocol) await protocol.close(reason).catch(() => {});
    const transport = this.#secureTransport;
    this.#secureTransport = null;
    if (transport) await transport.close(reason).catch(() => {});
    const secure = this.#secureChannel;
    this.#secureChannel = null;
    if (secure) await secure.close().catch(() => {});
    const handshake = this.#handshake;
    this.#handshake = null;
    if (handshake) await handshake.abort().catch(() => {});
  }

  #clearChannelListeners(): void {
    const stopChannelListeners = this.#stopChannelListeners;
    this.#stopChannelListeners = null;
    stopChannelListeners?.();
  }

  #closeChannelWithTimeout(
    channel: GatewayRouteChannel,
    code: number,
    reason: string,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = this.#scheduler.schedule(() => {
        if (settled) return;
        settled = true;
        reject(sshDirectClientError('ssh_tunnel_close_failed'));
      }, this.#handshakeTimeoutMs);
      channel.close(code, reason).then(
        () => {
          if (settled) return;
          settled = true;
          this.#scheduler.cancel(timer);
          resolve();
        },
        (error) => {
          if (settled) return;
          settled = true;
          this.#scheduler.cancel(timer);
          reject(error);
        },
      );
    });
  }

  async #runCleanup(reason: string): Promise<boolean> {
    try {
      await this.#cleanupAttempt(reason);
      return true;
    } catch {
      this.#reportSshCloseFailure();
      return false;
    }
  }

  async #retryPendingSshClose(): Promise<boolean> {
    if (!this.#sshClosePending) return true;
    return this.#runCleanup('retry_ssh_close');
  }

  #reportSshCloseFailure(): void {
    this.#reportFailure('ssh_tunnel_close_failed');
  }

  #reportFailure(code: ConnectionFailure['code']): void {
    const at = this.#now();
    this.#dispatch({
      type: 'failed',
      failure: Object.freeze({
        code,
        retryable: false,
        at,
      }),
      at,
    });
  }

  #withTimeout<T>(promise: Promise<T>, domain: 'e2ee' | 'protocol'): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = this.#scheduler.schedule(() => {
        if (settled) return;
        settled = true;
        reject(new AttemptTimeout(domain));
      }, this.#handshakeTimeoutMs);
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          this.#scheduler.cancel(timer);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          this.#scheduler.cancel(timer);
          reject(error);
        },
      );
    });
  }

  #ensureGeneration(generation: number): void {
    if (this.#disposed || generation !== this.#generation) throw new AttemptCancelled();
    if (this.#attemptFailure) throw this.#attemptFailure;
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer !== null) {
      this.#scheduler.cancel(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  #clearCredentialRefreshTimer(): void {
    if (this.#credentialRefreshTimer !== null) {
      this.#scheduler.cancel(this.#credentialRefreshTimer);
      this.#credentialRefreshTimer = null;
    }
  }

  #scheduleCredentialRefresh(
    generation: number,
    routeId: string,
    status: RelayCredentialStatus,
    overrideDelayMs?: number,
  ): void {
    this.#clearCredentialRefreshTimer();
    if (
      this.#disposed ||
      generation !== this.#generation ||
      this.#state.phase !== 'ready' ||
      (status.state !== 'valid' && status.state !== 'recovery')
    ) {
      return;
    }
    const remaining = status.expiresAt - this.#now();
    if (remaining <= 0) return;
    const delayMs =
      overrideDelayMs ??
      Math.max(1_000, remaining - CREDENTIAL_REFRESH_LEAD_MS);
    this.#credentialRefreshTimer = this.#scheduler.schedule(() => {
      this.#credentialRefreshTimer = null;
      void this.#refreshCredentialAfterReady(generation, routeId);
    }, delayMs);
  }

  async #refreshCredentialAfterReady(generation: number, routeId: string): Promise<void> {
    if (
      this.#disposed ||
      generation !== this.#generation ||
      this.#state.phase !== 'ready' ||
      !this.#protocol
    ) {
      return;
    }
    const protocol = this.#protocol;
    let status: RelayCredentialStatus | null = null;
    try {
      status = await this.#security.getRelayCredentialStatus({
        routeId,
        deviceId: this.#record.deviceId,
      });
      if (
        status.state === 'valid' &&
        status.expiresAt - this.#now() > CREDENTIAL_REFRESH_LEAD_MS
      ) {
        this.#scheduleCredentialRefresh(generation, routeId, status);
        return;
      }
      const refreshed = await this.#performCredentialRefresh(protocol, routeId, status);
      this.#scheduleCredentialRefresh(generation, routeId, refreshed);
    } catch (error) {
      if (this.#disposed || generation !== this.#generation) return;
      if (
        status &&
        status.state === 'valid' &&
        status.expiresAt > this.#now()
      ) {
        this.#scheduleCredentialRefresh(
          generation,
          routeId,
          status,
          CREDENTIAL_REFRESH_RETRY_MS,
        );
        return;
      }
      if (!(await this.#runCleanup('credential_refresh_failed'))) return;
      await this.#handleFailure(error, 1, generation);
    }
  }

  async #performCredentialRefresh(
    protocol: MobileProtocolClient,
    routeId: string,
    status: RelayCredentialStatus,
  ): Promise<RelayCredentialStatus> {
    if (status.state === 'missing' || status.state === 'pending') return status;
    const operationId = uuidFromRandomBytes(this.#randomBytes(16));
    const receipt = await protocol.request(
      'relay.credential.refresh',
      { routeId, knownEpoch: status.epoch },
      { operationId },
    );
    if (
      !isRecord(receipt) ||
      !['accepted', 'completed'].includes(String(receipt.state)) ||
      !isRecord(receipt.resultRef) ||
      receipt.resultRef.kind !== 'mobile-relay-credential-refresh' ||
      receipt.resultRef.id !== operationId
    ) {
      throw new ProtocolAdapterError('protocol_failed');
    }
    const fetched = await protocol.request('relay.credential.get', {
      routeId,
      operationId,
    });
    if (
      !isRecord(fetched) ||
      !isRecord(fetched.descriptor) ||
      fetched.descriptor.v !== 1 ||
      fetched.descriptor.type !== 'mobile-relay-credential-refresh' ||
      fetched.descriptor.gatewayId !== this.#record.gateway.id ||
      fetched.descriptor.routeId !== routeId ||
      fetched.descriptor.deviceId !== this.#record.deviceId ||
      fetched.descriptor.operationId !== operationId ||
      typeof fetched.signature !== 'string' ||
      !/^[A-Za-z0-9_-]{86}$/.test(fetched.signature)
    ) {
      throw new ProtocolAdapterError('protocol_failed');
    }
    await this.#security.applyRelayCredentialRefresh({
      routeId,
      deviceId: this.#record.deviceId,
      decision: fetched.descriptor,
      signature: fetched.signature,
    });
    const updated = await this.#security.getRelayCredentialStatus({
      routeId,
      deviceId: this.#record.deviceId,
    });
    if (updated.state !== 'valid' && updated.state !== 'recovery') {
      throw new NativeSecurityError('relay_credential_unavailable');
    }
    return updated;
  }

  #dispatch(event: ConnectionEvent): void {
    const next = reduceConnectionState(this.#state, event);
    if (next === this.#state) return;
    this.#state = next;
    for (const listener of [...this.#listeners]) {
      try {
        listener(next);
      } catch {
        // A subscriber cannot break transport state progression.
      }
    }
  }

  #requireReadyProtocol(): MobileProtocolClient {
    if (!isReadyState(this.#state) || !this.#protocol) {
      throw new GatewaySourceErrorClass({
        code: 'not-ready',
        safeToRetrySameOperation: false,
        protocolCode: this.#state.phase,
      });
    }
    return this.#protocol;
  }

  #observeProtocolError(error: unknown): void {
    if (
      error instanceof ProtocolAdapterError &&
      error.code === 'authorization_revoked'
    ) {
      void this.#invalidateAuthorization();
    }
  }

  #handleProtocolFailure(error: ProtocolAdapterError, generation: number): void {
    if (this.#disposed || generation !== this.#generation) return;
    const fatalError = fatalProtocolError(error);
    if (this.#attemptInProgress) {
      this.#attemptFailure = fatalError;
      this.#abortAttempt?.(fatalError);
      return;
    }
    if (this.#state.phase !== 'ready') return;
    this.#generation += 1;
    const at = this.#now(); const failure = classifyConnectionFailure(fatalError, at);
    const retryAt = failure.retryable
      ? at + reconnectDelayMs(this.#policy, 1)
      : undefined;
    this.#dispatch({
      type: 'failed',
      failure,
      ...(retryAt === undefined ? {} : { retryAt }),
      at,
    });
    void (async () => {
      if (
        !(await this.#runCleanup(
          fatalError.code === 'authorization_revoked'
            ? 'authorization_revoked'
            : 'protocol_failure',
        ))
      ) {
        return;
      }
      if (this.#disposed) return;
      if (fatalError.code === 'authorization_revoked') {
        return;
      }
      await this.#handleFailure(fatalError, 1, this.#generation);
    })();
  }

  async #invalidateAuthorization(): Promise<void> {
    if (this.#disposed || this.#state.phase === 'revoked') return;
    this.#generation += 1;
    this.#clearReconnectTimer();
    this.#clearCredentialRefreshTimer();
    this.#abortAttempt?.(new ProtocolAdapterError('authorization_revoked'));
    this.#abortAttempt = null;
    this.#attemptInProgress = false;
    const cleaned = await this.#runCleanup('authorization_revoked');
    try {
      await this.#onAuthorizationRevoked?.();
    } catch {
      this.#reportFailure('native_security_unavailable');
      return;
    }
    if (!cleaned) return;
    this.#dispatch({ type: 'revoked', at: this.#now() });
  }
}
