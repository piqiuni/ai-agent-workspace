import { deriveCommitTokenDigest, type Sha256Function } from '@sovrel/p2p-transport';
import { P2pTimeoutError, withP2pTimeout } from './p2pHandoffContract';
import {
  captureAuthorityBaseline, checkHandoffAuthority, isPlannedFallbackReason,
  linkHandoffAbortSignals, mapFallbackInputToReason, validateStagedProtocolSession,
  type P2pAuthorityBaseline, type P2pFallbackReason, type P2pFrameDecision,
  type P2pHandoffAbortReason, type P2pHandoffAuthorityState, type P2pHandoffPhase,
  type P2pHandoffSessionFactory, type P2pHandoffSnapshot, type P2pInboundFrameDescriptor,
  type P2pOperationStatusResult, type P2pProtocolSessionHandle, type P2pSafeHandoffOptions,
  type P2pSessionCloseResult, type P2pSessionRole, type P2pUserWriteStatus,
  type P2pWriteDispatchResult, type P2pWriteFenceLedger,
} from './p2pHandoffTypes';
import { boundedPositiveInt, isLowercaseSha256Hex } from './p2pPathGuards';
import type {
  P2pDiagnosticCode, P2pHandoffCommitInput, P2pHandoffCommitResult,
  P2pHandoffCoordinator, P2pHandoffFallbackInput, P2pHandoffPrepareInput,
  P2pHandoffPrepareResult, P2pHandoffRollbackInput, P2pPathTimers, P2pStayOnRelayReason,
} from './p2pPathTypes';
import {
  P2pSessionMultiplexer, closeProtocolSessionWithResult,
  type P2pSessionCloseDispatchOutcome,
} from './p2pSessionMultiplexer';

export { createJournalWriteFenceLedger } from './p2pHandoffTypes';

const SYSTEM_TIMERS: P2pPathTimers = Object.freeze({
  setTimeout: (cb: () => void, ms: number): unknown => globalThis.setTimeout(cb, ms),
  clearTimeout: (handle: unknown): void =>
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
});

interface PendingHandoff {
  readonly attemptId: string;
  readonly p2pSessionId: string;
  readonly routeGeneration: number;
  readonly p2pBindingDigest: string;
  readonly prepareToken: string;
  readonly baseline: P2pAuthorityBaseline;
  readonly abortController: AbortController;
  stagedSession: P2pProtocolSessionHandle | null;
  shadowCursor: string | null;
  cancelledByWrite: boolean;
  cancelledReason: P2pHandoffAbortReason | null;
  rollbackPromise: Promise<void> | null;
}

interface InFlightWriteState {
  readonly operationId: string;
  readonly role: P2pSessionRole;
  readonly connectionEpoch: string;
  readonly sessionId: string;
  readonly dispatchedAt: number;
  dispatchedToWire: boolean;
}

/**
 * Production #469 coordinator implementing ADR 0041 §7–§8 four-step safe
 * handoff (Prepare -> Barrier -> Commit -> Activate), warm Relay standby,
 * durable #453 write fencing, planned/hard automatic fallback with fresh
 * connectionEpoch recovery, and honest close-failure reporting.
 */
export class P2pSafeHandoffCoordinator implements P2pHandoffCoordinator {
  readonly enabled = true;
  readonly #sessionFactory: P2pHandoffSessionFactory;
  readonly #ledger: P2pWriteFenceLedger;
  readonly #getAuthority: () => P2pHandoffAuthorityState;
  readonly #sha256: Sha256Function;
  readonly #timers: P2pPathTimers;
  readonly #now: () => number;
  readonly #prepareTimeoutMs: number;
  readonly #commitTimeoutMs: number;
  readonly #plannedDrainTimeoutMs: number;
  readonly #fallbackResyncTimeoutMs: number;
  readonly #onSnapshot?: (snapshot: P2pHandoffSnapshot) => void;
  readonly #onFallbackComplete?: (reason: P2pFallbackReason, snapshot: P2pHandoffSnapshot) => void;
  readonly #multiplexer = new P2pSessionMultiplexer();
  readonly #seenEpochs = new Set<string>();
  readonly #seenCommitEpochs = new Set<number>();
  readonly #inFlight = new Map<string, InFlightWriteState>();
  readonly #unknownIds = new Set<string>();
  readonly #writeStatuses = new Map<string, P2pUserWriteStatus>();

  #phase: P2pHandoffPhase = 'relay_active';
  #activeSession: P2pProtocolSessionHandle | null = null;
  #pending: PendingHandoff | null = null;
  #writeFenceGeneration = 0;
  #prepareCounter = 0;
  #fallbackReason: P2pFallbackReason | null = null;
  #lastAbortReason: P2pHandoffAbortReason = 'none';
  #cleanupPoisoned = false;
  #lastCursor: string | null = null;
  #fallbackPromise: Promise<void> | null = null;
  #drainEscalate: ((reason: P2pFallbackReason) => void) | null = null;
  #drainSettledNotify: (() => void) | null = null;
  #snapshot: P2pHandoffSnapshot;

  constructor(options: P2pSafeHandoffOptions) {
    if (options.initialRelaySession.role !== 'relay') throw new TypeError('initial_session_must_be_relay');
    if (typeof options.initialRelaySession.connectionEpoch !== 'string' || !options.initialRelaySession.connectionEpoch) {
      throw new TypeError('initial_relay_epoch_invalid');
    }
    this.#sessionFactory = options.sessionFactory;
    this.#ledger = options.writeFenceLedger;
    this.#getAuthority = options.getAuthority;
    this.#sha256 = options.sha256;
    this.#timers = options.timers ?? SYSTEM_TIMERS;
    this.#now = options.now ?? Date.now;
    this.#prepareTimeoutMs = boundedPositiveInt(options.prepareTimeoutMs, 5_000, 5_000);
    this.#commitTimeoutMs = boundedPositiveInt(options.commitTimeoutMs, 5_000, 5_000);
    this.#plannedDrainTimeoutMs = boundedPositiveInt(options.plannedDrainTimeoutMs, 5_000, 30_000);
    this.#fallbackResyncTimeoutMs = boundedPositiveInt(options.fallbackResyncTimeoutMs, 5_000, 15_000);
    this.#onSnapshot = options.onSnapshot;
    this.#onFallbackComplete = options.onFallbackComplete;
    this.#activeSession = options.initialRelaySession;
    this.#recordSeenEpoch(options.initialRelaySession);
    this.#multiplexer.installActive(options.initialRelaySession, 'active');
    this.#snapshot = this.#buildSnapshot(this.#now());
  }

  getSnapshot(): P2pHandoffSnapshot { return this.#snapshot; }

  classifyInboundFrame(frame: P2pInboundFrameDescriptor): P2pFrameDecision {
    return this.#multiplexer.classifyFrame(frame);
  }

  assertCanDispatchBusinessWrite(role: P2pSessionRole, connectionEpoch: string): void {
    this.#multiplexer.assertCanDispatchBusinessWrite(role, connectionEpoch);
  }

  handleSessionClosed(sessionId: string, closeResult: P2pSessionCloseResult): P2pSessionCloseDispatchOutcome {
    const outcome = this.#multiplexer.handleSessionClosed(sessionId, closeResult);
    if (!outcome.matched) return outcome;
    if (!outcome.closeResult.ok) this.#cleanupPoisoned = true;
    if (outcome.slot === 'active') {
      const closedActive = this.#activeSession;
      if (closedActive?.sessionId === sessionId && this.#fallbackPromise === null) {
        if (closedActive.role === 'direct') void this.triggerFallback(outcome.closeResult.ok ? 'ice_failed' : 'close_failed');
        else void this.#handleUnexpectedRelayClose();
      }
    } else if (!outcome.closeResult.ok) {
      this.#publishSnapshot();
    }
    return outcome;
  }

  notifyNewWriteStarted(): void {
    const pending = this.#pending;
    if (pending === null) return;
    pending.cancelledByWrite = true;
    pending.cancelledReason = 'new_write_started';
    this.#lastAbortReason = 'new_write_started';
    this.#writeFenceGeneration += 1;
    this.#multiplexer.setFenced(false);
    pending.abortController.abort();
    if (this.#phase === 'preparing' || this.#phase === 'barrier' || this.#phase === 'committing') {
      this.#phase = this.#multiplexer.relayMode === 'read_only_reconciliation' ? 'read_only_reconciliation' : 'relay_active';
    }
    void this.#rollbackPending(pending, 'new_write_started', false);
    this.#publishSnapshot();
  }

  async prepare(input: P2pHandoffPrepareInput): Promise<P2pHandoffPrepareResult> {
    const pre = this.#checkPreparePreconditions(input);
    if (pre !== null) return pre;
    const auth = this.#getAuthority();
    const authFailure = checkHandoffAuthority(auth, input.routeGeneration, null, false);
    if (authFailure !== null) return this.#abortResult(authFailure.abortReason, authFailure.reason, authFailure.code);
    if (this.#inFlight.size > 0) return this.#abortResult('write_in_flight', 'direct_unavailable', 'handoff_prepare_failed');
    if (this.#unknownIds.size > 0) return this.#abortResult('write_outcome_unknown', 'direct_unavailable', 'handoff_prepare_failed');
    const ledgerCheck = await this.#scanDurableUnknowns(false);
    if (ledgerCheck !== null) return ledgerCheck;
    if (this.#inFlight.size > 0) return this.#abortResult('write_in_flight', 'direct_unavailable', 'handoff_prepare_failed');
    const baseline = captureAuthorityBaseline(auth);
    const postLedgerAuth = checkHandoffAuthority(this.#getAuthority(), input.routeGeneration, baseline, false);
    if (postLedgerAuth !== null) return this.#abortResult(postLedgerAuth.abortReason, postLedgerAuth.reason, postLedgerAuth.code);

    const prepareToken = `prep-${input.p2pSessionId}-${++this.#prepareCounter}`;
    const pending: PendingHandoff = {
      attemptId: input.attemptId, p2pSessionId: input.p2pSessionId, routeGeneration: input.routeGeneration,
      p2pBindingDigest: input.p2pBindingDigest, prepareToken, baseline, abortController: new AbortController(),
      stagedSession: null, shadowCursor: null, cancelledByWrite: false, cancelledReason: null, rollbackPromise: null,
    };
    this.#pending = pending;
    this.#phase = 'preparing';
    this.#lastAbortReason = 'none';
    this.#publishSnapshot();

    const deadline = this.#now() + this.#prepareTimeoutMs;
    const linked = linkHandoffAbortSignals(input.signal, pending.abortController.signal);
    const relayEpoch = input.relayConnectionEpoch ?? this.#activeSession!.connectionEpoch;
    try {
      const staged = await withP2pTimeout(
        this.#timers,
        this.#sessionFactory.openStagedP2pSession({
          attemptId: input.attemptId, p2pSessionId: input.p2pSessionId, routeGeneration: input.routeGeneration,
          p2pBindingDigest: input.p2pBindingDigest, relayConnectionEpoch: relayEpoch, signal: linked.signal,
        }),
        this.#prepareTimeoutMs,
        'prepare_timeout',
      );
      if (this.#pending !== pending || pending.cancelledByWrite || linked.signal.aborted) {
        await this.#closeDetachedSession(staged);
        return this.#abortResult(pending.cancelledReason ?? 'aborted', 'direct_unavailable', 'handoff_prepare_failed');
      }
      const sessionError = validateStagedProtocolSession(
        staged, input.routeGeneration, relayEpoch, baseline, this.#seenEpochs, this.#seenCommitEpochs,
      );
      if (sessionError !== null) {
        await this.#closeDetachedSession(staged);
        await this.#rollbackPending(pending, sessionError, true);
        return this.#failPrepareResult(sessionError);
      }
      this.#recordSeenEpoch(staged);
      pending.stagedSession = staged;
      this.#multiplexer.installStaged(staged);

      const shadow = await withP2pTimeout(
        this.#timers,
        staged.shadowResync({ cursor: this.#lastCursor, signal: linked.signal }),
        Math.max(1, deadline - this.#now()),
        'prepare_timeout',
      );
      if (this.#pending !== pending || pending.cancelledByWrite || linked.signal.aborted) {
        const why = pending.cancelledReason ?? 'aborted';
        await this.#rollbackPending(pending, why, !pending.cancelledByWrite);
        return this.#failPrepareResult(why);
      }
      if (typeof shadow?.cursor !== 'string' || !shadow.cursor || shadow.capabilitySetDigest !== baseline.capabilitySetDigest) {
        await this.#rollbackPending(pending, 'capability_mismatch', true);
        return this.#failPrepareResult('capability_mismatch');
      }
      if (this.#inFlight.size > 0) {
        await this.#rollbackPending(pending, 'write_in_flight', true);
        return this.#failPrepareResult('write_in_flight');
      }
      const postAuth = checkHandoffAuthority(this.#getAuthority(), input.routeGeneration, baseline, false);
      if (postAuth !== null) {
        await this.#rollbackPending(pending, postAuth.abortReason, true);
        return this.#abortResult(postAuth.abortReason, postAuth.reason, postAuth.code);
      }
      pending.shadowCursor = shadow.cursor;
      this.#publishSnapshot();
      return Object.freeze({ ok: true, connectionEpoch: staged.connectionEpoch, prepareToken });
    } catch (error) {
      const abortReason = this.#classifyTimeoutOrAbort(pending, error, linked.signal, 'prepare_timeout');
      await this.#rollbackPending(pending, abortReason, !pending.cancelledByWrite);
      if (abortReason === 'prepare_timeout') return this.#abortResult(abortReason, 'direct_unavailable', 'handoff_prepare_timeout');
      return this.#failPrepareResult(abortReason);
    } finally {
      linked.dispose();
    }
  }

  async commit(input: P2pHandoffCommitInput): Promise<P2pHandoffCommitResult> {
    const pending = this.#pending;
    if (
      pending === null || pending.stagedSession === null || pending.shadowCursor === null ||
      pending.prepareToken !== input.prepareToken || pending.p2pSessionId !== input.p2pSessionId ||
      pending.routeGeneration !== input.routeGeneration || pending.p2pBindingDigest !== input.p2pBindingDigest ||
      pending.stagedSession.connectionEpoch !== input.connectionEpoch
    ) {
      return this.#abortCommitResult('aborted', 'direct_unavailable', 'handoff_commit_failed');
    }
    const staged = pending.stagedSession;
    const linked = linkHandoffAbortSignals(input.signal, pending.abortController.signal);
    const failCommit = async (
      abortReason: P2pHandoffAbortReason,
      reason: P2pStayOnRelayReason = 'direct_unavailable',
      code: P2pDiagnosticCode = 'handoff_commit_failed',
      updateRolledBack = true,
    ): Promise<P2pHandoffCommitResult> => {
      await this.#rollbackPending(pending, abortReason, updateRolledBack);
      return this.#abortCommitResult(abortReason, reason, code);
    };
    try {
      // Step 2: Barrier — fence writes, advance writeFenceGeneration, rescan ledger & authority.
      this.#phase = 'barrier';
      this.#multiplexer.setFenced(true);
      this.#writeFenceGeneration += 1;
      const fenceGeneration = this.#writeFenceGeneration;
      this.#publishSnapshot();

      if (pending.cancelledByWrite || linked.signal.aborted) {
        return await failCommit(pending.cancelledReason ?? 'aborted', 'direct_unavailable', 'handoff_commit_failed', !pending.cancelledByWrite);
      }
      if (this.#inFlight.size > 0) return await failCommit('write_in_flight');
      const barrierLedger = await this.#scanDurableUnknowns(true);
      if (barrierLedger !== null) return await failCommit(this.#lastAbortReason, barrierLedger.reason, barrierLedger.code ?? 'handoff_commit_failed');
      if (this.#pending !== pending || pending.cancelledByWrite || linked.signal.aborted || this.#writeFenceGeneration !== fenceGeneration) {
        return await failCommit(pending.cancelledReason ?? 'aborted', 'direct_unavailable', 'handoff_commit_failed', !pending.cancelledByWrite);
      }
      if (this.#inFlight.size > 0) return await failCommit('write_in_flight');
      if (this.#cleanupPoisoned) return await failCommit('cleanup_poisoned', 'cleanup_blocked', 'cleanup_failed');
      const barrierAuth = checkHandoffAuthority(this.#getAuthority(), input.routeGeneration, pending.baseline, true);
      if (barrierAuth !== null) return await failCommit(barrierAuth.abortReason, barrierAuth.reason, barrierAuth.code);

      const commitTokenDigest = deriveCommitTokenDigest({
        p2pSessionId: input.p2pSessionId, connectionEpoch: staged.commitConnectionEpoch,
        routeGeneration: input.routeGeneration, p2pBindingDigest: input.p2pBindingDigest,
        writeFenceGeneration: fenceGeneration,
      }, this.#sha256);

      // Step 3: Commit handshake carrying commitTokenDigest over staged P2P.
      this.#phase = 'committing';
      this.#publishSnapshot();
      const response = await withP2pTimeout(
        this.#timers,
        staged.sendCommit({
          p2pSessionId: input.p2pSessionId, connectionEpoch: staged.connectionEpoch,
          commitConnectionEpoch: staged.commitConnectionEpoch, routeGeneration: input.routeGeneration,
          p2pBindingDigest: input.p2pBindingDigest, writeFenceGeneration: fenceGeneration,
          commitTokenDigest, signal: linked.signal,
        }),
        this.#commitTimeoutMs,
        'commit_timeout',
      );
      if (this.#pending !== pending || pending.cancelledByWrite || linked.signal.aborted || this.#writeFenceGeneration !== fenceGeneration) {
        return await failCommit(pending.cancelledReason ?? 'aborted', 'direct_unavailable', 'handoff_commit_failed', !pending.cancelledByWrite);
      }
      if (response.confirmed !== true) return await failCommit('commit_rejected');
      if (response.commitTokenDigest !== commitTokenDigest) return await failCommit('commit_digest_mismatch');
      if (this.#inFlight.size > 0 || this.#unknownIds.size > 0) {
        return await failCommit(this.#unknownIds.size > 0 ? 'write_outcome_unknown' : 'write_in_flight');
      }
      if (this.#cleanupPoisoned) return await failCommit('cleanup_poisoned', 'cleanup_blocked', 'cleanup_failed');
      const postAuth = checkHandoffAuthority(this.#getAuthority(), input.routeGeneration, pending.baseline, true);
      if (postAuth !== null) return await failCommit(postAuth.abortReason, postAuth.reason, postAuth.code);

      // Step 4: Activate atomically — Direct becomes active, warm Relay enters standby_control.
      this.#multiplexer.promoteStagedToActive();
      this.#multiplexer.setFenced(false);
      this.#activeSession = staged;
      this.#lastCursor = pending.shadowCursor;
      this.#pending = null;
      this.#phase = 'direct_active';
      this.#fallbackReason = null;
      this.#lastAbortReason = 'none';
      this.#publishSnapshot();
      return Object.freeze({ ok: true, connectionEpoch: staged.connectionEpoch });
    } catch (error) {
      const abortReason = this.#classifyTimeoutOrAbort(pending, error, linked.signal, 'commit_timeout');
      return await failCommit(
        abortReason,
        'direct_unavailable',
        abortReason === 'commit_timeout' ? 'handoff_commit_timeout' : 'handoff_commit_failed',
        !pending.cancelledByWrite,
      );
    } finally {
      linked.dispose();
    }
  }

  async rollback(input: P2pHandoffRollbackInput): Promise<void> {
    const pending = this.#pending;
    if (pending === null) return;
    if (input.prepareToken !== undefined && pending.prepareToken !== input.prepareToken) return;
    if (pending.p2pSessionId !== input.p2pSessionId) return;
    await this.#rollbackPending(pending, pending.cancelledReason ?? 'aborted', !pending.cancelledByWrite);
  }

  async fallbackToRelay(input: P2pHandoffFallbackInput): Promise<void> {
    await this.triggerFallback(mapFallbackInputToReason({ reason: input.reason, code: input.code }));
  }

  async triggerFallback(reason: P2pFallbackReason): Promise<void> {
    if (this.#fallbackPromise !== null) {
      if (!isPlannedFallbackReason(reason) && this.#drainEscalate !== null) this.#drainEscalate(reason);
      await this.#fallbackPromise;
      return;
    }
    if (this.#isClosedOrRevoked()) return;
    if (this.#activeSession?.role !== 'direct') {
      if (reason === 'revoked') await this.#revokeAll();
      else if (this.#pending !== null) await this.#rollbackPending(this.#pending, 'aborted', true);
      return;
    }
    const task = this.#executeFallback(reason);
    this.#fallbackPromise = task;
    try { await task; } finally {
      if (this.#fallbackPromise === task) this.#fallbackPromise = null;
      this.#drainEscalate = null;
      this.#drainSettledNotify = null;
    }
  }

  async dispatchWrite(operationId: string, payload: Uint8Array): Promise<P2pWriteDispatchResult> {
    if (this.#unknownIds.has(operationId)) return Object.freeze({ ok: false, operationId, status: 'outcome_unknown', reason: 'already_unknown' });
    if (this.#inFlight.has(operationId)) return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'already_in_flight' });
    if (this.#isClosedOrRevoked()) return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'revoked' });
    if (this.#phase === 'draining_to_relay') return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'draining' });
    if (this.#phase === 'read_only_reconciliation' || this.#multiplexer.relayMode === 'read_only_reconciliation') {
      return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'read_only_reconciliation' });
    }
    if (this.#pending !== null) this.notifyNewWriteStarted();
    const active = this.#activeSession;
    if (active === null) return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'no_active_session' });
    if (active.role === 'direct') {
      const auth = this.#getAuthority();
      if (auth.revoked) { await this.triggerFallback('revoked'); return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'revoked' }); }
      if (!auth.leaseValid) { await this.triggerFallback('lease_expired'); return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'draining' }); }
    }
    try {
      this.#multiplexer.assertCanDispatchBusinessWrite(active.role, active.connectionEpoch);
    } catch {
      return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'read_only_reconciliation' });
    }

    const dispatchedAt = this.#now();
    const entry: InFlightWriteState = { operationId, role: active.role, connectionEpoch: active.connectionEpoch, sessionId: active.sessionId, dispatchedAt, dispatchedToWire: false };
    this.#inFlight.set(operationId, entry);
    this.#writeStatuses.set(operationId, 'submitting');
    this.#publishSnapshot();

    if (this.#ledger.recordWriteDispatch) {
      try {
        await this.#ledger.recordWriteDispatch({ operationId, status: 'submitting', path: active.role, connectionEpoch: active.connectionEpoch, dispatchedAt });
      } catch {
        this.#finishLocalWrite(operationId, 'rejected');
        return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'ledger_failed' });
      }
    }
    if (this.#activeSession?.sessionId !== active.sessionId || this.#multiplexer.isFenced) {
      if (this.#ledger.settleWrite) await this.#ledger.settleWrite(operationId, 'rejected').catch(() => undefined);
      this.#finishLocalWrite(operationId, 'rejected');
      return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'draining' });
    }

    entry.dispatchedToWire = true;
    try {
      const response = await active.sendBusinessWrite({ operationId, payload: Uint8Array.from(payload) });
      this.#inFlight.delete(operationId);
      if (this.#ledger.settleWrite) {
        try { await this.#ledger.settleWrite(operationId, response.status); } catch {
          await this.#markOperationUnknown(operationId);
          this.#notifyDrainIfEmpty();
          this.#publishSnapshot();
          return Object.freeze({ ok: false, operationId, status: 'outcome_unknown', reason: 'ledger_failed' });
        }
      }
      if (!this.#unknownIds.has(operationId)) this.#writeStatuses.set(operationId, response.status);
      this.#notifyDrainIfEmpty();
      this.#publishSnapshot();
      return Object.freeze({ ok: true, operationId, status: response.status, path: active.role, connectionEpoch: active.connectionEpoch });
    } catch {
      this.#inFlight.delete(operationId);
      await this.#markOperationUnknown(operationId);
      if (active.role === 'direct') {
        if (this.#drainEscalate !== null) this.#drainEscalate('protocol_error');
        else if (this.#fallbackPromise === null) void this.triggerFallback('protocol_error');
      } else if (!this.#isClosedOrRevoked()) {
        this.#phase = 'read_only_reconciliation';
        this.#multiplexer.setActiveMode('read_only_reconciliation');
      }
      this.#notifyDrainIfEmpty();
      this.#publishSnapshot();
      return Object.freeze({ ok: false, operationId, status: 'outcome_unknown', reason: 'transport_failed' });
    }
  }

  async queryOperationStatus(operationId: string): Promise<P2pOperationStatusResult> {
    if (this.#isClosedOrRevoked()) return Object.freeze({ ok: false, operationId, reason: 'revoked' });
    const active = this.#activeSession;
    if (active === null || !this.#multiplexer.canDispatchOperationStatusQuery(active.role, active.connectionEpoch)) {
      return Object.freeze({ ok: false, operationId, reason: 'no_active_session' });
    }
    try {
      const res = await active.sendOperationStatusQuery({ operationId });
      return Object.freeze({ ok: true, operationId, status: res.status, path: active.role });
    } catch {
      return Object.freeze({ ok: false, operationId, reason: 'query_failed' });
    }
  }

  async #executeFallback(initialReason: P2pFallbackReason): Promise<void> {
    let reason = initialReason;
    const directSession = this.#activeSession;
    const standbyRelay = this.#multiplexer.standbySession;
    this.#multiplexer.setFenced(true);
    this.#fallbackReason = reason;
    this.#pending = null;
    if (reason === 'revoked') { await this.#revokeAll(); return; }

    if (isPlannedFallbackReason(reason) && this.#directInFlightIds().length > 0) {
      this.#phase = 'draining_to_relay';
      this.#publishSnapshot();
      const escalated = await this.#waitForDirectDrain();
      if (escalated !== null) reason = escalated;
      this.#fallbackReason = reason;
      if (reason === 'revoked') { await this.#revokeAll(); return; }
    }

    for (const opId of this.#directInFlightIds()) {
      this.#inFlight.delete(opId);
      await this.#markOperationUnknown(opId);
    }
    const ledgerUnknowns = await this.#readUnknownsQuietly();
    const readOnly = this.#unknownIds.size > 0 || ledgerUnknowns === 'unavailable';

    if (directSession !== null) await this.#closeTrackedSession(directSession);
    this.#multiplexer.clearActive();
    if (standbyRelay !== null) await this.#closeTrackedSession(standbyRelay);
    this.#multiplexer.clearStandby();

    const prevEpoch = directSession?.connectionEpoch ?? standbyRelay?.connectionEpoch ?? null;
    const abort = new AbortController();
    try {
      const freshRelay = await withP2pTimeout(
        this.#timers,
        this.#sessionFactory.openFreshRelaySession({ previousEpoch: prevEpoch, reason: 'fallback', signal: abort.signal }),
        this.#fallbackResyncTimeoutMs,
        'fallback_open_timeout',
      );
      if (freshRelay.role !== 'relay' || freshRelay.protocolVersion !== 1 || !freshRelay.connectionEpoch || this.#seenEpochs.has(freshRelay.connectionEpoch)) {
        await this.#closeDetachedSession(freshRelay);
        throw new Error('fallback_relay_epoch_invalid');
      }
      this.#recordSeenEpoch(freshRelay);
      const snapshot = await withP2pTimeout(
        this.#timers,
        freshRelay.shadowResync({ cursor: null, signal: abort.signal }),
        this.#fallbackResyncTimeoutMs,
        'fallback_resync_timeout',
      );
      if (typeof snapshot?.cursor !== 'string' || !snapshot.cursor) {
        await this.#closeDetachedSession(freshRelay);
        throw new Error('fallback_snapshot_invalid');
      }
      this.#multiplexer.installActive(freshRelay, readOnly ? 'read_only_reconciliation' : 'active');
      this.#multiplexer.setFenced(false);
      this.#activeSession = freshRelay;
      this.#lastCursor = snapshot.cursor;
      this.#phase = readOnly ? 'read_only_reconciliation' : 'relay_active';
      this.#publishSnapshot();
      this.#onFallbackComplete?.(reason, this.#snapshot);
    } catch {
      this.#activeSession = null;
      this.#multiplexer.setFenced(false);
      this.#phase = readOnly ? 'read_only_reconciliation' : 'rolled_back';
      this.#publishSnapshot();
      this.#onFallbackComplete?.(reason, this.#snapshot);
    }
  }

  async #waitForDirectDrain(): Promise<P2pFallbackReason | null> {
    if (this.#directInFlightIds().length === 0) return null;
    return new Promise<P2pFallbackReason | null>((resolve) => {
      let settled = false;
      const finish = (escalated: P2pFallbackReason | null): void => {
        if (settled) return;
        settled = true;
        this.#timers.clearTimeout(timerHandle);
        this.#drainEscalate = null;
        this.#drainSettledNotify = null;
        resolve(escalated);
      };
      const timerHandle = this.#timers.setTimeout(() => finish('lease_expired'), this.#plannedDrainTimeoutMs);
      this.#drainEscalate = (hardReason: P2pFallbackReason) => finish(hardReason);
      this.#drainSettledNotify = () => { if (this.#directInFlightIds().length === 0) finish(null); };
    });
  }

  async #revokeAll(): Promise<void> {
    this.#fallbackReason = 'revoked';
    this.#lastAbortReason = 'revoked';
    const pending = this.#pending;
    this.#pending = null;
    pending?.abortController.abort();
    for (const opId of [...this.#inFlight.keys()]) {
      const entry = this.#inFlight.get(opId);
      this.#inFlight.delete(opId);
      if (entry?.dispatchedToWire) await this.#markOperationUnknown(opId);
    }
    const closedIds = new Set<string>();
    for (const session of [pending?.stagedSession ?? null, this.#multiplexer.stagedSession, this.#multiplexer.activeSession, this.#multiplexer.standbySession]) {
      if (session === null || closedIds.has(session.sessionId)) continue;
      closedIds.add(session.sessionId);
      await this.#closeTrackedSession(session);
    }
    this.#multiplexer.clearStaged();
    this.#multiplexer.clearStandby();
    this.#multiplexer.clearActive();
    this.#multiplexer.setFenced(false);
    this.#activeSession = null;
    this.#phase = 'revoked';
    this.#publishSnapshot();
  }

  async #handleUnexpectedRelayClose(): Promise<void> {
    for (const opId of [...this.#inFlight.keys()]) {
      const entry = this.#inFlight.get(opId);
      this.#inFlight.delete(opId);
      if (entry?.role === 'relay' && entry.dispatchedToWire) await this.#markOperationUnknown(opId);
    }
    this.#activeSession = null;
    this.#phase = this.#unknownIds.size > 0 ? 'read_only_reconciliation' : 'rolled_back';
    this.#publishSnapshot();
  }

  async #rollbackPending(pending: PendingHandoff, reason: P2pHandoffAbortReason, updateRolledBack: boolean): Promise<void> {
    if (pending.rollbackPromise !== null) { await pending.rollbackPromise; return; }
    pending.rollbackPromise = (async (): Promise<void> => {
      if (this.#pending === pending) this.#pending = null;
      pending.abortController.abort();
      this.#multiplexer.setFenced(false);
      const staged = pending.stagedSession;
      pending.stagedSession = null;
      this.#multiplexer.clearStaged();
      if (staged !== null) await this.#closeDetachedSession(staged);
      this.#lastAbortReason = reason;
      if (this.#phase === 'preparing' || this.#phase === 'barrier' || this.#phase === 'committing') {
        this.#phase = this.#unknownIds.size > 0 || this.#multiplexer.relayMode === 'read_only_reconciliation'
          ? 'read_only_reconciliation'
          : updateRolledBack ? 'rolled_back' : 'relay_active';
      }
      this.#publishSnapshot();
    })();
    await pending.rollbackPromise;
  }

  async #closeTrackedSession(session: P2pProtocolSessionHandle): Promise<void> {
    const closeRes = await closeProtocolSessionWithResult(session);
    this.#multiplexer.handleSessionClosed(session.sessionId, closeRes);
    if (!closeRes.ok) this.#cleanupPoisoned = true;
  }

  async #closeDetachedSession(session: P2pProtocolSessionHandle): Promise<void> {
    const closeRes = await closeProtocolSessionWithResult(session);
    this.#multiplexer.recordCloseFailure(closeRes);
    if (!closeRes.ok) this.#cleanupPoisoned = true;
  }

  #checkPreparePreconditions(input: P2pHandoffPrepareInput): Extract<P2pHandoffPrepareResult, { ok: false }> | null {
    if (this.#cleanupPoisoned) return this.#abortResult('cleanup_poisoned', 'cleanup_blocked', 'cleanup_failed');
    if (this.#isClosedOrRevoked()) return this.#abortResult('revoked', 'auth_invalidated', 'revoked');
    if (this.#phase === 'read_only_reconciliation' || this.#multiplexer.relayMode === 'read_only_reconciliation') {
      return this.#abortResult('read_only_reconciliation', 'direct_unavailable', 'handoff_prepare_failed');
    }
    if (this.#phase !== 'relay_active' && this.#phase !== 'rolled_back') return this.#abortResult('aborted', 'direct_unavailable', 'handoff_prepare_failed');
    if (this.#activeSession === null || this.#activeSession.role !== 'relay') return this.#abortResult('relay_unhealthy', 'direct_not_attempted', 'relay_not_ready');
    if (!isLowercaseSha256Hex(input.p2pBindingDigest)) return this.#abortResult('invalid_binding', 'auth_invalidated', 'handoff_prepare_failed');
    if (input.signal.aborted) return this.#abortResult('aborted', 'auth_invalidated', 'handoff_prepare_failed');
    return null;
  }

  async #scanDurableUnknowns(isCommit: boolean): Promise<Extract<P2pHandoffPrepareResult, { ok: false }> | null> {
    try {
      const ids = await this.#ledger.loadUnknownOperationIds();
      if (ids.length === 0) return null;
      this.#recordUnknownIds(ids);
      this.#multiplexer.setActiveMode('read_only_reconciliation');
      if (this.#phase === 'relay_active' || this.#phase === 'rolled_back') this.#phase = 'read_only_reconciliation';
      return this.#abortResult('write_outcome_unknown', 'direct_unavailable', isCommit ? 'handoff_commit_failed' : 'handoff_prepare_failed');
    } catch {
      return this.#abortResult('recovery_unavailable', 'direct_unavailable', isCommit ? 'handoff_commit_failed' : 'handoff_prepare_failed');
    }
  }

  async #readUnknownsQuietly(): Promise<'ok' | 'unavailable'> {
    try {
      this.#recordUnknownIds(await this.#ledger.loadUnknownOperationIds());
      return 'ok';
    } catch {
      return 'unavailable';
    }
  }

  #recordUnknownIds(ids: readonly string[]): void {
    for (const id of ids) { this.#unknownIds.add(id); this.#writeStatuses.set(id, 'outcome_unknown'); }
  }

  async #markOperationUnknown(operationId: string): Promise<void> {
    this.#unknownIds.add(operationId);
    this.#writeStatuses.set(operationId, 'outcome_unknown');
    try { await this.#ledger.markOutcomeUnknown(operationId); } catch {
      // Retain outcome_unknown in memory and stay in read_only_reconciliation so replay never occurs.
    }
  }

  #recordSeenEpoch(session: P2pProtocolSessionHandle): void {
    this.#seenEpochs.add(session.connectionEpoch);
    if (Number.isSafeInteger(session.commitConnectionEpoch) && session.commitConnectionEpoch >= 1) {
      this.#seenCommitEpochs.add(session.commitConnectionEpoch);
    }
  }

  #finishLocalWrite(operationId: string, status: 'rejected'): void {
    this.#inFlight.delete(operationId);
    this.#writeStatuses.set(operationId, status);
    this.#notifyDrainIfEmpty();
    this.#publishSnapshot();
  }

  #classifyTimeoutOrAbort(pending: PendingHandoff, error: unknown, signal: AbortSignal, timeoutReason: 'prepare_timeout' | 'commit_timeout'): P2pHandoffAbortReason {
    if (pending.cancelledReason !== null) return pending.cancelledReason;
    if (error instanceof P2pTimeoutError) return timeoutReason;
    return signal.aborted ? 'aborted' : 'protocol_error';
  }

  #isClosedOrRevoked(): boolean { return this.#phase === 'revoked' || this.#phase === 'closed'; }

  #directInFlightIds(): string[] {
    const ids: string[] = [];
    for (const entry of this.#inFlight.values()) if (entry.role === 'direct' && entry.dispatchedToWire) ids.push(entry.operationId);
    return ids;
  }

  #notifyDrainIfEmpty(): void {
    if (this.#drainSettledNotify !== null && this.#directInFlightIds().length === 0) this.#drainSettledNotify();
  }

  #failPrepareResult(abortReason: P2pHandoffAbortReason): Extract<P2pHandoffPrepareResult, { ok: false }> {
    return abortReason === 'cleanup_poisoned'
      ? this.#abortResult(abortReason, 'cleanup_blocked', 'cleanup_failed')
      : this.#abortResult(abortReason, 'direct_unavailable', 'handoff_prepare_failed');
  }

  #abortResult(abortReason: P2pHandoffAbortReason, reason: P2pStayOnRelayReason, code: P2pDiagnosticCode): Extract<P2pHandoffPrepareResult, { ok: false }> {
    this.#lastAbortReason = abortReason;
    this.#publishSnapshot();
    return Object.freeze({ ok: false, reason, code });
  }

  #abortCommitResult(abortReason: P2pHandoffAbortReason, reason: P2pStayOnRelayReason, code: P2pDiagnosticCode): Extract<P2pHandoffCommitResult, { ok: false }> {
    this.#lastAbortReason = abortReason;
    this.#publishSnapshot();
    return Object.freeze({ ok: false, reason, rolledBack: true, code });
  }

  #buildSnapshot(at: number): P2pHandoffSnapshot {
    const writeStatuses: Record<string, P2pUserWriteStatus> = {};
    for (const [id, status] of this.#writeStatuses) writeStatuses[id] = status;
    const effectivePath = this.#isClosedOrRevoked() || this.#activeSession === null
      ? 'none'
      : this.#phase === 'direct_active' || this.#phase === 'draining_to_relay' ? 'direct' : 'relay';
    return Object.freeze({
      phase: this.#phase, effectivePath, activeConnectionEpoch: this.#activeSession?.connectionEpoch ?? null,
      activeSessionId: this.#activeSession?.sessionId ?? null, relayMode: this.#multiplexer.relayMode,
      directMode: this.#multiplexer.directMode, writeFenceGeneration: this.#writeFenceGeneration,
      inFlightOperationIds: Object.freeze([...this.#inFlight.keys()].sort()),
      unknownOperationIds: Object.freeze([...this.#unknownIds].sort()),
      writeStatuses: Object.freeze(writeStatuses), fallbackReason: this.#fallbackReason,
      lastAbortReason: this.#lastAbortReason, cleanupPoisoned: this.#cleanupPoisoned,
      closeFailures: this.#multiplexer.closeFailures, lastCursor: this.#lastCursor, lastUpdatedAt: at,
    });
  }

  #publishSnapshot(): void {
    this.#snapshot = this.#buildSnapshot(this.#now());
    this.#onSnapshot?.(this.#snapshot);
  }
}
