import { timingSafeEqual } from "node:crypto";
import { isValidRelayRouteId } from "../protocol.js";
import {
  P2P_SIGNALING_MAX_CANDIDATES_PER_ROLE,
  P2P_SIGNALING_MAX_ENVELOPE_BYTES,
  P2P_SIGNALING_MAX_ENVELOPES,
  P2P_SIGNALING_SESSION_TTL_MS,
  P2P_SIGNALING_VERSION,
  type P2PRole,
} from "./constants.js";
import { deriveSessionScopeDigest } from "./digestEncoding.js";

const SHA256_HEX = /^[a-f0-9]{64}$/;
const ZERO_SHA256_HEX = /^0{64}$/;
export const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const EXTENSION_KEY =
  /^[a-z][a-z0-9-]{0,31}(?:\.[a-z][a-z0-9-]{0,31}){1,3}$/;
export const ICE_UFRAG = /^[A-Za-z0-9+/]{4,64}$/;
export const ICE_PASSWORD = /^[A-Za-z0-9+/]{16,64}$/;
export const DTLS_FINGERPRINT = /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/;
export const FOUNDATION = /^[A-Za-z0-9+/]{1,32}$/;
export const CANDIDATE_ADDRESS = /^[A-Za-z0-9.:[\]_-]{1,253}$/;
export const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;
export const CLOSE_REASONS = new Set([
  "normal",
  "cancelled",
  "timeout",
  "failed",
  "policy_changed",
  "revoked",
  "replay",
  "protocol_error",
]);
export const SENSITIVE_EXTENSION =
  /password|passwd|secret|privatekey|apikey|authorization|cookie|bearer|credential|rootseed|sessionkey|prompt|payload|filedata|filecontent|messagebody|ssn/i;

export type P2PSignalingErrorCode =
  | "invalid_request"
  | "invalid_envelope"
  | "invalid_digest"
  | "invalid_stage"
  | "role_swap"
  | "digest_mismatch"
  | "ticket_expired"
  | "session_expired"
  | "not_found"
  | "forbidden"
  | "replay"
  | "tamper"
  | "out_of_order"
  | "duplicate_confirmation"
  | "confirmation_out_of_order"
  | "limit_exceeded"
  | "rate_limited"
  | "retry_limit"
  | "retry_cooldown"
  | "revoked"
  | "stale_binding"
  | "unsupported_profile"
  | "session_closed"
  | "payload_too_large"
  | "unavailable";

export class P2PSignalingError extends Error {
  readonly code: P2PSignalingErrorCode;
  readonly retryAfterMs: number | null;

  constructor(code: P2PSignalingErrorCode, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = "P2PSignalingError";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface P2PSignalingSessionBinding {
  readonly version: typeof P2P_SIGNALING_VERSION;
  readonly routeId: string;
  readonly p2pSessionId: string;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly routeGeneration: number;
  readonly capabilitySetDigest: string;
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
  readonly bootstrapDigest: string;
  readonly candidateTicketDigest: string;
  readonly connectionNonce: string;
  readonly sessionScopeDigest: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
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
  readonly component: "rtp" | "rtcp";
  readonly transport: "udp" | "tcp";
  readonly address: string;
  readonly port: number;
  readonly priority: number;
  readonly type: "host" | "srflx" | "prflx";
  readonly relatedAddress?: string;
  readonly relatedPort?: number;
}

export interface CandidateEnvelope {
  readonly v: typeof P2P_SIGNALING_VERSION;
  readonly p2pSessionId: string;
  readonly senderRole: P2PRole;
  readonly sessionScopeDigest: string;
  readonly signalingBindingDigest: string;
  readonly p2pBindingDigest?: string;
  readonly candidateIndex: number;
  readonly candidate: CandidateDescriptor;
  readonly candidateDigest: string;
  readonly extensions?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface EnvelopeBase {
  readonly v: typeof P2P_SIGNALING_VERSION;
  readonly p2pSessionId: string;
  readonly senderRole: P2PRole;
  readonly seq: number;
  readonly nonce: string;
  readonly sentAt: number;
  readonly expiresAt: number;
  readonly sessionScopeDigest: string;
  readonly signalingBindingDigest: string;
  readonly extensions?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface OfferSignalingEnvelope extends EnvelopeBase {
  readonly type: "offer";
  readonly offerDigest: string;
  readonly webrtcDescription: OfferDescription;
}

export interface AnswerSignalingEnvelope extends EnvelopeBase {
  readonly type: "answer";
  readonly answerDigest: string;
  readonly transportProfileDigest: string;
  readonly p2pBindingDigest: string;
  readonly webrtcDescription: AnswerDescription;
}

export interface CandidateBatchSignalingEnvelope extends EnvelopeBase {
  readonly type: "candidate-batch";
  readonly p2pBindingDigest?: string;
  readonly candidates: readonly CandidateEnvelope[];
}

export interface EndOfCandidatesSignalingEnvelope extends EnvelopeBase {
  readonly type: "end-of-candidates";
  readonly p2pBindingDigest?: string;
  readonly candidateCount: number;
}

export interface CloseSignalingEnvelope extends EnvelopeBase {
  readonly type: "close";
  readonly p2pBindingDigest?: string;
  readonly reason: string;
}

export interface ConfirmSignalingEnvelope extends EnvelopeBase {
  readonly type: "confirm";
  readonly p2pBindingDigest: string;
  readonly connectionEpoch: number;
  readonly commitTokenDigest: string;
}

export type P2PSignalingEnvelope =
  | OfferSignalingEnvelope
  | AnswerSignalingEnvelope
  | CandidateBatchSignalingEnvelope
  | EndOfCandidatesSignalingEnvelope
  | CloseSignalingEnvelope
  | ConfirmSignalingEnvelope;

export interface ParsedSignalingEnvelope {
  readonly envelope: P2PSignalingEnvelope;
  readonly canonicalBytes: Buffer;
  readonly envelopeDigest: string;
  readonly envelopeBytes: number;
}

const SESSION_BINDING_KEYS = [
  "version",
  "routeId",
  "p2pSessionId",
  "gatewayId",
  "deviceId",
  "gatewayKeyEpoch",
  "deviceKeyEpoch",
  "grantRevision",
  "routeGeneration",
  "capabilitySetDigest",
  "p2pPolicyRevision",
  "killGeneration",
  "bootstrapDigest",
  "candidateTicketDigest",
  "connectionNonce",
  "sessionScopeDigest",
  "issuedAt",
  "expiresAt",
] as const;

export const BASE_KEYS = [
  "v",
  "type",
  "p2pSessionId",
  "senderRole",
  "seq",
  "nonce",
  "sentAt",
  "expiresAt",
  "sessionScopeDigest",
  "signalingBindingDigest",
] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

export function isP2PRole(value: unknown): value is P2PRole {
  return value === "gateway" || value === "mobile";
}

export function assertExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  path: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new P2PSignalingError("invalid_envelope", `${path}.${key} is not allowed`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      throw new P2PSignalingError("invalid_envelope", `${path}.${key} is required`);
    }
  }
}

export function requireSafeInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum = MAX_SAFE_INT,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new P2PSignalingError("invalid_request", `${field} is outside its allowed range`);
  }
  return value;
}

export function requireDigest(value: unknown, field: string): string {
  if (!isSha256Hex(value)) {
    throw new P2PSignalingError("invalid_digest", `${field} must be lowercase SHA-256 hex`);
  }
  return value;
}

export function requireOptionalDigest(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  if (!Object.hasOwn(value, key)) return undefined;
  return requireDigest(value[key], `envelope.${key}`);
}

export function requireNonZeroDigest(value: unknown, field: string): string {
  const digest = requireDigest(value, field);
  if (ZERO_SHA256_HEX.test(digest)) {
    throw new P2PSignalingError("invalid_request", `${field} must be nonzero`);
  }
  return digest;
}

export function requireUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID_V4.test(value)) {
    throw new P2PSignalingError("invalid_request", `${field} must be lowercase UUIDv4`);
  }
  return value;
}

export function requireString(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
  pattern?: RegExp,
  allowControl = false,
): string {
  if (
    typeof value !== "string" ||
    value.length < minimum ||
    value.length > maximum ||
    (pattern && !pattern.test(value)) ||
    (!allowControl && /[\u0000-\u001f\u007f]/.test(value))
  ) {
    throw new P2PSignalingError("invalid_request", `${field} is invalid`);
  }
  return value;
}

export function parseExtensions(
  value: unknown,
  path: string,
): Readonly<Record<string, string | number | boolean | null>> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value) || Object.keys(value).length > 16) {
    throw new P2PSignalingError("invalid_envelope", `${path} must contain at most 16 fields`);
  }
  const output: Record<string, string | number | boolean | null> = {};
  for (const key of Object.keys(value).sort()) {
    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    const hasRawToken = normalizedKey.includes("token") && !normalizedKey.endsWith("tokendigest");
    if (
      !EXTENSION_KEY.test(key) ||
      hasRawToken ||
      SENSITIVE_EXTENSION.test(normalizedKey)
    ) {
      throw new P2PSignalingError("invalid_envelope", `${path}.${key} is not allowed`);
    }
    const entry = value[key];
    if (entry === null || typeof entry === "boolean") {
      output[key] = entry;
    } else if (typeof entry === "string") {
      output[key] = requireString(entry, `${path}.${key}`, 0, 256);
    } else if (typeof entry === "number" && Number.isSafeInteger(entry)) {
      output[key] = entry;
    } else {
      throw new P2PSignalingError("invalid_envelope", `${path}.${key} has an invalid value`);
    }
  }
  return Object.freeze(output);
}

function compareDigests(actual: string, expected: string): boolean {
  if (!isSha256Hex(actual) || !isSha256Hex(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

export function signalingDigestsEqual(actual: string, expected: string): boolean {
  return compareDigests(actual, expected);
}

export function validateP2PSignalingSessionBinding(input: unknown): P2PSignalingSessionBinding {
  if (!isPlainRecord(input)) {
    throw new P2PSignalingError("invalid_request", "signaling session binding must be an object");
  }
  const allowed: ReadonlySet<string> = new Set(SESSION_BINDING_KEYS);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new P2PSignalingError("invalid_request", `binding.${key} is not allowed`);
    }
  }
  for (const key of SESSION_BINDING_KEYS) {
    if (!Object.hasOwn(input, key)) {
      throw new P2PSignalingError("invalid_request", `binding.${key} is required`);
    }
  }
  if (input.version !== P2P_SIGNALING_VERSION) {
    throw new P2PSignalingError("invalid_request", "binding.version must be 1");
  }
  if (typeof input.routeId !== "string" || !isValidRelayRouteId(input.routeId)) {
    throw new P2PSignalingError("invalid_request", "binding.routeId is invalid");
  }
  if (
    typeof input.gatewayId !== "string" ||
    !OPAQUE_ID.test(input.gatewayId) ||
    typeof input.deviceId !== "string" ||
    !OPAQUE_ID.test(input.deviceId)
  ) {
    throw new P2PSignalingError("invalid_request", "binding device IDs are invalid");
  }
  const p2pSessionId = requireUuid(input.p2pSessionId, "binding.p2pSessionId");
  const connectionNonce = requireNonZeroDigest(input.connectionNonce, "binding.connectionNonce");
  const binding: P2PSignalingSessionBinding = Object.freeze({
    version: P2P_SIGNALING_VERSION,
    routeId: input.routeId,
    p2pSessionId,
    gatewayId: input.gatewayId,
    deviceId: input.deviceId,
    gatewayKeyEpoch: requireSafeInteger(input.gatewayKeyEpoch, "binding.gatewayKeyEpoch", 0),
    deviceKeyEpoch: requireSafeInteger(input.deviceKeyEpoch, "binding.deviceKeyEpoch", 0),
    grantRevision: requireSafeInteger(input.grantRevision, "binding.grantRevision", 0),
    routeGeneration: requireSafeInteger(input.routeGeneration, "binding.routeGeneration", 1),
    capabilitySetDigest: requireDigest(input.capabilitySetDigest, "binding.capabilitySetDigest"),
    p2pPolicyRevision: requireSafeInteger(input.p2pPolicyRevision, "binding.p2pPolicyRevision", 0),
    killGeneration: requireSafeInteger(input.killGeneration, "binding.killGeneration", 0),
    bootstrapDigest: requireDigest(input.bootstrapDigest, "binding.bootstrapDigest"),
    candidateTicketDigest: requireDigest(
      input.candidateTicketDigest,
      "binding.candidateTicketDigest",
    ),
    connectionNonce,
    sessionScopeDigest: requireDigest(input.sessionScopeDigest, "binding.sessionScopeDigest"),
    issuedAt: requireSafeInteger(input.issuedAt, "binding.issuedAt", 0),
    expiresAt: requireSafeInteger(input.expiresAt, "binding.expiresAt", 1),
  });
  if (
    !signalingDigestsEqual(
      deriveSessionScopeDigest(binding),
      binding.sessionScopeDigest,
    )
  ) {
    throw new P2PSignalingError(
      "digest_mismatch",
      "binding.sessionScopeDigest does not match binding fields",
    );
  }
  return binding;
}

export {
  deriveAnswerDigest,
  deriveCandidateEnvelopeDigest,
  deriveCommitTokenDigest,
  deriveFinalBindingDigest,
  deriveOfferDigest,
  deriveSessionScopeDigest,
  deriveSignalingBindingDigest,
  sha256Hex,
} from "./digestEncoding.js";
