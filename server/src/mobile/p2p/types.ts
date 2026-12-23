import type { ProtocolMessage, Request } from "@sovrel/mobile-contracts";
import type {
  AnswerSignalingEnvelope,
  CandidateDescriptor,
  CandidateEnvelope,
  CandidateTicket,
  CloseReason,
  FragmentKind,
  OfferSignalingEnvelope,
  P2pBindingMaterial,
  ReassembledMessage,
  SessionScope,
  Sha256Hex,
  SignalingEnvelope,
  SignalingPhaseBindingMaterial,
  TransportProfile,
} from "@sovrel/p2p-transport";

import type { MobileAuthContext } from "../protocol/types.js";

export interface GatewayP2pTimers {
  setTimeout(handler: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface GatewayP2pStunServer {
  readonly serviceId: string;
  readonly urls: readonly string[];
}

export interface GatewayP2pRtcConfig {
  readonly iceServers: readonly string[];
  readonly enableIceTcp: false;
  readonly disableAutoNegotiation: true;
  readonly forceMediaTransport: false;
  readonly iceTransportPolicy: "all";
  readonly maxMessageSize: number;
  readonly disableFingerprintVerification: false;
  readonly disableAutoGathering: false;
}

export interface GatewayP2pDataChannel {
  getLabel(): string;
  getProtocol(): string;
  isOpen(): boolean;
  maxMessageSize(): number;
  getReliability?(): GatewayP2pDataChannelReliability | null;
  sendMessageBinary(buffer: Buffer | Uint8Array): boolean;
  close(): void;
  onOpen(callback: () => void): void;
  onClosed(callback: () => void): void;
  onError(callback: (error: string) => void): void;
  onMessage(callback: (message: string | Buffer | ArrayBuffer) => void): void;
}

export interface GatewayP2pDataChannelReliability {
  readonly ordered: boolean;
  readonly reliable: boolean;
}

export interface GatewayP2pPeerConnection {
  setRemoteDescription(sdp: string, type: "offer"): void;
  setLocalDescription(type: "answer"): void;
  localDescription(): { readonly type: string; readonly sdp: string } | null;
  remoteDescription(): { readonly type: string; readonly sdp: string } | null;
  addRemoteCandidate(candidate: string, mid: string): void;
  maxMessageSize(): number;
  close(): void;
  onLocalDescription(callback: (sdp: string, type: string) => void): void;
  onLocalCandidate(callback: (candidate: string, mid: string) => void): void;
  onStateChange(callback: (state: string) => void): void;
  onIceStateChange(callback: (state: string) => void): void;
  onGatheringStateChange(callback: (state: string) => void): void;
  onDataChannel(callback: (channel: GatewayP2pDataChannel) => void): void;
}

export interface GatewayP2pRuntime {
  readonly name: "node-datachannel";
  readonly version: "0.33.7";
  createPeerConnection(
    peerName: string,
    config: GatewayP2pRtcConfig,
  ): GatewayP2pPeerConnection;
  cleanup?(): void;
}

export interface GatewayP2pRuntimeFactory {
  create(): GatewayP2pRuntime;
}

export interface GatewayP2pNoiseBinding {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly routeGeneration: number;
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
  readonly p2pSessionId: string;
  readonly capabilitySetDigest: Sha256Hex;
  readonly bootstrapDigest: Sha256Hex;
  readonly connectionNonce: Sha256Hex;
  readonly sessionScopeDigest: Sha256Hex;
  readonly offerDigest: Sha256Hex;
  readonly answerDigest: Sha256Hex;
  readonly transportProfileDigest: Sha256Hex;
  readonly p2pBindingDigest: Sha256Hex;
}

export interface GatewayP2pNoiseSession {
  seal(payload: Uint8Array): Promise<Uint8Array>;
  open(frame: Uint8Array): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface GatewayP2pNoiseHandshake {
  readInitiatorMessage(frame: Uint8Array): Promise<Uint8Array>;
  createResponderMessage(payload?: Uint8Array): Promise<Uint8Array>;
  finish(expectedDeviceX25519PublicKey: Uint8Array): Promise<{
    readonly handshakeHash: Uint8Array;
    readonly session: GatewayP2pNoiseSession;
    readonly p2pBindingDigest: Sha256Hex;
  }>;
  abort(): Promise<void>;
}

export interface GatewayP2pNoiseEngine {
  startResponder(input: {
    readonly binding: GatewayP2pNoiseBinding;
    readonly gatewayX25519PrivateKey: Uint8Array;
    readonly signal?: AbortSignal;
  }): Promise<GatewayP2pNoiseHandshake>;
  close?(): Promise<void> | void;
}

export interface GatewayP2pProtocolConnection {
  receive(input: unknown): Promise<void>;
  receiveBinary?(input: Uint8Array): Promise<void>;
  close(reason?: string): Promise<void>;
  invalidateAuthorization(): Promise<void>;
  inFlightCount(): number;
  outcomeUnknownCount(): number;
}

export interface GatewayP2pProtocolConnectionFactoryInput {
  readonly auth: MobileAuthContext;
  readonly send: (message: ProtocolMessage) => Promise<void>;
}

export type GatewayP2pRequestSafety = "read" | "stream" | "operation";

export interface GatewayP2pWriteSnapshot {
  readonly inFlightWrites: number;
  readonly outcomeUnknownWrites: number;
}

export interface GatewayP2pWriteGate {
  inspect(input: {
    readonly deviceId: string;
    readonly p2pSessionId: string;
    readonly protocolConnection: GatewayP2pProtocolConnection | null;
  }): GatewayP2pWriteSnapshot | Promise<GatewayP2pWriteSnapshot>;
  inspectSync?(input: {
    readonly deviceId: string;
    readonly p2pSessionId: string;
    readonly protocolConnection: GatewayP2pProtocolConnection | null;
  }): GatewayP2pWriteSnapshot;
}

export interface GatewayP2pWriteStatePart {
  readonly inspectable: boolean;
  readonly connections: number;
  readonly inFlightWrites: number;
}

export interface GatewayP2pLeaseState {
  readonly sessionStartedAt: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly absoluteExpiresAt: number;
}

export interface GatewayP2pAuthoritySnapshot {
  readonly auth: MobileAuthContext;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly routeGeneration: number;
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
  readonly capabilitySetDigest: Sha256Hex;
  readonly bootstrapDigest: Sha256Hex;
  readonly relayRouteId: string;
  readonly relaySessionId: string;
  readonly relayHealthy: boolean;
  readonly lease: GatewayP2pLeaseState;
  readonly expectedDeviceX25519PublicKey: Uint8Array;
}

export interface GatewayP2pAuthorizationInput {
  readonly ticket: CandidateTicket;
  readonly candidateTicketDigest: Sha256Hex;
  readonly sessionScopeDigest: Sha256Hex;
  readonly stage: "ticket" | "pre-answer" | "final";
  readonly material?: SignalingPhaseBindingMaterial | P2pBindingMaterial;
  readonly routeId: string;
  readonly connectionId: string;
}

export interface GatewayP2pSignalProjection {
  readonly authenticated: true;
  readonly role: "mobile";
  readonly connectionId: string;
  readonly routeId: string;
  readonly ticket: CandidateTicket;
  readonly candidateTicketDigest: Sha256Hex;
  readonly sessionScopeDigest: Sha256Hex;
}

export interface GatewayP2pRoutePolicy {
  readonly relayRouteId: string;
  readonly relaySessionId: string;
  readonly routeGeneration: number;
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
  readonly relayHealthy: boolean;
  readonly lease: GatewayP2pLeaseState;
}

export interface GatewayP2pRoutePolicyProvider {
  inspect(input: {
    readonly connectionId: string;
    readonly routeId: string;
    readonly gatewayId: string;
    readonly userId: string;
    readonly deviceId: string;
    readonly ticketIssuedAt?: number;
  }): GatewayP2pRoutePolicy | null | Promise<GatewayP2pRoutePolicy | null>;
}

export interface GatewayP2pProductionPolicy {
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
  readonly leaseDurationMs: number;
  readonly maxSessionDurationMs: number;
}

export interface GatewayP2pRelaySignalingContext {
  readonly routeId: string;
  readonly connectionId: string;
  readonly userId: string;
  readonly deviceId: string;
}

export interface GatewayP2pRelaySignalingHandler {
  handle(input: {
    readonly context: GatewayP2pRelaySignalingContext;
    readonly message: unknown;
    readonly send: (message: unknown) => Promise<void>;
  }): Promise<void>;
  closeConnection(connectionId: string): Promise<void> | void;
}

export interface GatewayP2pAdapterOptions {
  readonly enabled?: boolean;
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Uint8Array;
  readonly timers?: GatewayP2pTimers;
  readonly runtimeFactory?: GatewayP2pRuntimeFactory;
  readonly noiseEngine: GatewayP2pNoiseEngine;
  readonly stunServers?: readonly GatewayP2pStunServer[];
  readonly stunAllowedHosts?: readonly string[];
  readonly verifyTicket?: (
    ticket: CandidateTicket,
    canonicalBytes: Uint8Array,
  ) => boolean | Promise<boolean>;
  readonly authorize: (
    input: GatewayP2pAuthorizationInput,
  ) => GatewayP2pAuthoritySnapshot | null | Promise<GatewayP2pAuthoritySnapshot | null>;
  readonly createProtocolConnection: (
    input: GatewayP2pProtocolConnectionFactoryInput,
  ) => GatewayP2pProtocolConnection;
  readonly classifyRequest?: (
    auth: MobileAuthContext,
    method: string,
  ) => GatewayP2pRequestSafety | null;
  readonly gatewayX25519PrivateKey: () => Uint8Array;
  readonly writeGate?: GatewayP2pWriteGate;
  readonly allowStagedRequest?: (auth: MobileAuthContext, request: Request) => boolean;
}

export interface GatewayP2pRuntimeConfiguration {
  readonly enabled?: boolean;
  readonly authority?: GatewayP2pRoutePolicyProvider;
  readonly productionPolicy?: GatewayP2pProductionPolicy;
  readonly noiseEngine?: GatewayP2pNoiseEngine;
  readonly runtimeFactory?: GatewayP2pRuntimeFactory;
  readonly stunServers?: readonly GatewayP2pStunServer[];
  readonly stunAllowedHosts?: readonly string[];
  readonly timers?: GatewayP2pTimers;
  readonly writeGate?: GatewayP2pWriteGate;
  readonly allowStagedRequest?: (auth: MobileAuthContext, request: Request) => boolean;
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Uint8Array;
}

export type GatewayP2pAttemptPhase =
  | "ticketed"
  | "offering"
  | "answering"
  | "checking"
  | "datachannel_open"
  | "noise_handshaking"
  | "authenticated"
  | "confirmed"
  | "closing"
  | "closed"
  | "failed";

export type GatewayP2pCandidateState =
  | "not_requested"
  | "gathering"
  | "complete"
  | "failed";

export type GatewayP2pIceState =
  | "not_started"
  | "checking"
  | "connected"
  | "failed"
  | "closed";

export type GatewayP2pAuthState =
  | "not_started"
  | "handshaking"
  | "authenticated"
  | "failed";

export type GatewayP2pDataChannelState =
  | "not_created"
  | "connecting"
  | "open"
  | "closing"
  | "closed";

export type GatewayP2pCleanupState = "not_started" | "complete" | "failed";

export interface GatewayP2pAttemptSnapshot {
  readonly v: 1;
  readonly p2pSessionId: string;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly routeGeneration: number;
  readonly grantRevision: number;
  readonly phase: GatewayP2pAttemptPhase;
  readonly candidateState: GatewayP2pCandidateState;
  readonly iceState: GatewayP2pIceState;
  readonly authState: GatewayP2pAuthState;
  readonly dataChannelState: GatewayP2pDataChannelState;
  readonly cleanupState: GatewayP2pCleanupState;
  readonly localCandidateCount: number;
  readonly remoteCandidateCount: number;
  readonly sessionScopeDigest: Sha256Hex;
  readonly signalingBindingDigest?: Sha256Hex;
  readonly p2pBindingDigest?: Sha256Hex;
  readonly confirmed: boolean;
}

export interface GatewayP2pClosedEvent {
  readonly p2pSessionId: string;
  readonly deviceId: string;
  readonly reason: CloseReason;
  readonly code: string;
  readonly cleanup: GatewayP2pCleanupState;
}

export interface GatewayP2pAttemptCallbacks {
  readonly onStateChange?: (snapshot: GatewayP2pAttemptSnapshot) => void;
  readonly onSignalingEnvelope?: (envelope: SignalingEnvelope) => Promise<void> | void;
  readonly onNoiseAuthenticated?: (input: {
    readonly p2pSessionId: string;
    readonly p2pBindingDigest: Sha256Hex;
  }) => Promise<void> | void;
  readonly onOpaqueLogicalMessage?: (message: ReassembledMessage) => Promise<void> | void;
  readonly onError?: (error: import("./errors.js").GatewayP2pError) => void;
  readonly onClosed?: (event: GatewayP2pClosedEvent) => void;
}

export interface GatewayP2pOpenAttemptInput {
  readonly projection: GatewayP2pSignalProjection;
  readonly callbacks?: GatewayP2pAttemptCallbacks;
}

export interface GatewayP2pConfirmResult {
  readonly p2pSessionId: string;
  readonly connectionEpoch: number;
  readonly p2pBindingDigest: Sha256Hex;
  readonly writeFenceGeneration?: number;
}

export interface GatewayP2pAttemptContext {
  readonly runtime: GatewayP2pRuntime;
  readonly noiseEngine: GatewayP2pNoiseEngine;
  readonly now: () => number;
  readonly randomBytes: (size: number) => Uint8Array;
  readonly timers: GatewayP2pTimers;
  readonly stunServers?: readonly GatewayP2pStunServer[];
  readonly stunAllowedHosts?: readonly string[];
  readonly writeGate?: GatewayP2pWriteGate;
  readonly allowStagedRequest?: (auth: MobileAuthContext, request: Request) => boolean;
  readonly gatewayX25519PrivateKey: () => Uint8Array;
  readonly authorize: (
    input: GatewayP2pAuthorizationInput,
  ) => Promise<GatewayP2pAuthoritySnapshot | null>;
  readonly createProtocolConnection: (
    input: GatewayP2pProtocolConnectionFactoryInput,
  ) => GatewayP2pProtocolConnection;
  readonly classifyRequest?: (
    auth: MobileAuthContext,
    method: string,
  ) => GatewayP2pRequestSafety | null;
  readonly reserveActive: (
    attempt: import("./attempt.js").GatewayP2pAttempt,
  ) => Promise<void> | void;
  readonly release: (attempt: import("./attempt.js").GatewayP2pAttempt) => void;
  readonly onCleanupFailed: (
    attempt: import("./attempt.js").GatewayP2pAttempt,
    error: import("./errors.js").GatewayP2pError,
  ) => void;
}

export interface GatewayP2pAttemptInitialize {
  readonly ticket: CandidateTicket;
  readonly projection: GatewayP2pSignalProjection;
  readonly scope: {
    readonly candidateTicketDigest: Sha256Hex;
    readonly sessionScope: SessionScope;
    readonly sessionScopeDigest: Sha256Hex;
  };
  readonly initialAuthority: GatewayP2pAuthoritySnapshot;
  readonly callbacks?: GatewayP2pAttemptCallbacks;
}

export interface GatewayP2pAttemptHandle {
  readonly p2pSessionId: string;
  readonly p2pBindingDigest: Sha256Hex;
  getSnapshot(): GatewayP2pAttemptSnapshot;
  getBindingMaterial(): P2pBindingMaterial;
  getLeaseState(): GatewayP2pLeaseState | null;
  acceptOffer(envelope: OfferSignalingEnvelope | unknown): Promise<AnswerSignalingEnvelope>;
  acceptCandidateBatch(envelope: unknown): Promise<void>;
  acceptEndOfCandidates(envelope: unknown): Promise<void>;
  acceptClose(envelope: unknown): Promise<void>;
  acceptConfirm(
    envelope: unknown,
    options?: {
      readonly writeFenceGeneration?: number;
      readonly expectedCommitTokenDigest?: Sha256Hex;
    },
  ): Promise<GatewayP2pConfirmResult>;
  drainLocalSignaling(): readonly SignalingEnvelope[];
  getWriteSafety(): Promise<GatewayP2pWriteSnapshot>;
  inspectWriteState(): GatewayP2pWriteStatePart;
  renewAuthorization(): Promise<void>;
  cancel(reason?: CloseReason): Promise<void>;
  close(reason?: CloseReason): Promise<void>;
}

export interface GatewayP2pAdapterStats {
  readonly attempts: number;
  readonly activeSessions: number;
  readonly cleanupBlocked: boolean;
  readonly runtimeLoaded: boolean;
}

export type {
  AnswerSignalingEnvelope,
  CandidateDescriptor,
  CandidateEnvelope,
  CandidateTicket,
  CloseReason,
  FragmentKind,
  P2pBindingMaterial,
  SignalingEnvelope,
  SignalingPhaseBindingMaterial,
  TransportProfile,
};

