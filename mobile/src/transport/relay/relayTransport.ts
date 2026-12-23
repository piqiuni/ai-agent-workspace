export interface RelayAcceptedFrame {
  readonly role: 'gateway' | 'mobile';
  readonly connectionId: string;
  readonly maxFrameBytes: number;
  readonly maxQueuedBytes: number;
}

export type RelayTransportErrorCode =
  | 'transport_offline'
  | 'join_rejected'
  | 'route_not_found'
  | 'role_occupied'
  | 'counterpart_offline'
  | 'slow_consumer'
  | 'heartbeat_timeout'
  | 'capacity_exceeded'
  | 'control_unavailable'
  | 'protocol_error'
  | 'message_too_large'
  | 'join_timeout'
  | 'access_revoked';

export class RelayTransportError extends Error {
  readonly code: RelayTransportErrorCode;

  constructor(code: RelayTransportErrorCode) {
    super(code);
    this.name = 'RelayTransportError';
    this.code = code;
  }
}

export interface RelayDialInput {
  readonly origin: string;
  readonly routeId: string;
  readonly deviceId?: string;
  readonly joinTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface RelayDialer {
  dial(input: RelayDialInput): Promise<RelayChannel>;
}

export interface RelayCloseEvent {
  readonly code: number;
  readonly reason: string;
}

export interface RelayChannel {
  readonly accepted: RelayAcceptedFrame;
  send(frame: Uint8Array): Promise<void>;
  onFrame(listener: (frame: Uint8Array) => void): () => void;
  onClose(listener: (event: RelayCloseEvent) => void): () => void;
  close(code?: number, reason?: string): Promise<void>;
}

export function relayCloseCodeToError(code: number): RelayTransportErrorCode | null {
  switch (code) {
    case 4001:
      return 'join_rejected';
    case 4002:
      return 'protocol_error';
    case 4003:
      return 'route_not_found';
    case 4004:
      return 'role_occupied';
    case 4005:
      return 'counterpart_offline';
    case 4008:
      return 'slow_consumer';
    case 4009:
      return 'heartbeat_timeout';
    case 4010:
      return 'capacity_exceeded';
    case 4011:
      return 'control_unavailable';
    case 4012:
      return 'access_revoked';
    case 1009:
      return 'message_too_large';
    case 1000:
    case 1001:
    case 1011:
    case 1012:
    case 1006:
      return 'transport_offline';
    default:
      return code >= 4000 ? 'protocol_error' : 'transport_offline';
  }
}
