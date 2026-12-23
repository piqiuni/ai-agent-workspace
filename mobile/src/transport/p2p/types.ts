import type {
  AnswerDescription,
  CandidateDescriptor,
  CloseReason,
  OfferDescription,
  P2pBindingMaterial,
  SignalingPhaseBindingMaterial,
  TransportProfile,
} from '@sovrel/p2p-transport';
import type {
  P2pNativeBindingResolution,
  P2pNativeCapabilities,
  P2pNativeModuleBridge,
  P2pNativeNetworkSnapshot,
} from './nativeCapability';

export type P2pCapabilityUnavailableReason =
  | 'expo_go'
  | 'native_module_missing'
  | 'native_module_incompatible'
  | 'webrtc_runtime_unavailable'
  | 'crypto_unavailable';

export type P2pCapabilityResult =
  | Readonly<{ available: true }>
  | Readonly<{ available: false; reason: P2pCapabilityUnavailableReason }>;

export type P2pAttemptPhase =
  | 'creating'
  | 'gathering'
  | 'awaiting_answer'
  | 'checking'
  | 'datachannel_open'
  | 'authenticated'
  | 'closing'
  | 'closed'
  | 'failed';

export type P2pDataChannelState = 'connecting' | 'open' | 'closing' | 'closed';
export type P2pCleanupState = 'not_started' | 'complete' | 'failed';
export type P2pAuthState = 'not_started' | 'handshaking' | 'authenticated';
export type P2pIceState = 'not_started' | 'checking' | 'connected' | 'failed' | 'closed';
export type P2pCandidateState = 'gathering' | 'complete' | 'failed';

export interface P2pAttemptSnapshot {
  readonly attemptId: string;
  readonly p2pSessionId: string;
  readonly phase: P2pAttemptPhase;
  readonly candidateState: P2pCandidateState;
  readonly iceState: P2pIceState;
  readonly authState: P2pAuthState;
  readonly dataChannelState: P2pDataChannelState;
  readonly cleanup: P2pCleanupState;
  readonly localCandidateCount: number;
  readonly remoteCandidateCount: number;
}

export interface P2pAttemptCloseResult {
  readonly attemptId: string;
  readonly p2pSessionId: string;
  readonly reason: CloseReason | 'app_backgrounded' | 'network_changed';
  readonly cleanup: P2pCleanupState;
}

export interface P2pAttemptCallbacks {
  readonly onStateChange?: (snapshot: P2pAttemptSnapshot) => void;
  readonly onOffer: (
    offer: OfferDescription,
    phaseBinding: SignalingPhaseBindingMaterial,
  ) => void;
  readonly onLocalCandidate?: (candidate: CandidateDescriptor, index: number) => void;
  readonly onEndOfCandidates?: (candidateCount: number) => void;
  readonly onDataChannelOpen?: () => void;
  readonly onNoiseHandshakeFrame?: (frame: Uint8Array) => void;
  readonly onNoiseFrame?: (frame: Uint8Array) => void;
  readonly onClosed?: (result: P2pAttemptCloseResult) => void;
  readonly onError?: (error: Error) => void;
}

export interface P2pAdapterStartInput {
  readonly ticket: unknown;
  readonly callbacks: P2pAttemptCallbacks;
  readonly signal?: AbortSignal;
}

export interface P2pAttemptHandle {
  readonly attemptId: string;
  readonly ticketSessionId: string;
  getSnapshot(): P2pAttemptSnapshot;
  getOffer(): OfferDescription;
  getPhaseBinding(): SignalingPhaseBindingMaterial;
  getBindingMaterial(): P2pBindingMaterial | null;
  acceptAnswer(
    answer: AnswerDescription,
    profile: TransportProfile,
  ): Promise<P2pBindingMaterial>;
  addRemoteCandidate(candidate: CandidateDescriptor): Promise<void>;
  endRemoteCandidates(candidateCount?: number): void;
  markNoiseAuthenticated(
    finalBindingDigest: P2pBindingMaterial['p2pBindingDigest'],
  ): void;
  sendNoiseHandshakeFrame(frame: Uint8Array): void;
  sendNoiseFrame(frame: Uint8Array): void;
  cancel(
    reason: 'cancelled' | 'app_backgrounded' | 'network_changed' | 'revoked' | 'policy_changed',
  ): Promise<void>;
  close(reason?: CloseReason): Promise<void>;
}

export interface P2pRtcIceCandidateInit {
  readonly candidate: string;
  readonly sdpMid: string;
  readonly sdpMLineIndex: number;
}

export interface P2pRtcSessionDescriptionInit {
  readonly type: 'offer' | 'answer';
  readonly sdp: string;
}

export interface P2pRtcIceServer {
  readonly urls: string;
}

export interface P2pRtcConfiguration {
  readonly iceServers: readonly P2pRtcIceServer[];
  readonly iceTransportPolicy: 'all';
  readonly bundlePolicy: 'max-bundle';
  readonly rtcpMuxPolicy: 'require';
  readonly iceCandidatePoolSize: 0;
}

export interface P2pRtcIceCandidate {
  readonly candidate?: string;
  readonly sdpMid?: string | null;
  readonly sdpMLineIndex?: number | null;
}

export interface P2pRtcMessageEvent {
  readonly data: unknown;
}

export interface P2pRtcIceCandidateEvent {
  readonly candidate?: P2pRtcIceCandidate | null;
}

export interface P2pRtcDataChannel {
  readonly label?: string;
  readonly ordered?: boolean;
  readonly readyState?: string;
  binaryType?: string;
  send(data: ArrayBuffer | ArrayBufferView): void;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface P2pRtcPeerConnection {
  readonly localDescription?: P2pRtcSessionDescriptionInit | null;
  readonly remoteDescription?: P2pRtcSessionDescriptionInit | null;
  readonly iceGatheringState?: string;
  readonly iceConnectionState?: string;
  readonly connectionState?: string;
  createOffer(options?: Readonly<Record<string, unknown>>): Promise<P2pRtcSessionDescriptionInit>;
  setLocalDescription(description: P2pRtcSessionDescriptionInit): Promise<void> | void;
  setRemoteDescription(description: P2pRtcSessionDescriptionInit): Promise<void> | void;
  addIceCandidate(candidate: P2pRtcIceCandidateInit): Promise<void> | void;
  createDataChannel(
    label: string,
    options: Readonly<{ ordered: true }>,
  ): P2pRtcDataChannel;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface P2pWebRtcRuntime {
  readonly name: 'react-native-webrtc';
  readonly version: '155.0.2';
  createPeerConnection(configuration: P2pRtcConfiguration): P2pRtcPeerConnection;
}

export interface P2pTimers {
  setTimeout(callback: () => void, milliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type P2pAsyncSha256 = (preimage: Uint8Array) => Promise<Uint8Array>;

export interface P2pSelfHostedStunServer {
  readonly serviceId: string;
  readonly urls: readonly string[];
}

export interface P2pWebRtcAdapterOptions {
  readonly native?: P2pNativeBindingResolution | P2pNativeModuleBridge;
  readonly runtime?: P2pWebRtcRuntime | null;
  readonly sha256?: P2pAsyncSha256 | null;
  readonly timers?: P2pTimers;
  readonly now?: () => number;
  readonly createAttemptId?: (ticketSessionId: string, sequence: number) => string;
  readonly stunServers?: readonly P2pSelfHostedStunServer[];
  readonly signalingTimeoutMs?: number;
  readonly iceTimeoutMs?: number;
  readonly noiseHandshakeTimeoutMs?: number;
}

export type {
  AnswerDescription,
  CandidateDescriptor,
  OfferDescription,
  P2pBindingMaterial,
  SignalingPhaseBindingMaterial,
  TransportProfile,
};
export type {
  P2pNativeCapabilities,
  P2pNativeModuleBridge,
  P2pNativeNetworkSnapshot,
  P2pNativeBindingResolution,
};
