export const MOBILE_PROTOCOL_VERSION = "mobile-protocol-v1" as const;
export const P2P_BINDING_VERSION = "p2p-binding-v1" as const;
export const P2P_TRANSPORT_VERSION = "p2p-transport-v1" as const;
export const P2P_SIGNALING_VERSION = "p2p-signaling-v1" as const;
export const P2P_PAYLOAD_VERSION = "p2p-payload-v1" as const;
export const P2P_TRANSPORT_PROFILE_VERSION = "p2p-transport-profile-v1" as const;
export const P2P_QUALITY_POLICY_VERSION = "p2p-quality-policy-v1" as const;
export const P2P_QUALITY_PROBE_VERSION = "p2p-quality-probe-v1" as const;
export const P2P_WIRE_VERSION = 1 as const;

export const P2P_DIGEST_ALGORITHM = "sha-256" as const;
export const P2P_DIGEST_BYTES = 32;
export const P2P_DIGEST_HEX_LENGTH = 64;

export const P2P_OUTER_LENGTH_BYTES = 4;
export const P2P_RECORD_HEADER_BYTES = 12;
export const P2P_AEAD_TAG_BYTES = 16;
export const MAX_NOISE_MESSAGE_BYTES = 65_535;
export const MAX_APPLICATION_PAYLOAD_BYTES = 65_507;
export const MAX_NOISE_OUTER_FRAME_BYTES = 65_539;
export const MAX_HANDSHAKE_FRAME_BYTES = 4_096;
export const WERIFT_ALTERNATE_MAX_NOISE_OUTER_FRAME_BYTES = 65_536;
export const WERIFT_ALTERNATE_MAX_APPLICATION_PAYLOAD_BYTES = 65_504;

export const P2P_PAYLOAD_MAGIC = Object.freeze([0x53, 0x4f, 0x56, 0x50] as const);
export const P2P_PAYLOAD_HEADER_BYTES = 68;
export const MAX_FRAGMENT_PAYLOAD_BYTES =
  MAX_APPLICATION_PAYLOAD_BYTES - P2P_PAYLOAD_HEADER_BYTES;
export const MAX_FRAGMENTS = 16;
export const MAX_LOGICAL_MESSAGE_BYTES = 512 * 1024;

export const MAX_CANDIDATES_PER_END = 32;
export const MAX_SIGNALING_ENVELOPES = 32;
export const MAX_SIGNALING_ENVELOPE_BYTES = 64 * 1024;
export const MAX_SIGNALING_TOTAL_CIPHERTEXT_BYTES = 256 * 1024;
export const MAX_WEBRTC_DESCRIPTION_BYTES = 48 * 1024;
export const TICKET_TTL_MS = 15_000;
export const MAX_CONCURRENT_ATTEMPTS = 4;
export const MAX_ACTIVE_DIRECT_SESSIONS = 8;
export const DEFAULT_LEASE_MS = 60_000;
export const MAX_LEASE_MS = 8 * 60 * 60 * 1_000;
export const MIN_PASS_WINDOWS = 3;
export const MIN_DEGRADE_WINDOWS = 3;
export const MIN_RETRY_COOLDOWN_MS = 30_000;
export const MAX_BACKOFF_MS = 5 * 60 * 1_000;
export const MAX_CONSECUTIVE_FAILURES = 6;
export const P2P_TRANSPORT_LIMITS = Object.freeze({
  maxConcurrentAttempts: MAX_CONCURRENT_ATTEMPTS,
  maxActiveDirectSessions: MAX_ACTIVE_DIRECT_SESSIONS,
});

export const P2P_DATA_CHANNEL_LABEL = "sovrel-p2p-v1" as const;
export const P2P_NOISE_CIPHER_SUITE = "Noise_IK_25519_ChaChaPoly_BLAKE2s" as const;
export const P2P_NOISE_PROTOCOL_DOMAIN = "SovrelMobileE2EE/p2p/v1\0" as const;

export const SESSION_SCOPE_DIGEST_DOMAIN = "sovrel-p2p-session-scope-v1\0" as const;
export const SIGNALING_BINDING_DIGEST_DOMAIN =
  "sovrel-p2p-signaling-binding-v1\0" as const;
export const FINAL_BINDING_DIGEST_DOMAIN = "sovrel-p2p-final-binding-v1\0" as const;
export const CANDIDATE_TICKET_DIGEST_DOMAIN =
  "sovrel-p2p-candidate-ticket-v1\0" as const;
export const OFFER_DIGEST_DOMAIN = "sovrel-p2p-offer-v1\0" as const;
export const ANSWER_DIGEST_DOMAIN = "sovrel-p2p-answer-v1\0" as const;
export const TRANSPORT_PROFILE_DIGEST_DOMAIN =
  "sovrel-p2p-transport-profile-v1\0" as const;
export const CANDIDATE_ENVELOPE_DIGEST_DOMAIN =
  "sovrel-p2p-candidate-envelope-v1\0" as const;
export const COMMIT_TOKEN_DIGEST_DOMAIN = "sovrel-p2p-commit-token-v1\0" as const;

export const P2P_ROLES = Object.freeze(["mobile", "gateway"] as const);
export const SIGNALING_MESSAGE_TYPES = Object.freeze([
  "offer",
  "answer",
  "candidate-batch",
  "end-of-candidates",
  "close",
  "confirm",
] as const);
export const CLOSE_REASONS = Object.freeze([
  "normal",
  "cancelled",
  "timeout",
  "failed",
  "policy_changed",
  "revoked",
  "replay",
  "protocol_error",
] as const);
export const CANDIDATE_TYPES = Object.freeze(["host", "srflx", "prflx"] as const);
export const CANDIDATE_COMPONENTS = Object.freeze(["rtp", "rtcp"] as const);
export const CANDIDATE_TRANSPORTS = Object.freeze(["udp", "tcp"] as const);
export const FRAGMENT_KINDS = Object.freeze(["json", "binary", "p2p-control"] as const);

export const CANDIDATE_STATES = Object.freeze([
  "not_requested",
  "gathering",
  "complete",
  "failed",
] as const);
export const ICE_STATES = Object.freeze([
  "not_started",
  "checking",
  "connected",
  "failed",
  "closed",
] as const);
export const AUTH_STATES = Object.freeze([
  "not_started",
  "handshaking",
  "authenticated",
  "failed",
] as const);
export const QUALITY_STATES = Object.freeze([
  "not_started",
  "sampling",
  "passed",
  "degraded",
  "stale",
  "failed",
] as const);
export const SWITCH_STATES = Object.freeze([
  "blocked",
  "preparing",
  "barrier",
  "committing",
  "committed",
  "rolled_back",
  "fallback_only",
] as const);
export const EFFECTIVE_PATHS = Object.freeze(["none", "relay", "direct"] as const);
export const P2P_STAGE_NAMES = Object.freeze([
  "candidate_available",
  "ice_connected",
  "authenticated",
  "quality_accepted",
  "switch_allowed",
  "direct_effective",
] as const);

export const TRANSPORT_PROFILE_KINDS = Object.freeze([
  "primary-v1",
  "werift-fallback-v1",
] as const);

export const PRIMARY_TRANSPORT_PROFILE = Object.freeze({
  version: P2P_TRANSPORT_PROFILE_VERSION,
  kind: "primary-v1",
  dataChannelLabel: P2P_DATA_CHANNEL_LABEL,
  reliable: true,
  ordered: true,
  binary: true,
  payloadVersion: P2P_PAYLOAD_VERSION,
  maxMessageSize: 262_144,
  maxNoiseOuterFrameBytes: MAX_NOISE_OUTER_FRAME_BYTES,
  maxNoiseApplicationPayloadBytes: MAX_APPLICATION_PAYLOAD_BYTES,
  maxFragmentCount: MAX_FRAGMENTS,
  maxLogicalMessageBytes: MAX_LOGICAL_MESSAGE_BYTES,
} as const);

export const WERIFT_FALLBACK_TRANSPORT_PROFILE = Object.freeze({
  version: P2P_TRANSPORT_PROFILE_VERSION,
  kind: "werift-fallback-v1",
  dataChannelLabel: P2P_DATA_CHANNEL_LABEL,
  reliable: true,
  ordered: true,
  binary: true,
  payloadVersion: P2P_PAYLOAD_VERSION,
  maxMessageSize: WERIFT_ALTERNATE_MAX_NOISE_OUTER_FRAME_BYTES,
  maxNoiseOuterFrameBytes: WERIFT_ALTERNATE_MAX_NOISE_OUTER_FRAME_BYTES,
  maxNoiseApplicationPayloadBytes: WERIFT_ALTERNATE_MAX_APPLICATION_PAYLOAD_BYTES,
  maxFragmentCount: MAX_FRAGMENTS,
  maxLogicalMessageBytes: MAX_LOGICAL_MESSAGE_BYTES,
} as const);

export type P2pRole = (typeof P2P_ROLES)[number];
export type SignalingMessageType = (typeof SIGNALING_MESSAGE_TYPES)[number];
export type CloseReason = (typeof CLOSE_REASONS)[number];
export type CandidateType = (typeof CANDIDATE_TYPES)[number];
export type CandidateComponent = (typeof CANDIDATE_COMPONENTS)[number];
export type CandidateTransport = (typeof CANDIDATE_TRANSPORTS)[number];
export type FragmentKind = (typeof FRAGMENT_KINDS)[number];
export type CandidateState = (typeof CANDIDATE_STATES)[number];
export type IceState = (typeof ICE_STATES)[number];
export type AuthState = (typeof AUTH_STATES)[number];
export type QualityState = (typeof QUALITY_STATES)[number];
export type SwitchState = (typeof SWITCH_STATES)[number];
export type EffectivePath = (typeof EFFECTIVE_PATHS)[number];
export type TransportProfileKind = (typeof TRANSPORT_PROFILE_KINDS)[number];
