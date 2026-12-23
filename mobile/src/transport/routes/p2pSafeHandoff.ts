import { deriveCommitTokenDigest, type Sha256Function } from '@sovrel/p2p-transport';
import { P2pTimeoutError, withP2pTimeout } from './p2pHandoffContract';
import {
  buildHandoffSnapshot, captureAuthorityBaseline, checkHandoffAuthority,
  checkPendingHandoffGuard, checkPostRecordWriteState, checkPreparePreconditions,
  checkWriteAuthority, checkWriteEligibility, classifyHandoffError,
  isClosedOrRevokedPhase, isValidFallbackRelaySession, isValidOperationQueryStatus,
  isValidWriteResponseStatus, linkHandoffAbortSignals, mapPrepareAbortReason,
  safeNotify, validateStagedProtocolSession, validateUnknownOperationIds,
  type InFlightWriteState, type PendingHandoffState,
} from './p2pHandoffSupport';
import {
  isPlannedFallbackReason, mapFallbackInputToReason,
  type P2pFallbackReason, type P2pFrameDecision, type P2pHandoffAbortReason,
  type P2pHandoffAuthorityState, type P2pHandoffPhase, type P2pHandoffSessionFactory,
  type P2pHandoffSnapshot, type P2pInboundFrameDescriptor, type P2pOperationStatusResult,
  type P2pProtocolSessionHandle, type P2pSafeHandoffOptions, type P2pSessionCloseResult,
  type P2pSessionRole, type P2pUserWriteStatus, type P2pWriteDispatchResult,
  type P2pWriteFenceLedger,
} from './p2pHandoffTypes';
import { boundedPositiveInt } from './p2pPathGuards';
import type {
  P2pDiagnosticCode, P2pHandoffCommitInput, P2pHandoffCommitResult,
  P2pHandoffCoordinator, P2pHandoffFallbackInput, P2pHandoffPrepareInput,
  P2pHandoffPrepareResult, P2pHandoffRollbackInput, P2pPathTimers, P2pStayOnRelayReason,
} from './p2pPathTypes';
import {
  P2pSessionMultiplexer, closeProtocolSessionWithResult,
  type P2pSessionCloseDispatchOutcome,
} from './p2pSessionMultiplexer';

export { createJournalWriteFenceLedger } from './p2pHandoffSupport';

const SYSTEM_TIMERS: P2pPathTimers = Object.freeze({
  setTimeout: (cb: () => void, ms: number): unknown => globalThis.setTimeout(cb, ms),
  clearTimeout: (handle: unknown): void =>
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
});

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
  readonly #pendingCloses = new Set<Promise<void>>();

  #phase: P2pHandoffPhase = 'relay_active';
  #activeSession: P2pProtocolSessionHandle | null = null;
  #pending: PendingHandoffState | null = null;
  #writeFenceGeneration = 0;
  #prepareCounter = 0;
  #fallbackReason: P2pFallbackReason | null = null;
  #lastAbortReason: P2pHandoffAbortReason = 'none';
  #cleanupPoisoned = false;
  #revokePending = false;
  #hydrated = false;
  #hydrationPromise: Promise<'ok' | 'unknowns' | 'unavailable'> | null = null;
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
      if (closedActive?.sessionId === sessionId) {
        if (closedActive.role === 'direct') {
          const reason: P2pFallbackReason = outcome.closeResult.ok ? 'ice_failed' : 'close_failed';
          if (this.#fallbackPromise !== null) this.#drainEscalate?.(reason);
          else void this.triggerFallback(reason);
        } else if (this.#fallbackPromise === null) {
          void this.#handleUnexpectedRelayClose();
        }
      }
    } else if (outcome.slot === 'staged') {
      const pending = this.#pending;
      if (pending !== null && pending.stagedSession?.sessionId === sessionId) {
        pending.stagedSession = null;
        pending.abortController.abort();
        void this.#rollbackPending(pending, outcome.closeResult.ok ? 'aborted' : 'close_failed', !pending.cancelledByWrite);
      }
    }
    this.#publishSnapshot();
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
    const pre = checkPreparePreconditions({
      cleanupPoisoned: this.#cleanupPoisoned, phase: this.#phase, revokePending: this.#revokePending,
      relayMode: this.#multiplexer.relayMode, hasPending: this.#pending !== null,
      pendingClosesCount: this.#pendingCloses.size, activeSession: this.#activeSession, prepareInput: input,
    });
    if (pre !== null) return this.#abortResult(pre.abortReason, pre.reason, pre.code);
    const auth = this.#getAuthority();
    const authFail = checkHandoffAuthority(auth, input.routeGeneration, null, false);
    if (authFail !== null) return this.#abortResult(authFail.abortReason, authFail.reason, authFail.code);
    if (this.#inFlight.size > 0) return this.#abortResult('write_in_flight', 'direct_unavailable', 'handoff_prepare_failed');
    if (this.#unknownIds.size > 0) return this.#abortResult('write_outcome_unknown', 'direct_unavailable', 'handoff_prepare_failed');

    const baseline = captureAuthorityBaseline(auth);
    const prepareToken = `prep-${input.p2pSessionId}-${++this.#prepareCounter}`;
    const pending: PendingHandoffState = {
      attemptId: input.attemptId, p2pSessionId: input.p2pSessionId, routeGeneration: input.routeGeneration,
      p2pBindingDigest: input.p2pBindingDigest, prepareToken, baseline, abortController: new AbortController(),
      stagedSession: null, shadowCursor: null, commitStarted: false, cancelledByWrite: false,
      cancelledReason: null, rollbackPromise: null,
    };
    this.#pending = pending;
    this.#phase = 'preparing';
    this.#lastAbortReason = 'none';
    this.#publishSnapshot();

    const deadline = this.#now() + this.#prepareTimeoutMs;
    const linked = linkHandoffAbortSignals(input.signal, pending.abortController.signal);
    const relayEpoch = input.relayConnectionEpoch ?? this.#activeSession!.connectionEpoch;
    let openTimedOut = false;
    let openResolved = false;
    const checkGuard = () => this.#guardPending(pending, 'preparing', true, input.routeGeneration, linked.signal);
    try {
      const ledgerCheck = await this.#scanDurableUnknowns(false);
      if (ledgerCheck !== null) {
        if (this.#pending === pending) this.#pending = null;
        if (this.#phase === 'preparing') {
          this.#phase = this.#unknownIds.size > 0 || this.#multiplexer.relayMode === 'read_only_reconciliation'
            ? 'read_only_reconciliation' : 'relay_active';
        }
        this.#publishSnapshot();
        return ledgerCheck;
      }
      const g1 = checkGuard();
      if (g1 !== null) {
        await this.#rollbackPending(pending, g1.abortReason, !pending.cancelledByWrite);
        return this.#abortResult(g1.abortReason, g1.reason, g1.code);
      }

      const openPromise = this.#sessionFactory.openStagedP2pSession({
        attemptId: input.attemptId, p2pSessionId: input.p2pSessionId, routeGeneration: input.routeGeneration,
        p2pBindingDigest: input.p2pBindingDigest, relayConnectionEpoch: relayEpoch, signal: linked.signal,
      });
      void openPromise.then((late) => { if (openTimedOut) void this.#closeSession(late, false); }, () => undefined);
      const staged = await withP2pTimeout(this.#timers, openPromise, this.#prepareTimeoutMs, 'prepare_timeout');
      openResolved = true;

      const g2 = checkGuard();
      if (g2 !== null) {
        await this.#closeSession(staged, false);
        await this.#rollbackPending(pending, g2.abortReason, !pending.cancelledByWrite);
        return this.#abortResult(g2.abortReason, g2.reason, g2.code);
      }
      const sessionError = validateStagedProtocolSession(
        staged, input.routeGeneration, relayEpoch, baseline, this.#seenEpochs, this.#seenCommitEpochs,
        (id) => this.#multiplexer.hasKnownSessionId(id),
      );
      if (sessionError !== null) {
        await this.#closeSession(staged, false);
        await this.#rollbackPending(pending, sessionError, true);
        return this.#failPrepare(sessionError);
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
      const g3 = checkGuard();
      if (g3 !== null) {
        await this.#rollbackPending(pending, g3.abortReason, !pending.cancelledByWrite);
        return this.#abortResult(g3.abortReason, g3.reason, g3.code);
      }
      if (typeof shadow?.cursor !== 'string' || !shadow.cursor || shadow.capabilitySetDigest !== baseline.capabilitySetDigest) {
        await this.#rollbackPending(pending, 'capability_mismatch', true);
        return this.#failPrepare('capability_mismatch');
      }
      pending.shadowCursor = shadow.cursor;
      this.#publishSnapshot();
      return Object.freeze({ ok: true, connectionEpoch: staged.connectionEpoch, prepareToken });
    } catch (error) {
      if (!openResolved && error instanceof P2pTimeoutError) openTimedOut = true;
      const why = classifyHandoffError(this.#revokePending || this.#isClosedOrRevoked(), pending, error, linked.signal, 'prepare_timeout');
      await this.#rollbackPending(pending, why, !pending.cancelledByWrite);
      return this.#failPrepare(why);
    } finally {
      linked.dispose();
    }
  }

  async commit(input: P2pHandoffCommitInput): Promise<P2pHandoffCommitResult> {
    const pending = this.#pending;
    if (
      pending === null || pending.commitStarted || pending.stagedSession === null || pending.shadowCursor === null ||
      pending.prepareToken !== input.prepareToken || pending.p2pSessionId !== input.p2pSessionId ||
      pending.routeGeneration !== input.routeGeneration || pending.p2pBindingDigest !== input.p2pBindingDigest ||
      pending.stagedSession.connectionEpoch !== input.connectionEpoch
    ) {
      return Object.freeze({ ok: false, reason: 'direct_unavailable', rolledBack: true, code: 'handoff_commit_failed' });
    }
    pending.commitStarted = true;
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
    let activated = false;
    try {
      this.#phase = 'barrier';
      this.#multiplexer.setFenced(true);
      this.#writeFenceGeneration += 1;
      const fenceGen = this.#writeFenceGeneration;
      this.#publishSnapshot();

      const g1 = this.#guardPending(pending, 'barrier', this.#writeFenceGeneration === fenceGen, input.routeGeneration, linked.signal);
      if (g1 !== null) return await failCommit(g1.abortReason, g1.reason, g1.code, !pending.cancelledByWrite);
      const barrierLedger = await this.#scanDurableUnknowns(true);
      if (barrierLedger !== null) return await failCommit(this.#lastAbortReason, barrierLedger.reason, barrierLedger.code ?? 'handoff_commit_failed');
      const g2 = this.#guardPending(pending, 'barrier', this.#writeFenceGeneration === fenceGen, input.routeGeneration, linked.signal);
      if (g2 !== null) return await failCommit(g2.abortReason, g2.reason, g2.code, !pending.cancelledByWrite);

      const commitTokenDigest = deriveCommitTokenDigest({
        p2pSessionId: input.p2pSessionId, connectionEpoch: staged.commitConnectionEpoch,
        routeGeneration: input.routeGeneration, p2pBindingDigest: input.p2pBindingDigest,
        writeFenceGeneration: fenceGen,
      }, this.#sha256);

      this.#phase = 'committing';
      this.#publishSnapshot();
      const response = await withP2pTimeout(
        this.#timers,
        staged.sendCommit({
          p2pSessionId: input.p2pSessionId, connectionEpoch: staged.connectionEpoch,
          commitConnectionEpoch: staged.commitConnectionEpoch, routeGeneration: input.routeGeneration,
          p2pBindingDigest: input.p2pBindingDigest, writeFenceGeneration: fenceGen,
          commitTokenDigest, signal: linked.signal,
        }),
        this.#commitTimeoutMs,
        'commit_timeout',
      );
      const g3 = this.#guardPending(pending, 'committing', this.#writeFenceGeneration === fenceGen, input.routeGeneration, linked.signal);
      if (g3 !== null) return await failCommit(g3.abortReason, g3.reason, g3.code, !pending.cancelledByWrite);
      if (response?.confirmed !== true) return await failCommit('commit_rejected');
      if (response.commitTokenDigest !== commitTokenDigest) return await failCommit('commit_digest_mismatch');

      // Step 4: Activate atomically before notifying observers so observer throws cannot roll back.
      this.#multiplexer.promoteStagedToActive();
      this.#multiplexer.setFenced(false);
      this.#activeSession = staged;
      this.#lastCursor = pending.shadowCursor;
      this.#pending = null;
      this.#phase = 'direct_active';
      this.#fallbackReason = null;
      this.#lastAbortReason = 'none';
      activated = true;
    } catch (error) {
      if (!activated) {
        const why = classifyHandoffError(this.#revokePending || this.#isClosedOrRevoked(), pending, error, linked.signal, 'commit_timeout');
        return await failCommit(why, why === 'revoked' ? 'auth_invalidated' : 'direct_unavailable',
          why === 'commit_timeout' ? 'handoff_commit_timeout' : why === 'revoked' ? 'revoked' : 'handoff_commit_failed',
          !pending.cancelledByWrite);
      }
    } finally {
      linked.dispose();
    }
    this.#publishSnapshot();
    return Object.freeze({ ok: true, connectionEpoch: staged.connectionEpoch });
  }

  async rollback(input: P2pHandoffRollbackInput): Promise<void> {
    const pending = this.#pending;
    if (pending === null || pending.p2pSessionId !== input.p2pSessionId) return;
    if (input.prepareToken !== undefined ? pending.prepareToken !== input.prepareToken : pending.attemptId !== input.attemptId) return;
    await this.#rollbackPending(pending, pending.cancelledReason ?? 'aborted', !pending.cancelledByWrite);
  }

  async fallbackToRelay(input: P2pHandoffFallbackInput): Promise<void> {
    await this.triggerFallback(mapFallbackInputToReason({ reason: input.reason, code: input.code }));
  }

  async triggerFallback(reason: P2pFallbackReason): Promise<void> {
    if (reason === 'revoked') this.#revokePending = true;
    if (this.#fallbackPromise !== null) {
      if (!isPlannedFallbackReason(reason) && this.#drainEscalate !== null) this.#drainEscalate(reason);
      await this.#fallbackPromise;
      if (this.#revokePending && !this.#isClosedOrRevoked()) await this.triggerFallback('revoked');
      return;
    }
    if (this.#isClosedOrRevoked()) return;
    if (this.#activeSession?.role !== 'direct') {
      if (reason === 'revoked' || this.#revokePending) await this.#runSerializedFallback(() => this.#revokeAll());
      else if (this.#pending !== null) await this.#rollbackPending(this.#pending, 'aborted', true);
      return;
    }
    await this.#runSerializedFallback(() => this.#executeFallback(reason));
  }

  async dispatchWrite(operationId: string, payload: Uint8Array): Promise<P2pWriteDispatchResult> {
    const preGuard = this.#eligibleWrite(operationId);
    if (preGuard !== null) return preGuard;
    if ((await this.#ensureDurableHydrated()) === 'unavailable') {
      return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'read_only_reconciliation' });
    }
    const postHyd = this.#eligibleWrite(operationId);
    if (postHyd !== null) return postHyd;
    if (this.#pending !== null) this.notifyNewWriteStarted();

    const active = this.#activeSession;
    if (active === null) return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'no_active_session' });
    const authPre = checkWriteAuthority(this.#getAuthority(), active.role);
    if (authPre !== null) {
      await this.triggerFallback(authPre.fallback);
      return Object.freeze({ ok: false, operationId, status: 'rejected', reason: authPre.reason });
    }
    try { this.#multiplexer.assertCanDispatchBusinessWrite(active.role, active.connectionEpoch); } catch {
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
      } catch (error) {
        if (this.#unknownIds.has(operationId) || (error instanceof Error && error.message === 'write_outcome_unknown')) {
          return await this.#handleAmbiguousWrite(operationId, active.role, 'ledger_failed', false);
        }
        this.#finishLocalWrite(operationId, 'rejected');
        return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'ledger_failed' });
      }
    }
    const postRec = await this.#postRecordWriteGuard(operationId, active);
    if (postRec !== null) return postRec;

    entry.dispatchedToWire = true;
    try {
      const response = await active.sendBusinessWrite({ operationId, payload: Uint8Array.from(payload) });
      this.#inFlight.delete(operationId);
      if (this.#unknownIds.has(operationId)) {
        this.#notifyDrainIfEmpty();
        this.#publishSnapshot();
        return Object.freeze({ ok: false, operationId, status: 'outcome_unknown', reason: 'transport_failed' });
      }
      if (!isValidWriteResponseStatus(response?.status)) return await this.#handleAmbiguousWrite(operationId, active.role, 'transport_failed');
      if (this.#ledger.settleWrite) {
        try { await this.#ledger.settleWrite(operationId, response.status); } catch {
          return await this.#handleAmbiguousWrite(operationId, active.role, 'ledger_failed');
        }
      }
      if (!this.#unknownIds.has(operationId)) this.#writeStatuses.set(operationId, response.status);
      this.#notifyDrainIfEmpty();
      this.#publishSnapshot();
      return Object.freeze({ ok: true, operationId, status: response.status, path: active.role, connectionEpoch: active.connectionEpoch });
    } catch {
      return await this.#handleAmbiguousWrite(operationId, active.role, 'transport_failed');
    }
  }

  async queryOperationStatus(operationId: string): Promise<P2pOperationStatusResult> {
    if (this.#isClosedOrRevoked() || this.#revokePending) return Object.freeze({ ok: false, operationId, reason: 'revoked' });
    const active = this.#activeSession;
    if (active === null || !this.#multiplexer.canDispatchOperationStatusQuery(active.role, active.connectionEpoch)) {
      return Object.freeze({ ok: false, operationId, reason: 'no_active_session' });
    }
    try {
      const res = await active.sendOperationStatusQuery({ operationId });
      if (!isValidOperationQueryStatus(res?.status)) return Object.freeze({ ok: false, operationId, reason: 'query_failed' });
      return Object.freeze({ ok: true, operationId, status: res.status, path: active.role });
    } catch {
      return Object.freeze({ ok: false, operationId, reason: 'query_failed' });
    }
  }

  async #runSerializedFallback(fn: () => Promise<void>): Promise<void> {
    const task = fn();
    this.#fallbackPromise = task;
    try { await task; } finally {
      if (this.#fallbackPromise === task) this.#fallbackPromise = null;
      this.#drainEscalate = null;
      this.#drainSettledNotify = null;
    }
  }

  async #executeFallback(initialReason: P2pFallbackReason): Promise<void> {
    let reason = initialReason;
    const directSession = this.#activeSession;
    const standbyRelay = this.#multiplexer.standbySession;
    this.#multiplexer.setFenced(true);
    this.#fallbackReason = reason;
    this.#pending = null;
    if (reason === 'revoked' || this.#revokePending || this.#getAuthority().revoked) { await this.#revokeAll(); return; }
    this.#phase = 'draining_to_relay';
    this.#publishSnapshot();

    if (isPlannedFallbackReason(reason) && this.#directInFlightIds().length > 0) {
      const escalated = await this.#waitForDirectDrain();
      if (escalated !== null) reason = escalated;
      this.#fallbackReason = reason;
      if (reason === 'revoked' || this.#revokePending || this.#getAuthority().revoked) { await this.#revokeAll(); return; }
    }
    for (const opId of this.#directInFlightIds()) {
      this.#inFlight.delete(opId);
      await this.#markOperationUnknown(opId);
    }
    if (this.#revokePending || this.#getAuthority().revoked) { await this.#revokeAll(); return; }
    const ledgerUnknowns = await this.#readUnknownsQuietly();
    if (this.#revokePending || this.#getAuthority().revoked) { await this.#revokeAll(); return; }
    const readOnly = this.#unknownIds.size > 0 || ledgerUnknowns === 'unavailable';

    if (directSession !== null) await this.#closeSession(directSession, true);
    this.#multiplexer.clearActive();
    if (standbyRelay !== null) await this.#closeSession(standbyRelay, true);
    this.#multiplexer.clearStandby();
    if (this.#revokePending || this.#getAuthority().revoked) { await this.#revokeAll(); return; }

    const prevEpoch = directSession?.connectionEpoch ?? standbyRelay?.connectionEpoch ?? null;
    const abort = new AbortController();
    let freshRelay: P2pProtocolSessionHandle | null = null;
    let openTimedOut = false;
    let openResolved = false;
    let installed = false;
    try {
      const openPromise = this.#sessionFactory.openFreshRelaySession({ previousEpoch: prevEpoch, reason: 'fallback', signal: abort.signal });
      void openPromise.then((late) => { if (openTimedOut) void this.#closeSession(late, false); }, () => undefined);
      freshRelay = await withP2pTimeout(this.#timers, openPromise, this.#fallbackResyncTimeoutMs, 'fallback_open_timeout');
      openResolved = true;
      if (this.#revokePending || this.#getAuthority().revoked) { await this.#closeSession(freshRelay, false); await this.#revokeAll(); return; }
      if (!isValidFallbackRelaySession(freshRelay, this.#seenEpochs, (id) => this.#multiplexer.hasKnownSessionId(id))) {
        await this.#closeSession(freshRelay, false);
        throw new Error('fallback_relay_epoch_invalid');
      }
      this.#recordSeenEpoch(freshRelay);
      const snapshot = await withP2pTimeout(this.#timers, freshRelay.shadowResync({ cursor: null, signal: abort.signal }), this.#fallbackResyncTimeoutMs, 'fallback_resync_timeout');
      if (this.#revokePending || this.#getAuthority().revoked) { await this.#closeSession(freshRelay, false); await this.#revokeAll(); return; }
      if (typeof snapshot?.cursor !== 'string' || !snapshot.cursor || snapshot.capabilitySetDigest !== freshRelay.capabilitySetDigest) {
        await this.#closeSession(freshRelay, false);
        throw new Error('fallback_snapshot_invalid');
      }
      this.#multiplexer.installActive(freshRelay, readOnly ? 'read_only_reconciliation' : 'active');
      this.#multiplexer.setFenced(false);
      this.#activeSession = freshRelay;
      this.#lastCursor = snapshot.cursor;
      this.#phase = readOnly ? 'read_only_reconciliation' : 'relay_active';
      installed = true;
    } catch (error) {
      if (!openResolved && error instanceof P2pTimeoutError) openTimedOut = true;
      abort.abort();
      if (!installed) {
        this.#activeSession = null;
        this.#multiplexer.setFenced(false);
        this.#phase = this.#revokePending ? 'revoked' : readOnly ? 'read_only_reconciliation' : 'rolled_back';
      }
    }
    this.#publishSnapshot();
    safeNotify(() => this.#onFallbackComplete?.(reason, this.#snapshot));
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
    this.#revokePending = true;
    this.#phase = 'revoked';
    this.#fallbackReason = 'revoked';
    this.#lastAbortReason = 'revoked';
    this.#multiplexer.setFenced(true);
    const pending = this.#pending;
    this.#pending = null;
    pending?.abortController.abort();
    this.#publishSnapshot();
    for (const opId of [...this.#inFlight.keys()]) {
      const entry = this.#inFlight.get(opId);
      this.#inFlight.delete(opId);
      if (entry?.dispatchedToWire) await this.#markOperationUnknown(opId);
    }
    const closedIds = new Set<string>();
    for (const session of [pending?.stagedSession ?? null, this.#multiplexer.stagedSession, this.#multiplexer.activeSession, this.#multiplexer.standbySession]) {
      if (session === null || closedIds.has(session.sessionId)) continue;
      closedIds.add(session.sessionId);
      await this.#closeSession(session, true);
    }
    this.#multiplexer.clearStaged();
    this.#multiplexer.clearStandby();
    this.#multiplexer.clearActive();
    this.#multiplexer.setFenced(false);
    this.#activeSession = null;
    this.#publishSnapshot();
  }

  async #handleUnexpectedRelayClose(): Promise<void> {
    if (this.#pending !== null) { this.#pending.abortController.abort(); void this.#rollbackPending(this.#pending, 'aborted', true); }
    for (const [opId, entry] of [...this.#inFlight.entries()]) {
      this.#inFlight.delete(opId);
      if (entry.role === 'relay' && entry.dispatchedToWire) await this.#markOperationUnknown(opId);
    }
    this.#activeSession = null;
    if (!this.#isClosedOrRevoked()) this.#phase = this.#unknownIds.size > 0 ? 'read_only_reconciliation' : 'rolled_back';
    this.#publishSnapshot();
  }

  async #rollbackPending(pending: PendingHandoffState, reason: P2pHandoffAbortReason, updateRolledBack: boolean): Promise<void> {
    if (pending.rollbackPromise !== null) { await pending.rollbackPromise; return; }
    pending.rollbackPromise = (async (): Promise<void> => {
      if (this.#pending === pending) this.#pending = null;
      pending.abortController.abort();
      this.#multiplexer.setFenced(false);
      const staged = pending.stagedSession;
      pending.stagedSession = null;
      this.#multiplexer.clearStaged();
      if (staged !== null) await this.#closeSession(staged, false);
      if (!this.#isClosedOrRevoked() && !this.#revokePending) this.#lastAbortReason = reason;
      if (this.#phase === 'preparing' || this.#phase === 'barrier' || this.#phase === 'committing') {
        this.#phase = this.#unknownIds.size > 0 || this.#multiplexer.relayMode === 'read_only_reconciliation'
          ? 'read_only_reconciliation' : updateRolledBack ? 'rolled_back' : 'relay_active';
      }
      this.#publishSnapshot();
    })();
    this.#trackClose(pending.rollbackPromise);
    await pending.rollbackPromise;
  }

  async #closeSession(session: P2pProtocolSessionHandle, tracked: boolean): Promise<void> {
    const task = (async (): Promise<void> => {
      const closeRes = await closeProtocolSessionWithResult(session);
      if (tracked) {
        const outcome = this.#multiplexer.handleSessionClosed(session.sessionId, closeRes);
        if (!outcome.matched && !closeRes.ok) this.#multiplexer.recordCloseFailure(closeRes);
      } else {
        this.#multiplexer.recordCloseFailure(closeRes);
      }
      if (!closeRes.ok) this.#cleanupPoisoned = true;
    })();
    this.#trackClose(task);
    await task;
  }

  #trackClose(task: Promise<void>): void {
    const tracked = task.then(() => undefined, () => undefined);
    this.#pendingCloses.add(tracked);
    void tracked.finally(() => { this.#pendingCloses.delete(tracked); });
  }

  async #readLedgerIds(): Promise<readonly string[]> {
    const ids = validateUnknownOperationIds(await this.#ledger.loadUnknownOperationIds());
    this.#hydrated = true;
    if (ids.length > 0) this.#recordUnknownIds(ids);
    return ids;
  }

  async #ensureDurableHydrated(): Promise<'ok' | 'unknowns' | 'unavailable'> {
    if (this.#hydrated) return this.#unknownIds.size > 0 ? 'unknowns' : 'ok';
    if (this.#hydrationPromise !== null) return this.#hydrationPromise;
    this.#hydrationPromise = (async () => {
      try {
        const ids = await this.#readLedgerIds();
        if (ids.length === 0) return 'ok';
        this.#enterReadOnlyState('write_outcome_unknown');
        return 'unknowns';
      } catch {
        this.#enterReadOnlyState('recovery_unavailable');
        return 'unavailable';
      } finally { this.#hydrationPromise = null; }
    })();
    return this.#hydrationPromise;
  }

  #enterReadOnlyState(abortReason: P2pHandoffAbortReason): void {
    this.#multiplexer.setActiveMode('read_only_reconciliation');
    if (!this.#isClosedOrRevoked() && this.#phase !== 'draining_to_relay') this.#phase = 'read_only_reconciliation';
    this.#lastAbortReason = abortReason;
    this.#publishSnapshot();
  }

  async #scanDurableUnknowns(isCommit: boolean): Promise<Extract<P2pHandoffPrepareResult, { ok: false }> | null> {
    const code: P2pDiagnosticCode = isCommit ? 'handoff_commit_failed' : 'handoff_prepare_failed';
    try {
      const ids = await this.#readLedgerIds();
      if (ids.length === 0) return null;
      this.#multiplexer.setActiveMode('read_only_reconciliation');
      if (this.#phase === 'relay_active' || this.#phase === 'rolled_back') this.#phase = 'read_only_reconciliation';
      return this.#abortResult('write_outcome_unknown', 'direct_unavailable', code);
    } catch { return this.#abortResult('recovery_unavailable', 'direct_unavailable', code); }
  }

  async #readUnknownsQuietly(): Promise<'ok' | 'unavailable'> {
    try { await this.#readLedgerIds(); return 'ok'; } catch { return 'unavailable'; }
  }

  async #postRecordWriteGuard(operationId: string, active: P2pProtocolSessionHandle): Promise<Extract<P2pWriteDispatchResult, { ok: false }> | null> {
    const stateErr = checkPostRecordWriteState({
      operationId, active, currentActiveSessionId: this.#activeSession?.sessionId ?? null,
      unknownIds: this.#unknownIds, phase: this.#phase, revokePending: this.#revokePending,
      relayMode: this.#multiplexer.relayMode, isFenced: this.#multiplexer.isFenced, authority: this.#getAuthority(),
    });
    if (stateErr !== null) {
      if (stateErr.status === 'outcome_unknown') {
        this.#inFlight.delete(operationId); this.#notifyDrainIfEmpty(); this.#publishSnapshot();
        return Object.freeze({ ok: false, operationId, status: 'outcome_unknown', reason: 'transport_failed' });
      }
      await this.#settleRejectedLocal(operationId);
      if (stateErr.fallback) void this.triggerFallback(stateErr.fallback);
      return Object.freeze({ ok: false, operationId, status: 'rejected', reason: stateErr.reason });
    }
    try { this.#multiplexer.assertCanDispatchBusinessWrite(active.role, active.connectionEpoch); return null; } catch {
      await this.#settleRejectedLocal(operationId);
      return Object.freeze({ ok: false, operationId, status: 'rejected', reason: 'read_only_reconciliation' });
    }
  }

  async #handleAmbiguousWrite(operationId: string, role: P2pSessionRole, reason: 'ledger_failed' | 'transport_failed', escalateDirect = true): Promise<P2pWriteDispatchResult> {
    this.#inFlight.delete(operationId);
    await this.#markOperationUnknown(operationId);
    if (role === 'direct' && escalateDirect) {
      if (this.#drainEscalate !== null) this.#drainEscalate('protocol_error');
      else if (this.#fallbackPromise === null) void this.triggerFallback('protocol_error');
    } else if (role === 'relay' && !this.#isClosedOrRevoked() && !this.#revokePending) {
      this.#phase = 'read_only_reconciliation';
      this.#multiplexer.setActiveMode('read_only_reconciliation');
    }
    this.#notifyDrainIfEmpty();
    this.#publishSnapshot();
    return Object.freeze({ ok: false, operationId, status: 'outcome_unknown', reason });
  }

  #guardPending(pending: PendingHandoffState, expectedPhase: 'preparing' | 'barrier' | 'committing', fenceMatches: boolean, routeGeneration: number, signal: AbortSignal) {
    return checkPendingHandoffGuard({
      phase: this.#phase, expectedPhase, revokePending: this.#revokePending, cleanupPoisoned: this.#cleanupPoisoned,
      pendingMatches: this.#pending === pending, pending, signal, fenceMatches, activeSession: this.#activeSession,
      unknownCount: this.#unknownIds.size, inFlightCount: this.#inFlight.size, authority: this.#getAuthority(), routeGeneration,
    });
  }

  #eligibleWrite(operationId: string) {
    return checkWriteEligibility({ operationId, unknownIds: this.#unknownIds, inFlight: this.#inFlight, phase: this.#phase, revokePending: this.#revokePending, relayMode: this.#multiplexer.relayMode });
  }

  #settleRejectedLocal = async (operationId: string): Promise<void> => {
    if (!this.#unknownIds.has(operationId) && this.#ledger.settleWrite) await this.#ledger.settleWrite(operationId, 'rejected').catch(() => undefined);
    this.#finishLocalWrite(operationId, 'rejected');
  };
  #recordUnknownIds(ids: readonly string[]): void { for (const id of ids) { this.#unknownIds.add(id); this.#writeStatuses.set(id, 'outcome_unknown'); } }
  async #markOperationUnknown(operationId: string): Promise<void> {
    this.#unknownIds.add(operationId); this.#writeStatuses.set(operationId, 'outcome_unknown');
    try { await this.#ledger.markOutcomeUnknown(operationId); } catch { /* retain in-memory lock */ }
  }
  #recordSeenEpoch(session: P2pProtocolSessionHandle): void {
    this.#seenEpochs.add(session.connectionEpoch);
    if (Number.isSafeInteger(session.commitConnectionEpoch) && session.commitConnectionEpoch >= 1) this.#seenCommitEpochs.add(session.commitConnectionEpoch);
  }
  #finishLocalWrite(operationId: string, status: 'rejected'): void {
    this.#inFlight.delete(operationId);
    if (!this.#unknownIds.has(operationId)) this.#writeStatuses.set(operationId, status);
    this.#notifyDrainIfEmpty(); this.#publishSnapshot();
  }
  #isClosedOrRevoked(): boolean { return isClosedOrRevokedPhase(this.#phase); }
  #directInFlightIds(): string[] { return [...this.#inFlight.values()].filter((e) => e.role === 'direct' && e.dispatchedToWire).map((e) => e.operationId); }
  #notifyDrainIfEmpty(): void { if (this.#drainSettledNotify !== null && this.#directInFlightIds().length === 0) this.#drainSettledNotify(); }
  #failPrepare(abortReason: P2pHandoffAbortReason): Extract<P2pHandoffPrepareResult, { ok: false }> {
    const m = mapPrepareAbortReason(abortReason); return this.#abortResult(m.abortReason, m.reason, m.code);
  }
  #abortResult(abortReason: P2pHandoffAbortReason, reason: P2pStayOnRelayReason, code: P2pDiagnosticCode): Extract<P2pHandoffPrepareResult, { ok: false }> {
    if (!this.#isClosedOrRevoked() && !this.#revokePending) this.#lastAbortReason = abortReason;
    this.#publishSnapshot(); return Object.freeze({ ok: false, reason, code });
  }
  #abortCommitResult(abortReason: P2pHandoffAbortReason, reason: P2pStayOnRelayReason, code: P2pDiagnosticCode): Extract<P2pHandoffCommitResult, { ok: false }> {
    if (!this.#isClosedOrRevoked() && !this.#revokePending) this.#lastAbortReason = abortReason;
    this.#publishSnapshot(); return Object.freeze({ ok: false, reason, rolledBack: true, code });
  }
  #buildSnapshot(at: number): P2pHandoffSnapshot {
    return buildHandoffSnapshot({
      phase: this.#phase, activeSession: this.#activeSession, relayMode: this.#multiplexer.relayMode,
      directMode: this.#multiplexer.directMode, writeFenceGeneration: this.#writeFenceGeneration,
      inFlight: this.#inFlight, unknownIds: this.#unknownIds, writeStatuses: this.#writeStatuses,
      fallbackReason: this.#fallbackReason, lastAbortReason: this.#lastAbortReason,
      cleanupPoisoned: this.#cleanupPoisoned, closeFailures: this.#multiplexer.closeFailures,
      lastCursor: this.#lastCursor, at,
    });
  }
  #publishSnapshot(): void { this.#snapshot = this.#buildSnapshot(this.#now()); safeNotify(() => this.#onSnapshot?.(this.#snapshot)); }
}
