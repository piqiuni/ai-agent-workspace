import type { RelayPeerRole } from "../protocol.js";

export const P2P_SIGNALING_VERSION = 1 as const;
export const P2P_SIGNALING_CHANNEL = "p2p_signaling" as const;
export const P2P_SIGNALING_MAGIC = Object.freeze([0x53, 0x52, 0x50, 0x31] as const);

export const P2P_SIGNALING_HEADER_BYTES = 12;
export const P2P_SIGNALING_MAX_PAYLOAD_BYTES = 64 * 1024;
export const P2P_SIGNALING_MAX_FRAME_BYTES =
  P2P_SIGNALING_HEADER_BYTES + P2P_SIGNALING_MAX_PAYLOAD_BYTES;
export const P2P_SIGNALING_MAX_ENVELOPES = 32;
export const P2P_SIGNALING_MAX_ENVELOPE_BYTES = 64 * 1024;
export const P2P_SIGNALING_MAX_SESSION_CIPHERTEXT_BYTES = 256 * 1024;
export const P2P_SIGNALING_MAX_CANDIDATES_PER_ROLE = 32;
export const P2P_SIGNALING_SESSION_TTL_MS = 15_000;
export const P2P_SIGNALING_MAX_CONCURRENT_ATTEMPTS = 4;
export const P2P_SIGNALING_MAX_ACTIVE_SESSIONS = 8;
export const P2P_SIGNALING_OPERATION_WINDOW_MS = 15_000;
export const P2P_SIGNALING_MAX_OPERATIONS_PER_WINDOW = 32;
export const P2P_SIGNALING_MAX_FAILURES = 6;
export const P2P_SIGNALING_RETRY_BASE_MS = 10_000;
export const P2P_SIGNALING_RETRY_MAX_MS = 300_000;
export const P2P_SIGNALING_TOMBSTONE_TTL_MS = 5 * 60_000;
export const P2P_SIGNALING_MAX_TOMBSTONES = 4_096;
export const P2P_SIGNALING_MAX_RATE_KEYS = 2_048;

export const DEFAULT_P2P_SIGNALING_RELAY_LIMITS = Object.freeze({
  maxFrames: P2P_SIGNALING_MAX_ENVELOPES,
  maxBytes: P2P_SIGNALING_MAX_SESSION_CIPHERTEXT_BYTES,
  windowMs: P2P_SIGNALING_SESSION_TTL_MS,
  maxRoutes: 20_000,
});

export type P2PRole = RelayPeerRole;

export type P2PSignalingType =
  | "offer"
  | "answer"
  | "candidate-batch"
  | "end-of-candidates"
  | "close"
  | "confirm";

export const RelayP2PSignalingFrameType = {
  Envelope: 1,
  Reject: 2,
} as const;

export type RelayP2PSignalingFrameTypeValue =
  (typeof RelayP2PSignalingFrameType)[keyof typeof RelayP2PSignalingFrameType];

export const RelayP2PSignalingRejectCode = {
  InvalidFrame: 1,
  RoleMismatch: 2,
  FrameTooLarge: 3,
  QuotaExceeded: 4,
  CounterpartOffline: 5,
  ServiceUnavailable: 6,
} as const;

export type RelayP2PSignalingRejectCodeValue =
  (typeof RelayP2PSignalingRejectCode)[keyof typeof RelayP2PSignalingRejectCode];
