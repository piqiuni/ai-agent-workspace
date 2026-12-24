import type {
  AuthState,
  CandidateState,
  CloseReason,
  EffectivePath,
  IceState,
  QualityPolicy,
  SwitchState,
  QualityState,
} from '@sovrel/p2p-transport';

export const P2P_STAY_ON_RELAY_REASONS = Object.freeze([
  'none',
  'direct_not_attempted',
  'checking_direct',
  'policy_unavailable',
  'policy_disabled',
  'kill_switched',
  'platform_unsupported',
  'permission_denied',
  'strict_route_preference',
  'direct_unavailable',
  'quality_not_better',
  'backoff_cooling',
  'attempt_limit_reached',
  'app_backgrounded',
  'network_changed',
  'auth_invalidated',
  'cleanup_blocked',
  'handoff_disabled',
] as const);

export type P2pStayOnRelayReason = (typeof P2P_STAY_ON_RELAY_REASONS)[number];

export const P2P_DIAGNOSTIC_EVENTS = Object.freeze([
  'relay_ready',
  'relay_lost',
  'attempt_skipped',
  'attempt_started',
  'candidate_state',
  'ice_state',
  'auth_state',
  'quality_evaluated',
  'quality_state',
  'signaling_accepted',
  'signaling_rejected',
  'backoff_scheduled',
  'backoff_exhausted',
  'backoff_reset',
  'attempt_cancelled',
  'attempt_failed',
  'attempt_closed',
  'cleanup_poisoned',
  'policy_updated',
  'policy_rejected',
  'kill_switched',
  'authority_invalidated',
  'handoff_prepare',
  'handoff_commit',
  'handoff_rollback',
  'fallback_to_relay',
] as const);

export type P2pDiagnosticEvent = (typeof P2P_DIAGNOSTIC_EVENTS)[number];

export const P2P_DIAGNOSTIC_CODES = Object.freeze([
  'none',
  'relay_ready',
  'relay_not_ready',
  'ssh_route_active',
  'strict_route_preference',
  'failure_cooldown',
  'policy_missing',
  'policy_invalid',
  'policy_expired',
  'policy_disabled',
  'policy_updated',
  'kill_switched',
  'kill_generation_stale',
  'platform_unsupported',
  'expo_go',
  'native_module_missing',
  'native_module_incompatible',
  'webrtc_runtime_unavailable',
  'crypto_unavailable',
  'noise_auth_unavailable',
  'network_observer_unavailable',
  'permission_denied',
  'udp_unavailable',
  'protocol_incompatible',
  'revoked',
  'authority_changed',
  'route_generation_changed',
  'capability_digest_changed',
  'app_backgrounded',
  'network_changed',
  'ticket_request_failed',
  'ticket_expired',
  'signaling_timeout',
  'signaling_invalid',
  'signaling_replay',
  'signaling_quota',
  'signaling_role_mismatch',
  'signaling_rejected',
  'ice_timeout',
  'ice_failed',
  'noise_timeout',
  'noise_failed',
  'quality_accepted',
  'quality_rejected',
  'quality_degraded',
  'quality_stale',
  'quality_cooldown',
  'quality_policy_mismatch',
  'handoff_disabled',
  'handoff_prepare_failed',
  'handoff_prepare_timeout',
  'handoff_commit_failed',
  'handoff_commit_timeout',
  'handoff_committed',
  'handoff_rolled_back',
  'cleanup_failed',
  'stale_attempt_ignored',
  'attempt_limit_reached',
  'backoff_scheduled',
  'attempt_cancelled',
  'unknown_error',
] as const);

export type P2pDiagnosticCode = (typeof P2P_DIAGNOSTIC_CODES)[number];

export const P2P_RTT_BUCKETS = Object.freeze([
  'lt_20ms',
  '20_50ms',
  '50_150ms',
  '150_500ms',
  'gt_500ms',
  'none',
] as const);

export type P2pRttBucket = (typeof P2P_RTT_BUCKETS)[number];

export const P2P_THROUGHPUT_BUCKETS = Object.freeze([
  'lt_256k',
  '256k_1m',
  '1m_5m',
  'gt_5m',
  'none',
] as const);

export type P2pThroughputBucket = (typeof P2P_THROUGHPUT_BUCKETS)[number];

export interface P2pDiagnosticEntry {
  readonly at: number;
  readonly event: P2pDiagnosticEvent;
  readonly candidateState: CandidateState;
  readonly iceState: IceState;
  readonly authState: AuthState;
  readonly qualityState: QualityState;
  readonly switchState: SwitchState;
  readonly effectivePath: EffectivePath;
  readonly reason: P2pStayOnRelayReason;
  readonly code: P2pDiagnosticCode;
  readonly attemptSequence: number;
  readonly rttBucket: P2pRttBucket;
  readonly throughputBucket: P2pThroughputBucket;
  readonly retryable: boolean;
}

export interface P2pPathStatusSnapshot {
  readonly candidateState: CandidateState;
  readonly iceState: IceState;
  readonly authState: AuthState;
  readonly qualityState: QualityState;
  readonly switchState: SwitchState;
  readonly effectivePath: EffectivePath;
  readonly stayOnRelayReason: P2pStayOnRelayReason;
  readonly attemptId: string | null;
  readonly consecutiveFailures: number;
  readonly backoffUntil: number | null;
  readonly policyRevision: number | null;
  readonly killGeneration: number;
  readonly routeGeneration: number | null;
  readonly relayReady: boolean;
  readonly lastUpdatedAt: number;
  readonly diagnostics: readonly P2pDiagnosticEntry[];
}

export type P2pStrictRoutePreference = 'auto' | 'ssh-only' | 'relay-only';

export interface P2pAttemptPolicyInput {
  readonly enabled: boolean;
  readonly disableScope?: 'policy' | 'local_scope';
  readonly policyRevision: number;
  readonly killGeneration: number;
  readonly issuedAt?: number;
  readonly expiresAt: number;
  readonly qualityPolicy: unknown;
  readonly allowedPlatforms?: readonly ('android' | 'ios')[];
  readonly minProtocolVersion?: number;
}

export interface ValidatedP2pAttemptPolicy {
  readonly enabled: true;
  readonly policyRevision: number;
  readonly killGeneration: number;
  readonly issuedAt?: number;
  readonly expiresAt: number;
  readonly qualityPolicy: QualityPolicy;
  readonly allowedPlatforms?: readonly ('android' | 'ios')[];
  readonly minProtocolVersion?: number;
}

export interface P2pAuthoritySnapshot {
  readonly revoked: boolean;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly routeGeneration: number;
  readonly capabilitySetDigest: string;
  readonly relayHealthy: boolean;
}

export interface P2pRelayContext {
  readonly routeKind: 'relay' | 'ssh';
  readonly strictRoutePreference?: P2pStrictRoutePreference;
  readonly failureCooldownActive?: boolean;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly routeGeneration: number;
  readonly capabilitySetDigest: string;
  readonly protocolVersion?: number;
  readonly platform?: 'android' | 'ios';
  readonly revoked?: boolean;
  readonly relayHealthy?: boolean;
  readonly connectionEpoch?: string | null;
}

export interface P2pPathTimers {
  setTimeout(callback: () => void, milliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface P2pPathTimeouts {
  readonly signalingMs: number;
  readonly iceMs: number;
  readonly noiseMs: number;
  readonly handoffPrepareMs: number;
  readonly handoffCommitMs: number;
}

export type P2pCapabilityUnavailableCode =
  | 'platform_unsupported'
  | 'permission_denied'
  | 'udp_unavailable'
  | 'expo_go'
  | 'native_module_missing'
  | 'native_module_incompatible'
  | 'webrtc_runtime_unavailable'
  | 'crypto_unavailable'
  | 'noise_auth_unavailable'
  | 'network_observer_unavailable';

export type P2pCapabilityCheckResult =
  | Readonly<{ available: true }>
  | Readonly<{ available: false; reason: P2pCapabilityUnavailableCode }>;

export type P2pAttemptCancelReason =
  | 'cancelled'
  | 'app_backgrounded'
  | 'network_changed'
  | 'revoked'
  | 'policy_changed';

export interface P2pAttemptCleanupResult {
  readonly cleanupFailed?: boolean;
}

export interface P2pAttemptHandleContract {
  readonly attemptId: string;
  readonly ticketSessionId?: string;
  cancel(reason: P2pAttemptCancelReason): Promise<P2pAttemptCleanupResult | void>;
  close(reason?: CloseReason): Promise<P2pAttemptCleanupResult | void>;
}

export interface P2pTicketRequestInput {
  readonly attemptId: string;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly routeGeneration: number;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly capabilitySetDigest: string;
  readonly policyRevision: number;
  readonly killGeneration: number;
}

export interface P2pStartAttemptCallbacks {
  readonly onCandidateState: (attemptId: string, state: CandidateState) => void;
  readonly onIceState: (attemptId: string, state: IceState) => void;
  readonly onAuthState: (
    attemptId: string,
    state: AuthState,
    meta?: Readonly<{ p2pBindingDigest?: string; leaseValid?: boolean }>,
  ) => void;
  readonly onQualityPair: (
    attemptId: string,
    input: Readonly<{ relay: unknown; direct: unknown; now?: number }>,
  ) => void;
  readonly onError: (
    attemptId: string,
    input: Readonly<{
      code: P2pDiagnosticCode;
      retryable: boolean;
      reason?: P2pStayOnRelayReason;
    }>,
  ) => void;
  readonly onClosed: (
    attemptId: string,
    input: Readonly<{
      cleanup: 'complete' | 'failed';
      reason?: CloseReason | 'app_backgrounded' | 'network_changed';
    }>,
  ) => void;
}

export interface P2pStartAttemptInput {
  readonly attemptId: string;
  readonly ticket: unknown;
  readonly signal: AbortSignal;
  readonly callbacks: P2pStartAttemptCallbacks;
}

export interface P2pDiagnosticsSink {
  record(input: unknown): P2pDiagnosticEntry | null;
  snapshot(): readonly P2pDiagnosticEntry[];
  clear(): void;
}

export interface P2pHandoffPrepareInput {
  readonly attemptId: string;
  readonly p2pSessionId: string;
  readonly routeGeneration: number;
  readonly p2pBindingDigest: string;
  readonly relayConnectionEpoch: string | null;
  readonly signal: AbortSignal;
}

export type P2pHandoffPrepareResult =
  | Readonly<{ ok: true; connectionEpoch: string; prepareToken: string }>
  | Readonly<{ ok: false; reason: P2pStayOnRelayReason; code?: P2pDiagnosticCode }>;

export interface P2pHandoffCommitInput {
  readonly attemptId: string;
  readonly p2pSessionId: string;
  readonly routeGeneration: number;
  readonly p2pBindingDigest: string;
  readonly connectionEpoch: string;
  readonly prepareToken: string;
  readonly signal: AbortSignal;
}

export type P2pHandoffCommitResult =
  | Readonly<{ ok: true; connectionEpoch: string }>
  | Readonly<{
      ok: false;
      reason: P2pStayOnRelayReason;
      rolledBack: boolean;
      code?: P2pDiagnosticCode;
    }>;

export interface P2pHandoffRollbackInput {
  readonly attemptId: string;
  readonly p2pSessionId: string;
  readonly routeGeneration: number;
  readonly reason: P2pStayOnRelayReason;
  readonly prepareToken?: string;
}

export interface P2pHandoffFallbackInput {
  readonly attemptId: string | null;
  readonly p2pSessionId: string | null;
  readonly routeGeneration: number | null;
  readonly reason: P2pStayOnRelayReason;
  readonly code: P2pDiagnosticCode;
}

export interface P2pHandoffCoordinator {
  readonly enabled: boolean;
  prepare(input: P2pHandoffPrepareInput): Promise<P2pHandoffPrepareResult>;
  commit(input: P2pHandoffCommitInput): Promise<P2pHandoffCommitResult>;
  rollback(input: P2pHandoffRollbackInput): Promise<void>;
  fallbackToRelay(input: P2pHandoffFallbackInput): Promise<void>;
}

export interface P2pPathControllerOptions {
  readonly timers?: P2pPathTimers;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly checkCapability?: () => Promise<P2pCapabilityCheckResult>;
  readonly requestTicket?: (
    input: P2pTicketRequestInput,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly startAttempt?: (input: P2pStartAttemptInput) => Promise<P2pAttemptHandleContract>;
  readonly handoffCoordinator?: P2pHandoffCoordinator;
  readonly diagnostics?: P2pDiagnosticsSink;
  readonly maxDiagnostics?: number;
  readonly onStateChange?: (snapshot: P2pPathStatusSnapshot) => void;
  readonly timeouts?: Partial<P2pPathTimeouts>;
  readonly retryBaseMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxConsecutiveFailures?: number;
  readonly policy?: P2pAttemptPolicyInput | null;
}

export const INITIAL_P2P_PATH_STATUS: P2pPathStatusSnapshot = Object.freeze({
  candidateState: 'not_requested',
  iceState: 'not_started',
  authState: 'not_started',
  qualityState: 'not_started',
  switchState: 'blocked',
  effectivePath: 'none',
  stayOnRelayReason: 'direct_not_attempted',
  attemptId: null,
  consecutiveFailures: 0,
  backoffUntil: null,
  policyRevision: null,
  killGeneration: 0,
  routeGeneration: null,
  relayReady: false,
  lastUpdatedAt: 0,
  diagnostics: Object.freeze([]),
});

export const DEFAULT_P2P_PATH_TIMEOUTS: P2pPathTimeouts = Object.freeze({
  signalingMs: 15_000,
  iceMs: 15_000,
  noiseMs: 5_000,
  handoffPrepareMs: 5_000,
  handoffCommitMs: 5_000,
});
export const DEFAULT_P2P_RETRY_BASE_MS = 10_000;
export const DEFAULT_P2P_MAX_BACKOFF_MS = 300_000;
export const DEFAULT_P2P_MAX_CONSECUTIVE_FAILURES = 6;

export const NON_RETRYABLE_P2P_CODES: ReadonlySet<P2pDiagnosticCode> = new Set<P2pDiagnosticCode>([
  'revoked', 'policy_disabled', 'policy_missing', 'policy_invalid', 'policy_expired',
  'protocol_incompatible', 'platform_unsupported', 'expo_go', 'native_module_missing',
  'native_module_incompatible', 'webrtc_runtime_unavailable', 'crypto_unavailable',
  'noise_auth_unavailable', 'network_observer_unavailable', 'permission_denied',
  'udp_unavailable', 'cleanup_failed', 'kill_switched', 'kill_generation_stale',
  'handoff_disabled',
]);

export const NON_RETRYABLE_P2P_REASONS: ReadonlySet<P2pStayOnRelayReason> =
  new Set<P2pStayOnRelayReason>([
    'policy_disabled', 'policy_unavailable', 'kill_switched', 'platform_unsupported',
    'permission_denied', 'strict_route_preference', 'cleanup_blocked', 'handoff_disabled',
  ]);
