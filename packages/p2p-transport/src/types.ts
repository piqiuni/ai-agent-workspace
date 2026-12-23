import type {
  AuthState,
  CandidateComponent,
  CandidateState,
  CandidateTransport,
  CandidateType,
  CloseReason,
  EffectivePath,
  FragmentKind,
  IceState,
  P2pRole,
  QualityState,
  SwitchState,
  TransportProfileKind,
} from "./constants.js";

export type Sha256Hex = string;
export type ExtensionValue = string | number | boolean | null;
export type ContractExtensions = Readonly<Record<string, ExtensionValue>>;

export interface TransportProfile {
  readonly version: "p2p-transport-profile-v1";
  readonly kind: TransportProfileKind;
  readonly dataChannelLabel: "sovrel-p2p-v1";
  readonly reliable: true;
  readonly ordered: true;
  readonly binary: true;
  readonly payloadVersion: "p2p-payload-v1";
  readonly maxMessageSize: number;
  readonly maxNoiseOuterFrameBytes: number;
  readonly maxNoiseApplicationPayloadBytes: number;
  readonly maxFragmentCount: number;
  readonly maxLogicalMessageBytes: number;
}

export interface IceProfile {
  readonly id: string;
  readonly transport: "udp";
  readonly stunMode: "none" | "self-hosted";
  readonly stunServiceId?: string;
  readonly turnEnabled: false;
  readonly publicStunEnabled: false;
}

export interface P2pAttemptLimits {
  readonly maxCandidatesPerEnd: number;
  readonly maxSignalingEnvelopes: number;
  readonly maxEnvelopeBytes: number;
  readonly maxTotalCiphertextBytes: number;
  readonly maxLogicalMessageBytes: number;
  readonly maxFragments: number;
}

export interface TicketAuthContext {
  readonly authority: "gateway";
  readonly algorithm: "ed25519";
  readonly signerKeyEpoch: number;
  readonly signature: string;
}

export interface CandidateTicket {
  readonly v: 1;
  readonly bindingVersion: "p2p-binding-v1";
  readonly protocolVersion: "mobile-protocol-v1";
  readonly transportVersion: "p2p-transport-v1";
  readonly signalingVersion: "p2p-signaling-v1";
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly capabilitySetDigest: Sha256Hex;
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
  readonly routeGeneration: number;
  readonly p2pSessionId: string;
  readonly bootstrapDigest: Sha256Hex;
  readonly connectionNonce: Sha256Hex;
  readonly offererRole: "mobile";
  readonly answererRole: "gateway";
  readonly allowedIceProfiles: readonly IceProfile[];
  readonly candidatePolicy: CandidatePolicyDescription;
  readonly limits: P2pAttemptLimits;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly authContext: TicketAuthContext;
  readonly extensions?: ContractExtensions;
}

export interface SessionScope {
  readonly bindingVersion: "p2p-binding-v1";
  readonly protocolVersion: "mobile-protocol-v1";
  readonly transportVersion: "p2p-transport-v1";
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly capabilitySetDigest: Sha256Hex;
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
  readonly routeGeneration: number;
  readonly p2pSessionId: string;
  readonly candidateTicketDigest: Sha256Hex;
  readonly bootstrapDigest: Sha256Hex;
  readonly connectionNonce: Sha256Hex;
}

export interface DtlsFingerprint {
  readonly algorithm: "sha-256";
  readonly value: string;
}

export interface CandidatePolicyDescription {
  readonly gatherHost: boolean;
  readonly gatherSrflx: boolean;
  readonly gatherRelay: false;
  readonly trickle: true;
  readonly maxCandidatesPerEnd: number;
}

export interface OfferDescription {
  readonly descriptionType: "offer";
  readonly sdp: string;
  readonly iceUfrag: string;
  readonly icePassword: string;
  readonly dtlsRole: "actpass";
  readonly dtlsFingerprints: readonly DtlsFingerprint[];
  readonly candidatePolicy: CandidatePolicyDescription;
}

export interface AnswerDescription {
  readonly descriptionType: "answer";
  readonly sdp: string;
  readonly iceUfrag: string;
  readonly icePassword: string;
  readonly dtlsRole: "active" | "passive";
  readonly dtlsFingerprints: readonly DtlsFingerprint[];
  readonly candidatePolicy: CandidatePolicyDescription;
}

export interface CandidateDescriptor {
  readonly foundation: string;
  readonly component: CandidateComponent;
  readonly transport: CandidateTransport;
  readonly address: string;
  readonly port: number;
  readonly priority: number;
  readonly type: CandidateType;
  readonly relatedAddress?: string;
  readonly relatedPort?: number;
}

export interface CandidateEnvelope {
  readonly v: 1;
  readonly p2pSessionId: string;
  readonly senderRole: P2pRole;
  readonly sessionScopeDigest: Sha256Hex;
  readonly signalingBindingDigest: Sha256Hex;
  readonly p2pBindingDigest?: Sha256Hex;
  readonly candidateIndex: number;
  readonly candidate: CandidateDescriptor;
  readonly candidateDigest: Sha256Hex;
  readonly extensions?: ContractExtensions;
}

export interface SignalingEnvelopeBase {
  readonly v: 1;
  readonly p2pSessionId: string;
  readonly senderRole: P2pRole;
  readonly seq: number;
  readonly nonce: Sha256Hex;
  readonly sentAt: number;
  readonly expiresAt: number;
  readonly sessionScopeDigest: Sha256Hex;
  readonly signalingBindingDigest: Sha256Hex;
  readonly extensions?: ContractExtensions;
}

export interface OfferSignalingEnvelope extends SignalingEnvelopeBase {
  readonly type: "offer";
  readonly offerDigest: Sha256Hex;
  readonly webrtcDescription: OfferDescription;
}

export interface AnswerSignalingEnvelope extends SignalingEnvelopeBase {
  readonly type: "answer";
  readonly answerDigest: Sha256Hex;
  readonly transportProfileDigest: Sha256Hex;
  readonly p2pBindingDigest: Sha256Hex;
  readonly webrtcDescription: AnswerDescription;
}

export interface CandidateBatchSignalingEnvelope extends SignalingEnvelopeBase {
  readonly type: "candidate-batch";
  readonly p2pBindingDigest?: Sha256Hex;
  readonly candidates: readonly CandidateEnvelope[];
}

export interface EndOfCandidatesSignalingEnvelope extends SignalingEnvelopeBase {
  readonly type: "end-of-candidates";
  readonly p2pBindingDigest?: Sha256Hex;
  readonly candidateCount: number;
}

export interface CloseSignalingEnvelope extends SignalingEnvelopeBase {
  readonly type: "close";
  readonly p2pBindingDigest?: Sha256Hex;
  readonly reason: CloseReason;
}

export interface ConfirmSignalingEnvelope extends SignalingEnvelopeBase {
  readonly type: "confirm";
  readonly p2pBindingDigest: Sha256Hex;
  readonly connectionEpoch: number;
  readonly commitTokenDigest: Sha256Hex;
}

export type SignalingEnvelope =
  | OfferSignalingEnvelope
  | AnswerSignalingEnvelope
  | CandidateBatchSignalingEnvelope
  | EndOfCandidatesSignalingEnvelope
  | CloseSignalingEnvelope
  | ConfirmSignalingEnvelope;

export type RouteGenerationState = "active" | "superseded" | "revoked" | "expired";
export type RouteGenerationReason =
  | "initial"
  | "new_relay_session"
  | "gateway_restart"
  | "identity_change"
  | "grant_change"
  | "capability_change"
  | "policy_change"
  | "device_revoked"
  | "lease_expired"
  | "kill_generation"
  | "foreground_reset"
  | "network_change"
  | "explicit_reset";

export interface RouteGenerationReport {
  readonly v: 1;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly relaySessionId: string;
  readonly routeGeneration: number;
  readonly state: RouteGenerationState;
  readonly reason: RouteGenerationReason;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly capabilitySetDigest: Sha256Hex;
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly extensions?: ContractExtensions;
}

export interface SupportedProtocolVersions {
  readonly binding: readonly string[];
  readonly protocol: readonly string[];
  readonly transport: readonly string[];
  readonly signaling: readonly string[];
  readonly payload: readonly string[];
  readonly qualityPolicy: readonly string[];
}

export interface CapabilityReport {
  readonly v: 1;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly routeGeneration: number;
  readonly supportedVersions: SupportedProtocolVersions;
  readonly supportedTransportProfiles: readonly TransportProfileKind[];
  readonly capabilitySetDigest: Sha256Hex;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly extensions?: ContractExtensions;
}

export interface CapabilityNegotiation {
  readonly compatible: boolean;
  readonly relayOnly: boolean;
  readonly reason:
    | "compatible"
    | "no_common_version"
    | "no_common_transport_profile"
    | "expired"
    | "identity_mismatch";
  readonly selectedVersions?: {
    readonly binding: "p2p-binding-v1";
    readonly protocol: "mobile-protocol-v1";
    readonly transport: "p2p-transport-v1";
    readonly signaling: "p2p-signaling-v1";
    readonly payload: "p2p-payload-v1";
    readonly qualityPolicy: "p2p-quality-policy-v1";
  };
  readonly selectedTransportProfiles: readonly TransportProfileKind[];
}

export interface AuthenticationProof {
  readonly cipherSuite: "Noise_IK_25519_ChaChaPoly_BLAKE2s";
  readonly protocolDomain: "SovrelMobileE2EE/p2p/v1\0";
  readonly initiatorRole: "mobile";
  readonly responderRole: "gateway";
  readonly initiatorEphemeralKeyDigest: Sha256Hex;
  readonly responderEphemeralKeyDigest: Sha256Hex;
  readonly handshakeDigest: Sha256Hex;
}

export interface IdentityReport {
  readonly v: 1;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly routeGeneration: number;
  readonly p2pSessionId: string;
  readonly connectionNonce: Sha256Hex;
  readonly p2pBindingDigest: Sha256Hex;
  readonly authenticationProof: AuthenticationProof;
  readonly authState: "authenticated";
  readonly authenticatedAt: number;
  readonly expiresAt: number;
  readonly extensions?: ContractExtensions;
}

export interface QualityPolicy {
  readonly v: 1;
  readonly policyVersion: "p2p-quality-policy-v1";
  readonly policyRevision: number;
  readonly killGeneration: number;
  readonly minRelayValidSamples: number;
  readonly minDirectValidSamples: number;
  readonly windowDurationMs: number;
  readonly minRttImprovementBps: number;
  readonly minThroughputGainBps: number;
  readonly maxP95RegressionBps: number;
  readonly maxFailureRatioBps: number;
  readonly consecutivePassWindows: number;
  readonly consecutiveDegradeWindows: number;
  readonly retryCooldownMs: number;
  readonly extensions?: ContractExtensions;
}

export interface QualityReport {
  readonly v: 1;
  readonly policyVersion: "p2p-quality-policy-v1";
  readonly policyRevision: number;
  readonly killGeneration: number;
  readonly routeGeneration: number;
  readonly p2pSessionId: string;
  readonly p2pBindingDigest: Sha256Hex;
  readonly path: "relay" | "direct";
  readonly windowIndex: number;
  readonly comparedNetworkStateDigest: Sha256Hex;
  readonly probeVersion: "p2p-quality-probe-v1";
  readonly windowStartedAt: number;
  readonly windowEndedAt: number;
  readonly completeWindow: boolean;
  readonly validSamples: number;
  readonly failedSamples: number;
  readonly timeoutSamples: number;
  readonly rttP50Micros: number;
  readonly rttP95Micros: number;
  readonly throughputBytesPerSecond: number;
  readonly extensions?: ContractExtensions;
}

export interface QualityEvaluation {
  readonly accepted: boolean;
  readonly reason:
    | "accepted"
    | "policy_mismatch"
    | "network_mismatch"
    | "window_incomplete"
    | "window_mismatch"
    | "insufficient_samples"
    | "failure_ratio_exceeded"
    | "p95_regression"
    | "not_improved";
  readonly rttImprovementBps: number;
  readonly throughputGainBps: number;
  readonly p95RegressionBps: number;
  readonly relayFailureRatioBps: number;
  readonly directFailureRatioBps: number;
}

export interface LeaseReport {
  readonly v: 1;
  readonly p2pSessionId: string;
  readonly routeGeneration: number;
  readonly grantRevision: number;
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
  readonly p2pBindingDigest: Sha256Hex;
  readonly sessionStartedAt: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly absoluteExpiresAt: number;
  readonly extensions?: ContractExtensions;
}

export interface P2pStageEvidence {
  readonly finalBindingVerified: boolean;
  readonly qualityPolicyAccepted: boolean;
  readonly routeGenerationCurrent: boolean;
  readonly leaseValid: boolean;
  readonly policyCurrent: boolean;
  readonly relayHealthy: boolean;
  readonly noInFlightWrites: boolean;
  readonly noOutcomeUnknownWrites: boolean;
  readonly newConnectionEpochPrepared: boolean;
}

export interface P2pSessionSnapshot {
  readonly v: 1;
  readonly p2pSessionId: string;
  readonly routeGeneration: number;
  readonly sessionScopeDigest: Sha256Hex;
  readonly signalingBindingDigest?: Sha256Hex;
  readonly p2pBindingDigest?: Sha256Hex;
  readonly candidateState: CandidateState;
  readonly iceState: IceState;
  readonly authState: AuthState;
  readonly qualityState: QualityState;
  readonly switchState: SwitchState;
  readonly effectivePath: EffectivePath;
  readonly evidence: P2pStageEvidence;
  readonly updatedAt: number;
  readonly extensions?: ContractExtensions;
}

export interface P2pStageFlags {
  readonly candidateAvailable: boolean;
  readonly iceConnected: boolean;
  readonly authenticated: boolean;
  readonly qualityAccepted: boolean;
  readonly switchAllowed: boolean;
  readonly directEffective: boolean;
}

export interface FragmentHeader {
  readonly version: 1;
  readonly kind: FragmentKind;
  readonly messageSeq: number;
  readonly fragmentIndex: number;
  readonly fragmentCount: number;
  readonly logicalLength: number;
  readonly fragmentOffset: number;
  readonly logicalMessageSha256: Sha256Hex;
}

export interface EncodedFragment {
  readonly header: FragmentHeader;
  readonly bytes: Uint8Array;
  readonly fragmentPayloadLength: number;
  readonly noiseApplicationPayloadLength: number;
  readonly noiseOuterFrameLength: number;
}

export interface ReassembledMessage {
  readonly kind: FragmentKind;
  readonly messageSeq: number;
  readonly logicalMessage: Uint8Array;
  readonly logicalMessageSha256: Sha256Hex;
}

export interface NoiseOuterFrameMetadata {
  readonly outerFrameLength: number;
  readonly noiseMessageLength: number;
  readonly applicationPayloadLength: number;
}

export interface BindingMaterialCore {
  readonly candidateTicketDigest: Sha256Hex;
  readonly sessionScope: SessionScope;
  readonly sessionScopeDigest: Sha256Hex;
  readonly offerDigest: Sha256Hex;
  readonly signalingBindingDigest: Sha256Hex;
}

export interface SignalingPhaseBindingMaterial extends BindingMaterialCore {
  readonly stage: "pre-answer";
}

export interface P2pBindingMaterial extends BindingMaterialCore {
  readonly stage: "final";
  readonly answerDigest: Sha256Hex;
  readonly transportProfileDigest: Sha256Hex;
  readonly p2pBindingDigest: Sha256Hex;
}

export interface CommitTokenBinding {
  readonly p2pSessionId: string;
  readonly connectionEpoch: number;
  readonly routeGeneration: number;
  readonly p2pBindingDigest: Sha256Hex;
  readonly writeFenceGeneration: number;
}
