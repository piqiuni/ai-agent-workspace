import type { ProtocolErrorCode } from "./errors.js";
import type { ProtocolLimits } from "./limits.js";

export const MOBILE_PROTOCOL_VERSION = 1 as const;
export type MobileProtocolVersion = typeof MOBILE_PROTOCOL_VERSION;

export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };
export type Extensions = { [namespace: string]: JsonValue };

export type UUID = string;
export type EpochMs = number;
export type Platform = "ios" | "android";

export interface OpaqueResourceRef {
  readonly kind: string;
  readonly id: string;
}

export interface ClientIdentity {
  readonly platform: Platform;
  readonly appVersion: string;
  readonly locale?: string;
}

export interface Hello {
  readonly v: 1;
  readonly type: "hello";
  readonly clientRequestId: UUID;
  readonly protocolVersions: readonly number[];
  readonly client: ClientIdentity;
  readonly extensions?: Extensions;
}

export interface Welcome {
  readonly v: 1;
  readonly type: "welcome";
  readonly replyTo: UUID;
  readonly protocolVersion: 1;
  readonly connectionId: UUID;
  readonly connectionEpoch: string;
  readonly gatewayVersion: string;
  readonly protocolFeatures: readonly string[];
  readonly capabilitySetDigest: string;
  readonly limits: ProtocolLimits;
  readonly extensions?: Extensions;
}

export type CapabilitySupport = "supported" | "unsupported" | "unknown";
export type MethodSafety = "read" | "stream" | "operation";

export interface CapabilityMethodDescriptor {
  readonly name: string;
  readonly revision: number;
  readonly safety: MethodSafety;
}

export interface CapabilityDescriptor {
  readonly id: string;
  readonly revision: number;
  readonly support: CapabilitySupport;
  readonly methods: readonly CapabilityMethodDescriptor[];
  readonly extensions?: Extensions;
}

export interface CapabilityListPage {
  readonly capabilities: readonly CapabilityDescriptor[];
  readonly capabilitySetDigest: string;
  readonly nextPageToken?: string;
  readonly extensions?: Extensions;
}

export interface Request {
  readonly v: 1;
  readonly type: "request";
  readonly requestId: UUID;
  readonly method: string;
  readonly params: JsonObject;
  readonly operationId?: UUID;
  readonly extensions?: Extensions;
}

export interface SuccessResponse {
  readonly v: 1;
  readonly type: "response";
  readonly replyTo: UUID;
  readonly ok: true;
  readonly result: JsonValue;
  readonly extensions?: Extensions;
}

export interface ErrorResponse {
  readonly v: 1;
  readonly type: "response";
  readonly replyTo: UUID;
  readonly ok: false;
  readonly error: ProtocolError;
  readonly extensions?: Extensions;
}

export type Response = SuccessResponse | ErrorResponse;

export interface ProtocolError {
  readonly code: ProtocolErrorCode;
  readonly messageKey: string;
  readonly detail?: string;
  readonly operationId?: UUID;
  readonly resource?: OpaqueResourceRef;
  readonly safeToRetrySameOperation: boolean;
  readonly retryAfterMs?: number;
  readonly extensions?: Extensions;
}

export type OperationTerminalState =
  | "accepted"
  | "completed"
  | "rejected"
  | "outcome_unknown";

export type OperationState = "in_progress" | OperationTerminalState;

export interface OperationReceipt {
  readonly operationId: UUID;
  readonly method: string;
  readonly state: OperationState;
  readonly fingerprintMatched: boolean;
  readonly safeToResendSameOperationId: false;
  readonly resultRef?: OpaqueResourceRef;
  readonly error?: ProtocolError;
  readonly settledAt?: EpochMs;
  readonly extensions?: Extensions;
}

export interface OperationNotSeen {
  readonly operationId: UUID;
  readonly state: "not_seen";
  readonly safeToResendSameOperationId: true;
}

export type OperationLookup = OperationNotSeen | OperationReceipt;

export interface StreamCursor {
  readonly streamId: string;
  readonly epoch: string;
  readonly seq: number;
}

export type ResyncReason =
  | "epoch_changed"
  | "cursor_expired"
  | "cursor_ahead"
  | "buffer_overrun"
  | "schema_changed"
  | "server_reset";

export interface SubscribeParams {
  readonly topic: string;
  readonly target?: OpaqueResourceRef;
  readonly fromCursor?: StreamCursor;
  readonly pageLimit?: number;
}

export interface SubscribeResult {
  readonly subscriptionId: UUID;
  readonly topic: string;
  readonly mode: "snapshot_first" | "replay_then_live";
  readonly cursor?: StreamCursor;
}

export interface SnapshotStreamEvent {
  readonly kind: "snapshot";
  readonly page: JsonValue;
  readonly final: boolean;
  readonly cursor: StreamCursor;
}

export interface DeltaStreamEvent {
  readonly kind: "delta";
  readonly delta: JsonValue;
  readonly cursor: StreamCursor;
}

export interface ResyncStreamEvent {
  readonly kind: "resync_required";
  readonly reason: ResyncReason;
  readonly nextCursor?: StreamCursor;
}

export interface ClosedStreamEvent {
  readonly kind: "closed";
  readonly reason: string;
}

export type StreamEventPayload =
  | SnapshotStreamEvent
  | DeltaStreamEvent
  | ResyncStreamEvent
  | ClosedStreamEvent;

export interface StreamEvent {
  readonly v: 1;
  readonly type: "stream";
  readonly subscriptionId: UUID;
  readonly topic: string;
  readonly event: StreamEventPayload;
  readonly ackRequired: boolean;
  readonly extensions?: Extensions;
}

export interface StreamAck {
  readonly v: 1;
  readonly type: "stream.ack";
  readonly subscriptionId: UUID;
  readonly cursor: StreamCursor;
  readonly extensions?: Extensions;
}

export interface TerminalSignal {
  readonly v: 1;
  readonly type: "terminal";
  readonly reason: "authorization_revoked";
  readonly closeCode: 4012;
  readonly messageKey: "mobile.error.authorization_revoked";
  readonly safeToRetrySameOperation: false;
}

export type ProtocolMessage =
  | Hello
  | Welcome
  | Request
  | Response
  | StreamEvent
  | StreamAck
  | TerminalSignal;

export type BinaryTransferKind = "upload" | "download";

export interface BinaryTransferFrame {
  readonly transferId: UUID;
  readonly kind: BinaryTransferKind;
  readonly offset: number;
  readonly sha256: Uint8Array;
  readonly payload: Uint8Array;
}
