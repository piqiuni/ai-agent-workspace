import {
  MAX_APPLICATION_PAYLOAD_BYTES,
  MAX_NOISE_OUTER_FRAME_BYTES,
} from '@sovrel/p2p-transport';
import type { OpaqueKeyHandle } from '../security/contracts';

export const MOBILE_E2EE_PROTOCOL = 'Noise_IK_25519_ChaChaPoly_BLAKE2s' as const;
export const MOBILE_E2EE_PROTOCOL_VERSION = 1 as const;
export const MOBILE_E2EE_PRELUDE_BYTES = 40;
export const MOBILE_E2EE_MAX_APPLICATION_PAYLOAD = MAX_APPLICATION_PAYLOAD_BYTES;
export const MOBILE_E2EE_MAX_OUTER_FRAME_BYTES = MAX_NOISE_OUTER_FRAME_BYTES;

export type E2eeRouteBinding =
  | { readonly kind: 'relay'; readonly routeId: string }
  | {
      readonly kind: 'ssh';
      readonly host: string;
      readonly port: number;
      readonly username: string;
      readonly hostKeyFingerprint: string;
      readonly mobileProtocolPort: number;
    }
  | {
      readonly kind: 'p2p';
      readonly bindingVersion: 'p2p-binding-v1';
      readonly grantRevision: number;
      readonly p2pPolicyRevision: number;
      readonly killGeneration: number;
      readonly routeGeneration: number;
      readonly p2pSessionId: string;
      readonly sessionScopeDigest: string;
      readonly offerDigest: string;
      readonly answerDigest: string;
      readonly transportProfileDigest: string;
      readonly p2pBindingDigest: string;
    };

export interface E2eeChannelBinding {
  readonly protocol: typeof MOBILE_E2EE_PROTOCOL;
  readonly protocolVersion: typeof MOBILE_E2EE_PROTOCOL_VERSION;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly capabilitySetDigest: Uint8Array;
  readonly route: E2eeRouteBinding;
  readonly bootstrapDigest: Uint8Array;
  readonly connectionNonce: Uint8Array;
}

export interface SecureChannel {
  readonly sendSequence: number;
  readonly receiveSequence: number;
  seal(payload: Uint8Array): Promise<Uint8Array>;
  open(frame: Uint8Array): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface MobileE2eeHandshake {
  createInitiatorMessage(): Promise<Uint8Array>;
  acceptResponderMessage(frame: Uint8Array): Promise<void>;
  finish(expectedGatewayStaticPublicKey: Uint8Array): Promise<SecureChannel>;
  abort(): Promise<void>;
}

export interface MobileE2eeFactory {
  startInitiator(input: {
    readonly keyHandle: OpaqueKeyHandle;
    readonly gatewayX25519PublicKey: Uint8Array;
    readonly binding: E2eeChannelBinding;
  }): Promise<MobileE2eeHandshake>;
}

export type E2eeAdapterErrorCode =
  | 'native_e2ee_unavailable'
  | 'invalid_binding'
  | 'handshake_failed'
  | 'identity_mismatch'
  | 'record_invalid'
  | 'session_closed';

export class E2eeAdapterError extends Error {
  readonly code: E2eeAdapterErrorCode;

  constructor(code: E2eeAdapterErrorCode) {
    super(code);
    this.name = 'E2eeAdapterError';
    this.code = code;
  }
}

export type ProtocolAdapterErrorCode =
  | 'protocol_incompatible'
  | 'protocol_auth_rejected'
  | 'authorization_revoked'
  | 'protocol_connection_lost'
  | 'protocol_failed';

export interface ProtocolAdapterErrorDetails {
  readonly protocolCode?: string;
  readonly messageKey?: string;
  readonly operationId?: string;
  readonly safeToRetrySameOperation?: boolean;
  readonly retryAfterMs?: number;
}

export class ProtocolAdapterError extends Error {
  readonly code: ProtocolAdapterErrorCode;
  readonly protocolCode?: string;
  readonly messageKey?: string;
  readonly operationId?: string;
  readonly safeToRetrySameOperation?: boolean;
  readonly retryAfterMs?: number;

  constructor(code: ProtocolAdapterErrorCode, details?: ProtocolAdapterErrorDetails) {
    super(code);
    this.name = 'ProtocolAdapterError';
    this.code = code;
    this.protocolCode = details?.protocolCode;
    this.messageKey = details?.messageKey;
    this.operationId = details?.operationId;
    this.safeToRetrySameOperation = details?.safeToRetrySameOperation;
    this.retryAfterMs = details?.retryAfterMs;
  }
}

export interface PlaintextFrameTransport {
  send(payload: Uint8Array): Promise<void>;
  onFrame(listener: (payload: Uint8Array) => void): () => void;
  onClose(listener: (event: { readonly code: string }) => void): () => void;
  close(code?: string): Promise<void>;
}

export interface MobileProtocolClientFactory {
  create(input: {
    readonly gatewayId: string;
    readonly deviceId: string;
    readonly transport: PlaintextFrameTransport;
    readonly approvedGrants: readonly string[];
    readonly platform?: 'ios' | 'android';
    readonly appVersion?: string;
    readonly onFailure?: (error: ProtocolAdapterError) => void;
  }): MobileProtocolClient;
}

export interface MobileProtocolMethodDescriptor {
  readonly name: string;
  readonly revision: number;
  readonly safety: 'read' | 'stream' | 'operation';
}

export interface MobileProtocolCapability {
  readonly id: string;
  readonly revision: number;
  readonly support: 'supported' | 'unsupported' | 'unknown';
  readonly methods: readonly MobileProtocolMethodDescriptor[];
}

export interface MobileProtocolLimits {
  readonly maxControlBytes: number;
  readonly maxSnapshotPageBytes: number;
  readonly maxBinaryFrameBytes: number;
  readonly maxInFlightRequests: number;
  readonly maxSubscriptions: number;
  readonly maxUnackedEvents: number;
  readonly maxReplayEvents: number;
  readonly maxReplayBytes: number;
}

export const OPAQUE_USER_SCOPE_PATTERN = /^usr:v1:[0-9a-f]{64}$/;

export function isOpaqueUserScope(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_USER_SCOPE_PATTERN.test(value);
}

export interface MobileProtocolStreamCursor {
  readonly streamId: string;
  readonly epoch: string;
  readonly seq: number;
}

export type MobileProtocolStreamEvent =
  | {
      readonly kind: 'snapshot';
      readonly page: unknown;
      readonly final: boolean;
      readonly cursor: MobileProtocolStreamCursor;
    }
  | {
      readonly kind: 'delta';
      readonly delta: unknown;
      readonly cursor: MobileProtocolStreamCursor;
    }
  | {
      readonly kind: 'resync-required';
      readonly reason:
        | 'epoch_changed'
        | 'cursor_expired'
        | 'cursor_ahead'
        | 'buffer_overrun'
        | 'schema_changed'
        | 'server_reset';
      readonly nextCursor?: MobileProtocolStreamCursor;
    }
  | { readonly kind: 'closed'; readonly reason: string };

export interface MobileProtocolStreamOpenInput {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly onEvent: (event: MobileProtocolStreamEvent) => void | Promise<void>;
  readonly onInvalidated?: (error: ProtocolAdapterError) => void;
}

export interface MobileProtocolSubscription {
  readonly subscriptionId: string;
  readonly topic: string;
  readonly mode: 'snapshot_first' | 'replay_then_live';
  readonly initialCursor?: MobileProtocolStreamCursor;
  readonly closed: boolean;
  ack(cursor: MobileProtocolStreamCursor): Promise<void>;
  close(): Promise<void>;
}

export interface MobileProtocolClient {
  handshake(): Promise<{
    readonly protocolVersion: number;
    readonly connectionId: string;
    readonly connectionEpoch: string;
    readonly capabilitySetDigest: string;
    readonly limits: MobileProtocolLimits;
    readonly userScope?: string;
    readonly gatewayVersion: string;
    readonly features: readonly string[];
    readonly capabilities: readonly MobileProtocolCapability[];
  }>;
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown>;
  sendBinary(payload: Uint8Array): Promise<void>;
  openStream(input: MobileProtocolStreamOpenInput): Promise<MobileProtocolSubscription>;
  close(reason: string): Promise<void>;
}

export function createUnavailableE2eeFactory(): MobileE2eeFactory {
  return {
    async startInitiator() {
      throw new E2eeAdapterError('native_e2ee_unavailable');
    },
  };
}
