import { P2pTimeoutError } from './p2pHandoffContract';
import type {
  NewRecoveryJournalEntry,
  OperationRecoveryJournal,
} from '../../features/recovery/operationJournal';
import type {
  P2pFallbackReason,
  P2pHandoffAbortReason,
  P2pHandoffAuthorityState,
  P2pHandoffPhase,
  P2pHandoffSnapshot,
  P2pHandoffWriteEntry,
  P2pProtocolSessionHandle,
  P2pSessionCloseResult,
  P2pSessionMode,
  P2pSessionRole,
  P2pUserWriteStatus,
  P2pWriteDispatchResult,
  P2pWriteFenceLedger,
} from './p2pHandoffTypes';
import type {
  P2pDiagnosticCode,
  P2pHandoffPrepareInput,
  P2pStayOnRelayReason,
} from './p2pPathTypes';

const LOWERCASE_SHA256 = /^[0-9a-f]{64}$/;
const VALID_WRITE_STATUSES = new Set(['accepted', 'rejected']);
const VALID_OPERATION_STATUSES = new Set([
  'accepted',
  'rejected',
  'outcome_unknown',
  'not_found',
]);

export interface P2pAuthorityBaseline {
  readonly routeGeneration: number;
  readonly grantRevision: number;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly capabilitySetDigest: string;
  readonly policyRevision: number;
  readonly killGeneration: number;
}

export interface P2pHandoffAbortMapping {
  readonly abortReason: P2pHandoffAbortReason;
  readonly reason: P2pStayOnRelayReason;
  readonly code: P2pDiagnosticCode;
}

export interface P2pJournalWriteFenceLedgerOptions {
  readonly additionalUnknownOperationIds?: () => Promise<readonly string[]>;
  readonly buildJournalEntry?: (entry: P2pHandoffWriteEntry) => NewRecoveryJournalEntry;
  readonly settleOnResolvedWrite?: boolean;
}

export function validateUnknownOperationIds(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error('recovery_unknown_ids_invalid');
  }
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new Error('recovery_unknown_ids_invalid');
    }
    seen.add(item);
  }
  return Object.freeze([...seen].sort());
}

export function isValidWriteResponseStatus(
  value: unknown,
): value is 'accepted' | 'rejected' {
  return typeof value === 'string' && VALID_WRITE_STATUSES.has(value);
}

export function isValidOperationQueryStatus(
  value: unknown,
): value is 'accepted' | 'rejected' | 'outcome_unknown' | 'not_found' {
  return typeof value === 'string' && VALID_OPERATION_STATUSES.has(value);
}

export function safeNotify(callback: () => void): void {
  try {
    callback();
  } catch {
    // Observer errors must never roll back committed handoff/fallback state.
  }
}

export function createJournalWriteFenceLedger(
  journal: OperationRecoveryJournal,
  options: P2pJournalWriteFenceLedgerOptions = {},
): P2pWriteFenceLedger {
  const settleOnResolvedWrite = options.settleOnResolvedWrite ?? true;
  const knownUnknownIds = new Set<string>();
  const inFlightDispatched = new Set<string>();
  let hydrated = false;

  const hydrateFromJournal = async (): Promise<readonly string[]> => {
    const entries = await journal.load();
    const extraRaw = options.additionalUnknownOperationIds
      ? await options.additionalUnknownOperationIds()
      : [];
    const extra = validateUnknownOperationIds(extraRaw);
    const ids = new Set<string>();
    for (const entry of entries) {
      if (entry.state === 'outcome_unknown') {
        ids.add(entry.operationId);
        knownUnknownIds.add(entry.operationId);
        inFlightDispatched.delete(entry.operationId);
      }
    }
    for (const id of extra) {
      ids.add(id);
      knownUnknownIds.add(id);
      inFlightDispatched.delete(id);
    }
    hydrated = true;
    return Object.freeze([...ids].sort());
  };

  return Object.freeze({
    async loadUnknownOperationIds(): Promise<readonly string[]> {
      return hydrateFromJournal();
    },
    async markOutcomeUnknown(operationId: string): Promise<boolean> {
      knownUnknownIds.add(operationId);
      inFlightDispatched.delete(operationId);
      return journal.markOutcomeUnknown(operationId);
    },
    ...(options.buildJournalEntry
      ? {
          async recordWriteDispatch(entry: P2pHandoffWriteEntry): Promise<void> {
            if (knownUnknownIds.has(entry.operationId)) {
              throw new Error('write_outcome_unknown');
            }
            const alreadyTracked = inFlightDispatched.has(entry.operationId);
            inFlightDispatched.add(entry.operationId);
            try {
              const saved = await journal.begin(options.buildJournalEntry!(entry));
              if (saved.state === 'outcome_unknown') {
                knownUnknownIds.add(entry.operationId);
                inFlightDispatched.delete(entry.operationId);
                throw new Error('write_outcome_unknown');
              }
            } catch (error) {
              if (!alreadyTracked) inFlightDispatched.delete(entry.operationId);
              throw error;
            }
          },
        }
      : {}),
    async settleWrite(operationId: string): Promise<void> {
      if (knownUnknownIds.has(operationId)) return;
      if (!hydrated && !inFlightDispatched.has(operationId)) {
        await hydrateFromJournal();
        if (knownUnknownIds.has(operationId)) return;
      }
      if (!settleOnResolvedWrite) {
        inFlightDispatched.delete(operationId);
        return;
      }
      inFlightDispatched.delete(operationId);
      await journal.settle(operationId);
    },
  });
}

export function linkHandoffAbortSignals(
  external: AbortSignal,
  internal: AbortSignal,
): Readonly<{ signal: AbortSignal; dispose: () => void }> {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  if (external.aborted || internal.aborted) {
    controller.abort();
    return Object.freeze({ signal: controller.signal, dispose: () => undefined });
  }
  external.addEventListener('abort', abort, { once: true });
  internal.addEventListener('abort', abort, { once: true });
  return Object.freeze({
    signal: controller.signal,
    dispose: () => {
      external.removeEventListener('abort', abort);
      internal.removeEventListener('abort', abort);
    },
  });
}

export function captureAuthorityBaseline(
  auth: P2pHandoffAuthorityState,
): P2pAuthorityBaseline {
  return Object.freeze({
    routeGeneration: auth.routeGeneration,
    grantRevision: auth.grantRevision,
    gatewayKeyEpoch: auth.gatewayKeyEpoch,
    deviceKeyEpoch: auth.deviceKeyEpoch,
    capabilitySetDigest: auth.capabilitySetDigest,
    policyRevision: auth.policyRevision,
    killGeneration: auth.killGeneration,
  });
}

export function checkHandoffAuthority(
  auth: P2pHandoffAuthorityState,
  expectedRouteGeneration: number,
  baseline: P2pAuthorityBaseline | null,
  isCommit: boolean,
): P2pHandoffAbortMapping | null {
  const failCode: P2pDiagnosticCode = isCommit
    ? 'handoff_commit_failed'
    : 'handoff_prepare_failed';
  if (auth.revoked) {
    return { abortReason: 'revoked', reason: 'auth_invalidated', code: 'revoked' };
  }
  if (!auth.leaseValid) {
    return {
      abortReason: 'lease_expired',
      reason: 'auth_invalidated',
      code: 'authority_changed',
    };
  }
  if (auth.strictRoutePreference !== 'auto') {
    return {
      abortReason: 'strict_route_preference',
      reason: 'strict_route_preference',
      code: 'strict_route_preference',
    };
  }
  if (auth.failureCooldownActive) {
    return {
      abortReason: 'failure_cooldown',
      reason: 'backoff_cooling',
      code: 'failure_cooldown',
    };
  }
  if (!auth.relayHealthy) {
    return {
      abortReason: 'relay_unhealthy',
      reason: 'direct_not_attempted',
      code: 'relay_not_ready',
    };
  }
  if (auth.routeGeneration !== expectedRouteGeneration) {
    return {
      abortReason: 'authority_changed',
      reason: 'auth_invalidated',
      code: 'route_generation_changed',
    };
  }
  if (baseline !== null) {
    if (auth.killGeneration !== baseline.killGeneration) {
      return {
        abortReason: 'kill_generation',
        reason: 'kill_switched',
        code: 'kill_switched',
      };
    }
    if (auth.capabilitySetDigest !== baseline.capabilitySetDigest) {
      return {
        abortReason: 'capability_mismatch',
        reason: 'auth_invalidated',
        code: 'capability_digest_changed',
      };
    }
    if (
      auth.grantRevision !== baseline.grantRevision ||
      auth.gatewayKeyEpoch !== baseline.gatewayKeyEpoch ||
      auth.deviceKeyEpoch !== baseline.deviceKeyEpoch ||
      auth.policyRevision !== baseline.policyRevision
    ) {
      return {
        abortReason: 'authority_changed',
        reason: 'auth_invalidated',
        code: 'authority_changed',
      };
    }
  }
  if (!LOWERCASE_SHA256.test(auth.capabilitySetDigest)) {
    return {
      abortReason: 'capability_mismatch',
      reason: 'auth_invalidated',
      code: failCode,
    };
  }
  return null;
}

export function validateStagedProtocolSession(
  staged: P2pProtocolSessionHandle,
  expectedRouteGeneration: number,
  relayEpoch: string,
  baseline: P2pAuthorityBaseline,
  seenEpochs: ReadonlySet<string>,
  seenCommitEpochs: ReadonlySet<number>,
  hasKnownSessionId: (sessionId: string) => boolean,
): P2pHandoffAbortReason | null {
  if (
    !staged ||
    staged.role !== 'direct' ||
    staged.protocolVersion !== 1 ||
    typeof staged.sessionId !== 'string' ||
    staged.sessionId.length === 0 ||
    hasKnownSessionId(staged.sessionId) ||
    staged.routeGeneration !== expectedRouteGeneration
  ) {
    return 'invalid_session';
  }
  if (staged.capabilitySetDigest !== baseline.capabilitySetDigest) {
    return 'capability_mismatch';
  }
  if (
    typeof staged.connectionEpoch !== 'string' ||
    staged.connectionEpoch.length === 0 ||
    staged.connectionEpoch === relayEpoch ||
    seenEpochs.has(staged.connectionEpoch) ||
    !Number.isSafeInteger(staged.commitConnectionEpoch) ||
    staged.commitConnectionEpoch < 1 ||
    seenCommitEpochs.has(staged.commitConnectionEpoch)
  ) {
    return 'epoch_reused';
  }
  return null;
}

export function isValidFallbackRelaySession(
  freshRelay: P2pProtocolSessionHandle,
  seenEpochs: ReadonlySet<string>,
  hasKnownSessionId: (sessionId: string) => boolean,
): boolean {
  return (
    Boolean(freshRelay) &&
    freshRelay.role === 'relay' &&
    freshRelay.protocolVersion === 1 &&
    typeof freshRelay.sessionId === 'string' &&
    freshRelay.sessionId.length > 0 &&
    !hasKnownSessionId(freshRelay.sessionId) &&
    Number.isSafeInteger(freshRelay.routeGeneration) &&
    freshRelay.routeGeneration >= 1 &&
    typeof freshRelay.connectionEpoch === 'string' &&
    freshRelay.connectionEpoch.length > 0 &&
    !seenEpochs.has(freshRelay.connectionEpoch) &&
    LOWERCASE_SHA256.test(freshRelay.capabilitySetDigest)
  );
}

export interface PendingHandoffState {
  readonly attemptId: string;
  readonly p2pSessionId: string;
  readonly routeGeneration: number;
  readonly p2pBindingDigest: string;
  readonly prepareToken: string;
  readonly baseline: P2pAuthorityBaseline;
  readonly abortController: AbortController;
  stagedSession: P2pProtocolSessionHandle | null;
  shadowCursor: string | null;
  commitStarted: boolean;
  cancelledByWrite: boolean;
  cancelledReason: P2pHandoffAbortReason | null;
  rollbackPromise: Promise<void> | null;
}

export interface InFlightWriteState {
  readonly operationId: string;
  readonly role: P2pSessionRole;
  readonly connectionEpoch: string;
  readonly sessionId: string;
  readonly dispatchedAt: number;
  dispatchedToWire: boolean;
}

export function isClosedOrRevokedPhase(phase: P2pHandoffPhase): boolean {
  return phase === 'revoked' || phase === 'closed';
}

export function checkPreparePreconditions(input: Readonly<{
  cleanupPoisoned: boolean;
  phase: P2pHandoffPhase;
  revokePending: boolean;
  relayMode: P2pSessionMode;
  hasPending: boolean;
  pendingClosesCount: number;
  activeSession: P2pProtocolSessionHandle | null;
  prepareInput: P2pHandoffPrepareInput;
}>): P2pHandoffAbortMapping | null {
  if (input.cleanupPoisoned) return { abortReason: 'cleanup_poisoned', reason: 'cleanup_blocked', code: 'cleanup_failed' };
  if (isClosedOrRevokedPhase(input.phase) || input.revokePending) return { abortReason: 'revoked', reason: 'auth_invalidated', code: 'revoked' };
  if (input.phase === 'read_only_reconciliation' || input.relayMode === 'read_only_reconciliation') {
    return { abortReason: 'read_only_reconciliation', reason: 'direct_unavailable', code: 'handoff_prepare_failed' };
  }
  if (input.hasPending || input.pendingClosesCount > 0 || (input.phase !== 'relay_active' && input.phase !== 'rolled_back')) {
    return { abortReason: 'aborted', reason: 'direct_unavailable', code: 'handoff_prepare_failed' };
  }
  if (input.activeSession === null || input.activeSession.role !== 'relay') {
    return { abortReason: 'relay_unhealthy', reason: 'direct_not_attempted', code: 'relay_not_ready' };
  }
  if (
    input.prepareInput.relayConnectionEpoch !== null &&
    input.prepareInput.relayConnectionEpoch !== input.activeSession.connectionEpoch
  ) {
    return { abortReason: 'invalid_session', reason: 'direct_unavailable', code: 'handoff_prepare_failed' };
  }
  if (!LOWERCASE_SHA256.test(input.prepareInput.p2pBindingDigest)) {
    return { abortReason: 'invalid_binding', reason: 'auth_invalidated', code: 'handoff_prepare_failed' };
  }
  if (input.prepareInput.signal.aborted) {
    return { abortReason: 'aborted', reason: 'auth_invalidated', code: 'handoff_prepare_failed' };
  }
  return null;
}

export function checkPendingHandoffGuard(input: Readonly<{
  phase: P2pHandoffPhase;
  expectedPhase: 'preparing' | 'barrier' | 'committing';
  revokePending: boolean;
  cleanupPoisoned: boolean;
  pendingMatches: boolean;
  pending: PendingHandoffState;
  signal: AbortSignal;
  fenceMatches: boolean;
  activeSession: P2pProtocolSessionHandle | null;
  unknownCount: number;
  inFlightCount: number;
  authority: P2pHandoffAuthorityState;
  routeGeneration: number;
}>): P2pHandoffAbortMapping | null {
  const isCommit = input.expectedPhase !== 'preparing';
  const failCode: P2pDiagnosticCode = isCommit ? 'handoff_commit_failed' : 'handoff_prepare_failed';
  if (isClosedOrRevokedPhase(input.phase) || input.revokePending) {
    return { abortReason: 'revoked', reason: 'auth_invalidated', code: 'revoked' };
  }
  if (input.cleanupPoisoned) {
    return { abortReason: 'cleanup_poisoned', reason: 'cleanup_blocked', code: 'cleanup_failed' };
  }
  if (
    !input.pendingMatches ||
    input.pending.cancelledByWrite ||
    input.signal.aborted ||
    !input.fenceMatches ||
    input.phase !== input.expectedPhase
  ) {
    return {
      abortReason: input.pending.cancelledReason ?? 'aborted',
      reason: 'direct_unavailable',
      code: failCode,
    };
  }
  if (input.activeSession?.role !== 'relay') {
    return { abortReason: 'relay_unhealthy', reason: 'direct_not_attempted', code: 'relay_not_ready' };
  }
  if (input.unknownCount > 0) {
    return { abortReason: 'write_outcome_unknown', reason: 'direct_unavailable', code: failCode };
  }
  if (input.inFlightCount > 0) {
    return { abortReason: 'write_in_flight', reason: 'direct_unavailable', code: failCode };
  }
  return checkHandoffAuthority(input.authority, input.routeGeneration, input.pending.baseline, isCommit);
}

export function checkWriteEligibility(input: Readonly<{
  operationId: string;
  unknownIds: ReadonlySet<string>;
  inFlight: ReadonlyMap<string, InFlightWriteState>;
  phase: P2pHandoffPhase;
  revokePending: boolean;
  relayMode: P2pSessionMode;
}>): Extract<P2pWriteDispatchResult, { ok: false }> | null {
  if (input.unknownIds.has(input.operationId)) {
    return Object.freeze({ ok: false, operationId: input.operationId, status: 'outcome_unknown', reason: 'already_unknown' });
  }
  if (input.inFlight.has(input.operationId)) {
    return Object.freeze({ ok: false, operationId: input.operationId, status: 'rejected', reason: 'already_in_flight' });
  }
  if (isClosedOrRevokedPhase(input.phase) || input.revokePending) {
    return Object.freeze({ ok: false, operationId: input.operationId, status: 'rejected', reason: 'revoked' });
  }
  if (input.phase === 'draining_to_relay') {
    return Object.freeze({ ok: false, operationId: input.operationId, status: 'rejected', reason: 'draining' });
  }
  if (input.phase === 'read_only_reconciliation' || input.relayMode === 'read_only_reconciliation') {
    return Object.freeze({ ok: false, operationId: input.operationId, status: 'rejected', reason: 'read_only_reconciliation' });
  }
  return null;
}

export function checkWriteAuthority(
  auth: P2pHandoffAuthorityState,
  role: P2pSessionRole,
): Readonly<{ fallback: P2pFallbackReason; reason: 'revoked' | 'draining' }> | null {
  if (auth.revoked) return { fallback: 'revoked', reason: 'revoked' };
  if (role === 'direct' && !auth.leaseValid) return { fallback: 'lease_expired', reason: 'draining' };
  return null;
}

export function checkPostRecordWriteState(input: Readonly<{
  operationId: string;
  active: P2pProtocolSessionHandle;
  currentActiveSessionId: string | null;
  unknownIds: ReadonlySet<string>;
  phase: P2pHandoffPhase;
  revokePending: boolean;
  relayMode: P2pSessionMode;
  isFenced: boolean;
  authority: P2pHandoffAuthorityState;
}>): Readonly<{
  status: 'outcome_unknown' | 'rejected';
  reason: 'transport_failed' | 'revoked' | 'read_only_reconciliation' | 'draining';
  fallback?: 'revoked' | 'lease_expired';
}> | null {
  if (input.unknownIds.has(input.operationId)) return { status: 'outcome_unknown', reason: 'transport_failed' };
  if (isClosedOrRevokedPhase(input.phase) || input.revokePending || input.authority.revoked) {
    return { status: 'rejected', reason: 'revoked', fallback: 'revoked' };
  }
  if (input.phase === 'read_only_reconciliation' || input.relayMode === 'read_only_reconciliation') {
    return { status: 'rejected', reason: 'read_only_reconciliation' };
  }
  if (input.phase === 'draining_to_relay' || input.currentActiveSessionId !== input.active.sessionId || input.isFenced) {
    return { status: 'rejected', reason: 'draining' };
  }
  if (input.active.role === 'direct' && !input.authority.leaseValid) {
    return { status: 'rejected', reason: 'draining', fallback: 'lease_expired' };
  }
  return null;
}

export function classifyHandoffError(
  revokeOrClosed: boolean,
  pending: PendingHandoffState,
  error: unknown,
  signal: AbortSignal,
  timeoutReason: 'prepare_timeout' | 'commit_timeout',
): P2pHandoffAbortReason {
  if (revokeOrClosed) return 'revoked';
  if (pending.cancelledReason !== null) return pending.cancelledReason;
  if (error instanceof P2pTimeoutError) return timeoutReason;
  return signal.aborted ? 'aborted' : 'protocol_error';
}

export function mapPrepareAbortReason(abortReason: P2pHandoffAbortReason): P2pHandoffAbortMapping {
  if (abortReason === 'revoked') return { abortReason, reason: 'auth_invalidated', code: 'revoked' };
  if (abortReason === 'cleanup_poisoned') return { abortReason, reason: 'cleanup_blocked', code: 'cleanup_failed' };
  if (abortReason === 'prepare_timeout') return { abortReason, reason: 'direct_unavailable', code: 'handoff_prepare_timeout' };
  return { abortReason, reason: 'direct_unavailable', code: 'handoff_prepare_failed' };
}

export function buildHandoffSnapshot(input: Readonly<{
  phase: P2pHandoffPhase;
  activeSession: P2pProtocolSessionHandle | null;
  relayMode: P2pSessionMode;
  directMode: P2pSessionMode;
  writeFenceGeneration: number;
  inFlight: ReadonlyMap<string, InFlightWriteState>;
  unknownIds: ReadonlySet<string>;
  writeStatuses: ReadonlyMap<string, P2pUserWriteStatus>;
  fallbackReason: P2pFallbackReason | null;
  lastAbortReason: P2pHandoffAbortReason;
  cleanupPoisoned: boolean;
  closeFailures: readonly P2pSessionCloseResult[];
  lastCursor: string | null;
  at: number;
}>): P2pHandoffSnapshot {
  const writeStatuses: Record<string, P2pUserWriteStatus> = {};
  for (const [id, status] of input.writeStatuses) writeStatuses[id] = status;
  const effectivePath = isClosedOrRevokedPhase(input.phase) || input.activeSession === null
    ? 'none'
    : input.phase === 'direct_active' || input.phase === 'draining_to_relay'
      ? 'direct'
      : 'relay';
  return Object.freeze({
    phase: input.phase,
    effectivePath,
    activeConnectionEpoch: input.activeSession?.connectionEpoch ?? null,
    activeSessionId: input.activeSession?.sessionId ?? null,
    relayMode: input.relayMode,
    directMode: input.directMode,
    writeFenceGeneration: input.writeFenceGeneration,
    inFlightOperationIds: Object.freeze([...input.inFlight.keys()].sort()),
    unknownOperationIds: Object.freeze([...input.unknownIds].sort()),
    writeStatuses: Object.freeze(writeStatuses),
    fallbackReason: input.fallbackReason,
    lastAbortReason: input.lastAbortReason,
    cleanupPoisoned: input.cleanupPoisoned,
    closeFailures: input.closeFailures,
    lastCursor: input.lastCursor,
    lastUpdatedAt: input.at,
  });
}
