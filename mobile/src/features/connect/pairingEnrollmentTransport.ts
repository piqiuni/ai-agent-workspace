import type { MobilePlatform } from '../../security/contracts';
import { hexDigestToBytes } from '../../security/contracts';
import type {
  E2eeChannelBinding,
  MobileE2eeFactory,
  MobileE2eeHandshake,
  MobileProtocolClient,
  MobileProtocolClientFactory,
  SecureChannel,
} from '../../transport/e2eeContracts';
import { ProtocolAdapterError } from '../../transport/e2eeContracts';
import { encodeMobileNoisePreamble } from '../../transport/mobileNoisePreamble';
import { SecureFrameTransport } from '../../transport/secureFrameTransport';
import type {
  RelayChannel,
  RelayDialer,
} from '../../transport/relay/relayTransport';
import { relayCloseCodeToError } from '../../transport/relay/relayTransport';
import type {
  SshDirectChannel,
  SshDirectDialer,
} from '../../transport/ssh/contracts';
import { decodeCanonicalPublicKey, selectTransportRoute } from './bootstrap';
import type { PairingSession } from './types';

const EMPTY_CAPABILITY_SET_DIGEST = hexDigestToBytes(
  '7475358da9af9dd287db905d461c4665faac5267188781f7ffd0b7d8b187a154',
);

type FullSshRouteBinding = {
  readonly kind: 'ssh';
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly hostKeyFingerprint: string;
  readonly mobileProtocolPort: number;
};

type RouteBindingWithFullSsh =
  | Extract<E2eeChannelBinding['route'], { readonly kind: 'relay' }>
  | FullSshRouteBinding;

export interface PairingEnrollmentDecision {
  readonly decision: Readonly<Record<string, unknown>>;
  readonly signature: string;
}

export interface PairingEnrollmentTransport {
  submit(session: PairingSession): Promise<void>;
  fetchDecision(session: PairingSession): Promise<PairingEnrollmentDecision | null>;
}

export interface PairingEnrollmentTransportOptions {
  readonly relay?: RelayDialer;
  readonly ssh?: SshDirectDialer;
  readonly e2ee: MobileE2eeFactory;
  readonly protocol: MobileProtocolClientFactory;
  readonly platform: MobilePlatform;
  readonly appVersion?: string;
}

export interface RelayPairingEnrollmentTransportOptions
  extends Omit<PairingEnrollmentTransportOptions, 'relay' | 'ssh'> {
  readonly relay: RelayDialer;
}

function randomBytes(length: number): Uint8Array {
  const cryptoImpl = (globalThis as unknown as {
    crypto?: { getRandomValues?: (target: Uint8Array) => Uint8Array };
  }).crypto;
  if (!cryptoImpl?.getRandomValues) {
    throw new Error('secure_random_unavailable');
  }
  const bytes = new Uint8Array(length);
  cryptoImpl.getRandomValues(bytes);
  return bytes;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function createPairingEnrollmentTransport(
  options: PairingEnrollmentTransportOptions,
): PairingEnrollmentTransport {
  const openProtocol = async (
    session: PairingSession,
  ): Promise<{
    readonly protocol: MobileProtocolClient;
    readonly close: () => Promise<void>;
  }> => {
    const route = selectTransportRoute(session.bootstrap.routes);
    if (!route) throw new Error('route_unavailable');
    const gatewayPublicKey = decodeCanonicalPublicKey(
      session.bootstrap.gateway.publicBundle.x25519PublicKey,
    );
    if (!gatewayPublicKey) throw new Error('gateway_key_invalid');
    let channel: RelayChannel | SshDirectChannel;
    if (route.kind === 'relay') {
      if (!options.relay) throw new Error('relay_route_unavailable');
      channel = await options.relay.dial({
        origin: route.origin,
        routeId: route.routeId,
        deviceId: session.identity.deviceId,
        joinTimeoutMs: 8_000,
      });
    } else {
      if (!options.ssh) throw new Error('ssh_route_unavailable');
      channel = await options.ssh.dial({
        route,
        gatewayId: session.bootstrap.gateway.id,
        deviceId: session.identity.deviceId,
        grantRevision: 0,
        pairing: true,
      });
    }
    let handshake: MobileE2eeHandshake | null = null;
    let secure: SecureChannel | null = null;
    let transport: SecureFrameTransport | null = null;
    let protocol: MobileProtocolClient | null = null;
    let stopSecureFrames: (() => void) | null = null;
    let stopSecureClose: (() => void) | null = null;
    const cleanup = async (): Promise<void> => {
      stopSecureFrames?.();
      stopSecureClose?.();
      stopSecureFrames = null;
      stopSecureClose = null;
      if (protocol) await protocol.close('pairing_session_complete').catch(() => {});
      if (transport) await transport.close('pairing_session_complete').catch(() => {});
      if (secure) await secure.close().catch(() => {});
      if (handshake) await handshake.abort().catch(() => {});
      await channel.close(1000, 'pairing_session_complete').catch(() => {});
    };
    try {
      const connectionNonce = randomBytes(32);
      if (connectionNonce.every((byte) => byte === 0)) throw new Error('secure_random_unavailable');
      const routeBinding: RouteBindingWithFullSsh =
        route.kind === 'relay'
          ? { kind: 'relay', routeId: route.routeId }
          : {
              kind: 'ssh',
              host: route.host,
              port: route.port,
              username: route.username,
              hostKeyFingerprint: route.hostKeyFingerprint,
              mobileProtocolPort: route.mobileProtocolPort,
            };
      const binding: E2eeChannelBinding = {
        protocol: 'Noise_IK_25519_ChaChaPoly_BLAKE2s' as const,
        protocolVersion: 1 as const,
        gatewayId: session.bootstrap.gateway.id,
        deviceId: session.identity.deviceId,
        gatewayKeyEpoch: session.bootstrap.gateway.publicBundle.keyEpoch,
        deviceKeyEpoch: session.identity.publicBundle.keyEpoch,
        capabilitySetDigest: EMPTY_CAPABILITY_SET_DIGEST,
        route: routeBinding,
        bootstrapDigest: hexDigestToBytes(session.receipt.bootstrapDigest),
        connectionNonce,
      };
      handshake = await options.e2ee.startInitiator({
        keyHandle: session.identity.keyHandle,
        gatewayX25519PublicKey: gatewayPublicKey,
        binding,
      });
      let resolveM2!: (frame: Uint8Array) => void;
      let rejectM2!: (error: Error) => void;
      const m2 = new Promise<Uint8Array>((resolve, reject) => {
        resolveM2 = resolve;
        rejectM2 = reject;
      });
      const stopFrames = channel.onFrame((frame) => {
        resolveM2(Uint8Array.from(frame));
      });
      const stopClose = channel.onClose((event) => {
        rejectM2(new ProtocolAdapterError(
          relayCloseCodeToError(event.code) === 'join_rejected'
            ? 'protocol_auth_rejected'
            : 'protocol_connection_lost',
        ));
      });
      try {
        await channel.send(
          encodeMobileNoisePreamble(binding, session.identity.publicBundle),
        );
        await channel.send(await handshake.createInitiatorMessage());
        await handshake.acceptResponderMessage(
          await withTimeout(m2, 10_000, 'e2ee_timeout'),
        );
        secure = await handshake.finish(gatewayPublicKey);
        handshake = null;
      } finally {
        stopFrames();
        stopClose();
      }
      const activeSecure = secure;
      transport = new SecureFrameTransport({
        secure: activeSecure,
        sendFrame: (frame) => channel.send(frame),
        closeUnderlying: () => channel.close(1000, 'pairing_session_complete'),
      });
      const activeTransport = transport;
      stopSecureFrames = channel.onFrame((frame) => activeTransport.acceptRaw(frame));
      stopSecureClose = channel.onClose((event) => {
        void activeTransport.close(relayCloseCodeToError(event.code) ?? 'transport_offline');
      });
      protocol = options.protocol.create({
        gatewayId: session.bootstrap.gateway.id,
        deviceId: session.identity.deviceId,
        transport: activeTransport,
        approvedGrants: [],
        platform: options.platform,
        appVersion: options.appVersion,
      });
      await withTimeout(protocol.handshake(), 10_000, 'protocol_timeout');
      return { protocol, close: cleanup };
    } catch (error) {
      await cleanup();
      throw error;
    }
  };

  return {
    async submit(session) {
      if (!['prepared_not_submitted', 'submitted'].includes(session.receipt.transportState)) {
        throw new Error('enrollment_not_prepared');
      }
      const connection = await openProtocol(session);
      try {
        const uuid = session.receipt.requestId.slice('mpr:v1:'.length);
        const result = await connection.protocol.request(
          'pairing.enroll',
          {
            requestId: session.receipt.requestId,
            bootstrap: session.bootstrap,
            devicePublicBundle: session.identity.publicBundle,
            platform: options.platform,
            displayLabel: session.identity.displayLabel,
            requestedGrants: session.requestedGrants,
            nonce: session.receipt.nonce,
            issuedAt: session.receipt.submittedAt,
            signature: session.receipt.enrollmentSignature,
          },
          { operationId: uuid },
        );
        if (
          !isRecord(result) ||
          (result.state !== 'accepted' && result.state !== 'completed') ||
          !isRecord(result.resultRef) ||
          result.resultRef.kind !== 'mobile-pairing-request' ||
          result.resultRef.id !== session.receipt.requestId
        ) {
          throw new ProtocolAdapterError('protocol_auth_rejected');
        }
      } finally {
        await connection.close();
      }
    },
    async fetchDecision(session) {
      const connection = await openProtocol(session);
      try {
        const result = await connection.protocol.request('pairing.status', {
          requestId: session.receipt.requestId,
          deviceId: session.identity.deviceId,
          gatewayId: session.bootstrap.gateway.id,
          bootstrap: session.bootstrap,
        });
        if (
          !isRecord(result) ||
          typeof result.status !== 'string' ||
          ![
            'pending',
            'approved',
            'denied',
            'expired',
            'burned',
            'revoked',
          ].includes(result.status)
        ) {
          throw new ProtocolAdapterError('protocol_failed');
        }
        if (result.status === 'pending') return null;
        if (
          !isRecord(result.decision) ||
          result.decision.requestId !== session.receipt.requestId ||
          result.decision.status !== result.status ||
          result.decision.gatewayId !== session.bootstrap.gateway.id ||
          result.decision.deviceId !== session.identity.deviceId ||
          typeof result.signature !== 'string' ||
          !/^[A-Za-z0-9_-]{86}$/.test(result.signature)
        ) {
          throw new ProtocolAdapterError('protocol_failed');
        }
        return Object.freeze({
          decision: Object.freeze({ ...result.decision }),
          signature: result.signature,
        });
      } finally {
        await connection.close();
      }
    },
  };
}

export function createRelayPairingEnrollmentTransport(
  options: RelayPairingEnrollmentTransportOptions,
): PairingEnrollmentTransport {
  return createPairingEnrollmentTransport({
    relay: options.relay,
    e2ee: options.e2ee,
    protocol: options.protocol,
    platform: options.platform,
    appVersion: options.appVersion,
  });
}
