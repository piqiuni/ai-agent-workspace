export interface ProtocolLimits {
  readonly maxControlBytes: number;
  readonly maxSnapshotPageBytes: number;
  readonly maxBinaryFrameBytes: number;
  readonly maxInFlightRequests: number;
  readonly maxSubscriptions: number;
  readonly maxUnackedEvents: number;
  readonly maxReplayEvents: number;
  readonly maxReplayBytes: number;
}

export const DEFAULT_PROTOCOL_LIMITS: Readonly<ProtocolLimits> = Object.freeze({
  maxControlBytes: 64 * 1024,
  maxSnapshotPageBytes: 256 * 1024,
  maxBinaryFrameBytes: 512 * 1024,
  maxInFlightRequests: 32,
  maxSubscriptions: 16,
  maxUnackedEvents: 128,
  maxReplayEvents: 200,
  maxReplayBytes: 4 * 1024 * 1024,
});

export const HARD_PROTOCOL_LIMITS: Readonly<ProtocolLimits> = Object.freeze({
  ...DEFAULT_PROTOCOL_LIMITS,
});

export const PROTOCOL_LIMIT_KEYS = [
  "maxControlBytes",
  "maxSnapshotPageBytes",
  "maxBinaryFrameBytes",
  "maxInFlightRequests",
  "maxSubscriptions",
  "maxUnackedEvents",
  "maxReplayEvents",
  "maxReplayBytes",
] as const satisfies readonly (keyof ProtocolLimits)[];

export const DEFAULT_MAX_JSON_DEPTH = 32;
export const DEFAULT_MAX_JSON_STRING_LENGTH = 16 * 1024;
export const MAX_ERROR_DETAIL_LENGTH = 2048;
export const MAX_UUID_LENGTH = 36;
export const MAX_ID_LENGTH = 256;
export const MAX_RESOURCE_KIND_LENGTH = 64;
export const MAX_METHOD_LENGTH = 128;
export const MAX_TOPIC_LENGTH = 128;
export const MAX_LOCALE_LENGTH = 64;
export const MAX_VERSION_STRING_LENGTH = 64;
export const MAX_DIGEST_LENGTH = 256;
