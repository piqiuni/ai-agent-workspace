import type { EffectivePath, Sha256Function } from '@sovrel/p2p-transport';
import type {
  P2pDiagnosticCode,
  P2pPathTimers,
  P2pStayOnRelayReason,
  P2pStrictRoutePreference,
} from './p2pPathTypes';
export {
  captureAuthorityBaseline,
  checkHandoffAuthority,
  createJournalWriteFenceLedger,
  isValidFallbackRelaySession,
  isValidOperationQueryStatus,
  isValidWriteResponseStatus,
  linkHandoffAbortSignals,
  safeNotify,
  validateStagedProtocolSession,
  validateUnknownOperationIds,
  type P2pAuthorityBaseline,
  type P2pHandoffAbortMapping,
  type P2pJournalWriteFenceLedgerOptions,
} from './p2pHandoffSupport';

export type P2pSessionRole = 'relay' | 'direct';

export type P2pSessionMode =
  | 'active'
  | 'staged_quarantined'
  | 'standby_control'
  | 'read_only_reconciliation'
  | 'closed';

export type P2pFrameRejectReason =
  | 'stale_epoch'
  | 'stale_generation'
  | 'standby_business_frame'
  | 'quarantined_business_frame'
  | 'inactive_session'
  | 'invalid_sequence'
  | 'closed_session';

export type P2pFrameDecision =
  | Readonly<{
      status: 'accepted';
      sequence: number;
      sessionRole: P2pSessionRole;
      connectionEpoch: string;
    }>
  | Readonly<{
      status: 'duplicate';
      sequence: number;
      sessionRole: P2pSessionRole;
    }>
  | Readonly<{
      status: 'resync_required';
      sessionRole: P2pSessionRole;
      expectedSequence: number;
      receivedSequence: number;
    }>
  | Readonly<{
      status: 'rejected';
      reason: P2pFrameRejectReason;
    }>;

export interface P2pInboundFrameDescriptor {
  readonly sessionId: string;
  readonly role: P2pSessionRole;
  readonly connectionEpoch: string;
  readonly routeGeneration: number;
  readonly sequence: number;
  readonly isBusinessFrame: boolean;
  readonly isControlFrame: boolean;
}

export interface P2pSessionCloseResult {
  readonly ok: boolean;
  readonly error?: unknown;
  readonly secureError?: unknown;
  readonly underlyingError?: unknown;
}

export type P2pUserWriteStatus =
  | 'submitting'
  | 'accepted'
  | 'rejected'
  | 'outcome_unknown';

export interface P2pHandoffWriteEntry {
  readonly operationId: string;
  readonly status: P2pUserWriteStatus;
  readonly path: P2pSessionRole;
  readonly connectionEpoch: string;
  readonly dispatchedAt: number;
}

export interface P2pWriteFenceLedger {
  loadUnknownOperationIds(): Promise<readonly string[]>;
  markOutcomeUnknown(operationId: string): Promise<boolean>;
  recordWriteDispatch?(entry: P2pHandoffWriteEntry): Promise<void>;
  settleWrite?(operationId: string, status: 'accepted' | 'rejected'): Promise<void>;
}

export interface P2pProtocolSessionShadowResyncResult {
  readonly cursor: string;
  readonly capabilitySetDigest: string;
}

export interface P2pProtocolSessionCommitInput {
  readonly p2pSessionId: string;
  readonly connectionEpoch: string;
  /** Positive safe integer bound into CommitTokenBinding / ConfirmSignalingEnvelope. */
  readonly commitConnectionEpoch: number;
  readonly routeGeneration: number;
  readonly p2pBindingDigest: string;
  readonly writeFenceGeneration: number;
  readonly commitTokenDigest: string;
  readonly signal: AbortSignal;
}

export interface P2pProtocolSessionCommitResult {
  readonly confirmed: boolean;
  readonly commitTokenDigest: string;
}

export interface P2pProtocolSessionWriteResult {
  readonly status: 'accepted' | 'rejected';
}

export interface P2pProtocolSessionStatusResult {
  readonly status: 'accepted' | 'rejected' | 'outcome_unknown' | 'not_found';
}

export interface P2pProtocolSessionHandle {
  readonly sessionId: string;
  readonly role: P2pSessionRole;
  /** Opaque mobile-protocol-v1 session epoch string. */
  readonly connectionEpoch: string;
  /** Positive safe integer epoch matching @sovrel/p2p-transport CommitTokenBinding. */
  readonly commitConnectionEpoch: number;
  readonly routeGeneration: number;
  readonly protocolVersion: 1;
  readonly capabilitySetDigest: string;
  readonly limits: Readonly<Record<string, number>>;
  shadowResync(input: {
    readonly cursor: string | null;
    readonly signal: AbortSignal;
  }): Promise<P2pProtocolSessionShadowResyncResult>;
  sendCommit(input: P2pProtocolSessionCommitInput): Promise<P2pProtocolSessionCommitResult>;
  sendBusinessWrite(input: {
    readonly operationId: string;
    readonly payload: Uint8Array;
    readonly signal?: AbortSignal;
  }): Promise<P2pProtocolSessionWriteResult>;
  sendOperationStatusQuery(input: {
    readonly operationId: string;
    readonly signal?: AbortSignal;
  }): Promise<P2pProtocolSessionStatusResult>;
  closeWithResult(): Promise<P2pSessionCloseResult>;
}

export interface P2pOpenStagedSessionInput {
  readonly attemptId: string;
  readonly p2pSessionId: string;
  readonly routeGeneration: number;
  readonly p2pBindingDigest: string;
  readonly relayConnectionEpoch: string;
  readonly signal: AbortSignal;
}

export interface P2pOpenFreshRelaySessionInput {
  readonly previousEpoch: string | null;
  readonly reason: 'fallback' | 'reauth';
  readonly signal: AbortSignal;
}

export interface P2pHandoffSessionFactory {
  openStagedP2pSession(input: P2pOpenStagedSessionInput): Promise<P2pProtocolSessionHandle>;
  openFreshRelaySession(input: P2pOpenFreshRelaySessionInput): Promise<P2pProtocolSessionHandle>;
}

export interface P2pHandoffAuthorityState {
  readonly relayHealthy: boolean;
  readonly routeGeneration: number;
  readonly grantRevision: number;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly capabilitySetDigest: string;
  readonly policyRevision: number;
  readonly killGeneration: number;
  readonly leaseValid: boolean;
  readonly revoked: boolean;
  readonly strictRoutePreference: P2pStrictRoutePreference;
  readonly failureCooldownActive: boolean;
}

export type P2pFallbackReason =
  | 'quality_degraded'
  | 'kill_generation'
  | 'udp_blocked'
  | 'ice_failed'
  | 'noise_failed'
  | 'network_changed'
  | 'app_backgrounded'
  | 'revoked'
  | 'lease_expired'
  | 'authority_changed'
  | 'protocol_error'
  | 'close_failed';

export type P2pHandoffPhase =
  | 'relay_active'
  | 'preparing'
  | 'barrier'
  | 'committing'
  | 'direct_active'
  | 'draining_to_relay'
  | 'rolled_back'
  | 'read_only_reconciliation'
  | 'revoked'
  | 'closed';

export type P2pHandoffAbortReason =
  | 'none'
  | 'authority_changed'
  | 'revoked'
  | 'lease_expired'
  | 'kill_generation'
  | 'strict_route_preference'
  | 'failure_cooldown'
  | 'relay_unhealthy'
  | 'cleanup_poisoned'
  | 'read_only_reconciliation'
  | 'invalid_binding'
  | 'invalid_session'
  | 'epoch_reused'
  | 'capability_mismatch'
  | 'write_in_flight'
  | 'write_outcome_unknown'
  | 'recovery_unavailable'
  | 'new_write_started'
  | 'prepare_timeout'
  | 'commit_timeout'
  | 'commit_rejected'
  | 'commit_digest_mismatch'
  | 'aborted'
  | 'close_failed'
  | 'protocol_error';

export interface P2pHandoffSnapshot {
  readonly phase: P2pHandoffPhase;
  readonly effectivePath: EffectivePath;
  readonly activeConnectionEpoch: string | null;
  readonly activeSessionId: string | null;
  readonly relayMode: P2pSessionMode;
  readonly directMode: P2pSessionMode;
  readonly writeFenceGeneration: number;
  readonly inFlightOperationIds: readonly string[];
  readonly unknownOperationIds: readonly string[];
  readonly writeStatuses: Readonly<Record<string, P2pUserWriteStatus>>;
  readonly fallbackReason: P2pFallbackReason | null;
  readonly lastAbortReason: P2pHandoffAbortReason;
  readonly cleanupPoisoned: boolean;
  readonly closeFailures: readonly P2pSessionCloseResult[];
  readonly lastCursor: string | null;
  readonly lastUpdatedAt: number;
}

export type P2pWriteDispatchResult =
  | Readonly<{
      ok: true;
      operationId: string;
      status: 'accepted' | 'rejected';
      path: P2pSessionRole;
      connectionEpoch: string;
    }>
  | Readonly<{
      ok: false;
      operationId: string;
      status: 'outcome_unknown' | 'rejected';
      reason:
        | 'already_unknown'
        | 'already_in_flight'
        | 'read_only_reconciliation'
        | 'no_active_session'
        | 'revoked'
        | 'draining'
        | 'ledger_failed'
        | 'transport_failed';
    }>;

export type P2pOperationStatusResult =
  | Readonly<{
      ok: true;
      operationId: string;
      status: 'accepted' | 'rejected' | 'outcome_unknown' | 'not_found';
      path: P2pSessionRole;
    }>
  | Readonly<{
      ok: false;
      operationId: string;
      reason: 'no_active_session' | 'revoked' | 'query_failed';
    }>;

export interface P2pSafeHandoffOptions {
  readonly initialRelaySession: P2pProtocolSessionHandle;
  readonly sessionFactory: P2pHandoffSessionFactory;
  readonly writeFenceLedger: P2pWriteFenceLedger;
  readonly getAuthority: () => P2pHandoffAuthorityState;
  readonly sha256: Sha256Function;
  readonly timers?: P2pPathTimers;
  readonly now?: () => number;
  readonly prepareTimeoutMs?: number;
  readonly commitTimeoutMs?: number;
  readonly plannedDrainTimeoutMs?: number;
  readonly fallbackResyncTimeoutMs?: number;
  readonly onSnapshot?: (snapshot: P2pHandoffSnapshot) => void;
  readonly onFallbackComplete?: (
    reason: P2pFallbackReason,
    snapshot: P2pHandoffSnapshot,
  ) => void;
}

export function mapFallbackInputToReason(input: Readonly<{
  reason: P2pStayOnRelayReason;
  code: P2pDiagnosticCode;
}>): P2pFallbackReason {
  if (input.code === 'revoked') return 'revoked';
  if (input.reason === 'kill_switched' || input.code === 'kill_switched') {
    return 'kill_generation';
  }
  if (input.code === 'quality_degraded' || input.reason === 'quality_not_better') {
    return 'quality_degraded';
  }
  if (input.reason === 'app_backgrounded' || input.code === 'app_backgrounded') {
    return 'app_backgrounded';
  }
  if (input.reason === 'network_changed' || input.code === 'network_changed') {
    return 'network_changed';
  }
  if (input.code === 'udp_unavailable') return 'udp_blocked';
  if (input.code === 'noise_failed' || input.code === 'noise_timeout') return 'noise_failed';
  if (input.code === 'cleanup_failed' || input.reason === 'cleanup_blocked') return 'close_failed';
  if (
    input.code === 'authority_changed' ||
    input.code === 'route_generation_changed' ||
    input.code === 'capability_digest_changed'
  ) {
    return 'authority_changed';
  }
  if (input.code === 'protocol_incompatible') return 'protocol_error';
  return 'ice_failed';
}

export function isPlannedFallbackReason(reason: P2pFallbackReason): boolean {
  return reason === 'quality_degraded' || reason === 'kill_generation';
}
