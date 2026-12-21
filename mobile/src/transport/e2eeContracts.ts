import type { OpaqueKeyHandle } from '../security/contracts';

export const MOBILE_E2EE_PROTOCOL = 'Noise_IK_25519_ChaChaPoly_BLAKE2s' as const;
export const MOBILE_E2EE_PROTOCOL_VERSION = 1 as const;
export const MOBILE_E2EE_PRELUDE_BYTES = 40;
export const MOBILE_E2EE_MAX_APPLICATION_PAYLOAD = 65_507;

export type E2eeRouteBinding =
  | { readonly kind: 'relay'; readonly routeId: string }
  | {
      readonly kind: 'ssh';
      readonly hostKeyFingerprint: string;
      readonly mobileProtocolPort: number;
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
  | 'protocol_connection_lost'
  | 'protocol_failed';

export class ProtocolAdapterError extends Error {
  readonly code: ProtocolAdapterErrorCode;

  constructor(code: ProtocolAdapterErrorCode) {
    super(code);
    this.name = 'ProtocolAdapterError';
    this.code = code;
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
  }): MobileProtocolClient;
}

export interface MobileProtocolClient {
  handshake(): Promise<{
    readonly protocolVersion: number;
    readonly gatewayVersion: string;
    readonly features: readonly string[];
    readonly capabilities: readonly {
      readonly id: string;
      readonly revision: number;
      readonly support: 'supported' | 'unsupported' | 'unknown';
      readonly methods: readonly string[];
    }[];
  }>;
  close(reason: string): Promise<void>;
}

export function createUnavailableE2eeFactory(): MobileE2eeFactory {
  return {
    async startInitiator() {
      throw new E2eeAdapterError('native_e2ee_unavailable');
    },
  };
}

export function createUnavailableProtocolClientFactory(): MobileProtocolClientFactory {
  return {
    create() {
      return {
        async handshake() {
          throw new E2eeAdapterError('native_e2ee_unavailable');
        },
        async close() {},
      };
    },
  };
}
