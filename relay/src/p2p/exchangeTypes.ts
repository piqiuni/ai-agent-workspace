import {
  P2P_SIGNALING_MAX_ACTIVE_SESSIONS,
  P2P_SIGNALING_MAX_CANDIDATES_PER_ROLE,
  P2P_SIGNALING_MAX_CONCURRENT_ATTEMPTS,
  P2P_SIGNALING_MAX_ENVELOPES,
  P2P_SIGNALING_MAX_ENVELOPE_BYTES,
  P2P_SIGNALING_MAX_FAILURES,
  P2P_SIGNALING_MAX_OPERATIONS_PER_WINDOW,
  P2P_SIGNALING_MAX_RATE_KEYS,
  P2P_SIGNALING_MAX_SESSION_CIPHERTEXT_BYTES,
  P2P_SIGNALING_MAX_TOMBSTONES,
  P2P_SIGNALING_OPERATION_WINDOW_MS,
  P2P_SIGNALING_RETRY_BASE_MS,
  P2P_SIGNALING_RETRY_MAX_MS,
  P2P_SIGNALING_SESSION_TTL_MS,
  P2P_SIGNALING_TOMBSTONE_TTL_MS,
  type P2PRole,
} from "./constants.js";
import type { P2PSignalingAuditSink } from "./audit.js";
import type { P2PSignalingAuthorizer } from "./authorization.js";
import type {
  P2PSignalingEnvelope,
  P2PSignalingSessionBinding,
} from "./envelope.js";
import type { P2PSignalingTicketProjection } from "./ticketProjection.js";

export interface P2PSignalingExchangeLimits {
  readonly sessionTtlMs: number;
  readonly maxEnvelopeBytes: number;
  readonly maxSessionCiphertextBytes: number;
  readonly maxEnvelopesPerSession: number;
  readonly maxCandidatesPerRole: number;
  readonly maxConcurrentAttempts: number;
  readonly maxActiveSessions: number;
  readonly maxOperationsPerWindow: number;
  readonly operationWindowMs: number;
  readonly maxFailures: number;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
  readonly tombstoneTtlMs: number;
  readonly maxTombstones: number;
  readonly maxRateKeys: number;
}

export const DEFAULT_P2P_SIGNALING_EXCHANGE_LIMITS: P2PSignalingExchangeLimits = Object.freeze({
  sessionTtlMs: P2P_SIGNALING_SESSION_TTL_MS,
  maxEnvelopeBytes: P2P_SIGNALING_MAX_ENVELOPE_BYTES,
  maxSessionCiphertextBytes: P2P_SIGNALING_MAX_SESSION_CIPHERTEXT_BYTES,
  maxEnvelopesPerSession: P2P_SIGNALING_MAX_ENVELOPES,
  maxCandidatesPerRole: P2P_SIGNALING_MAX_CANDIDATES_PER_ROLE,
  maxConcurrentAttempts: P2P_SIGNALING_MAX_CONCURRENT_ATTEMPTS,
  maxActiveSessions: P2P_SIGNALING_MAX_ACTIVE_SESSIONS,
  maxOperationsPerWindow: P2P_SIGNALING_MAX_OPERATIONS_PER_WINDOW,
  operationWindowMs: P2P_SIGNALING_OPERATION_WINDOW_MS,
  maxFailures: P2P_SIGNALING_MAX_FAILURES,
  retryBaseMs: P2P_SIGNALING_RETRY_BASE_MS,
  retryMaxMs: P2P_SIGNALING_RETRY_MAX_MS,
  tombstoneTtlMs: P2P_SIGNALING_TOMBSTONE_TTL_MS,
  maxTombstones: P2P_SIGNALING_MAX_TOMBSTONES,
  maxRateKeys: P2P_SIGNALING_MAX_RATE_KEYS,
});

export interface P2PSignalingExchangeOptions {
  readonly now?: () => number;
  readonly authorizer: P2PSignalingAuthorizer;
  readonly limits?: Partial<P2PSignalingExchangeLimits>;
  readonly audit?: P2PSignalingAuditSink;
}

export type P2PSignalingSessionState =
  | "ticket_issued"
  | "offer_submitted"
  | "answer_submitted"
  | "confirmed"
  | "closed"
  | "expired"
  | "revoked"
  | "stale"
  | "superseded";

export type P2PSignalingRevocationReason =
  | "account_revoked"
  | "account_suspended"
  | "device_key_rotated"
  | "device_revoked"
  | "route_revoked"
  | "policy_changed";

export interface P2PSignalingSessionView {
  readonly accountId: string;
  readonly binding: P2PSignalingSessionBinding;
  readonly ticket: P2PSignalingTicketProjection;
  readonly state: P2PSignalingSessionState;
  readonly offerDigest: string | null;
  readonly signalingBindingDigest: string | null;
  readonly p2pBindingDigest: string | null;
  readonly envelopeCount: number;
  readonly ciphertextBytes: number;
  readonly confirmedThrough: Readonly<Record<P2PRole, number>>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface OpenP2PSignalingSessionResult {
  readonly created: boolean;
  readonly session: P2PSignalingSessionView;
}

export interface SubmitP2PSignalingEnvelopeResult {
  readonly accepted: true;
  readonly duplicate: boolean;
  readonly envelopeDigest: string;
  readonly state: P2PSignalingSessionState;
  readonly confirmedThrough: Readonly<Record<P2PRole, number>>;
}

export interface SubmitP2PSignalingEnvelopeOptions {
  readonly writeFenceGeneration?: number;
  readonly expectedCommitTokenDigest?: string;
}

export interface QueriedSignalingEnvelope {
  readonly envelope: P2PSignalingEnvelope;
  readonly envelopeDigest: string;
  readonly receivedAt: number;
}

export interface QueryP2PSignalingResult {
  readonly messages: readonly QueriedSignalingEnvelope[];
  readonly sessionState: P2PSignalingSessionState;
  readonly confirmedThrough: number;
  readonly expiresAt: number;
}

export interface ConfirmP2PSignalingReceiptInput {
  readonly p2pSessionId: string;
  readonly senderRole: P2PRole;
  readonly seq: number;
  readonly nonce: string;
  readonly envelopeDigest: string;
}

export interface ConfirmP2PSignalingReceiptResult {
  readonly confirmedThrough: number;
  readonly state: P2PSignalingSessionState;
}

export interface ExpireP2PSignalingResult {
  readonly expired: number;
  readonly purged: number;
  readonly tombstones: number;
}

export interface P2PSignalingExchangeStats {
  readonly sessions: number;
  readonly activeAttempts: number;
  readonly activeSessions: number;
  readonly tombstones: number;
  readonly retryStates: number;
  readonly operationLimiterKeys: number;
}

export interface StoredSignalingMessage {
  readonly seq: number;
  readonly nonce: string;
  readonly envelopeDigest: string;
  readonly type: P2PSignalingEnvelope["type"];
  readonly envelope: P2PSignalingEnvelope;
  readonly ciphertextBytes: number;
  readonly receivedAt: number;
}

export interface StoredSignalingSession {
  readonly accountId: string;
  readonly binding: P2PSignalingSessionBinding;
  readonly ticket: P2PSignalingTicketProjection;
  state: P2PSignalingSessionState;
  readonly createdAt: number;
  updatedAt: number;
  offerDigest: string | null;
  signalingBindingDigest: string | null;
  p2pBindingDigest: string | null;
  readonly messages: Record<P2PRole, StoredSignalingMessage[]>;
  readonly nonces: Set<string>;
  readonly lastSeq: Record<P2PRole, number>;
  readonly confirmedThrough: Record<P2PRole, number>;
  readonly candidates: Record<P2PRole, number>;
  readonly candidateIndexes: Record<P2PRole, Set<number>>;
  readonly confirmEnvelopes: Record<P2PRole, boolean>;
  envelopeCount: number;
  ciphertextBytes: number;
  hasAnswer: boolean;
  purgeAfter: number | null;
  revocationReason: P2PSignalingRevocationReason | null;
}

export interface RetryState {
  failures: number;
  nextRetryAt: number | null;
  updatedAt: number;
}

export interface OperationBucket {
  tokens: number;
  lastRefill: number;
  lastUsed: number;
}
