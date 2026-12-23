import type {
  P2pFrameDecision,
  P2pFrameRejectReason,
  P2pInboundFrameDescriptor,
  P2pProtocolSessionHandle,
  P2pSessionCloseResult,
  P2pSessionMode,
  P2pSessionRole,
} from './p2pHandoffTypes';

const MAX_RETIRED_SESSION_IDS = 512;

export class P2pMultiplexerError extends Error {
  readonly reason: P2pFrameRejectReason;

  constructor(reason: P2pFrameRejectReason, detail?: string) {
    super(detail ? `${reason}:${detail}` : reason);
    this.name = 'P2pMultiplexerError';
    this.reason = reason;
  }
}

type SlotKind = 'active' | 'staged' | 'standby';

interface TrackedSessionSlot {
  readonly session: P2pProtocolSessionHandle;
  mode: P2pSessionMode;
  lastControlSequence: number;
  lastBusinessSequence: number;
}

export interface P2pSessionCloseDispatchOutcome {
  readonly matched: boolean;
  readonly slot: SlotKind | null;
  readonly closeResult: P2pSessionCloseResult;
}

export interface P2pPromotionOutcome {
  readonly activated: P2pProtocolSessionHandle;
  readonly demoted: P2pProtocolSessionHandle | null;
}

function assertValidSessionHandle(session: P2pProtocolSessionHandle): void {
  if (
    !session ||
    (session.role !== 'relay' && session.role !== 'direct') ||
    session.protocolVersion !== 1 ||
    typeof session.sessionId !== 'string' ||
    session.sessionId.length === 0 ||
    typeof session.connectionEpoch !== 'string' ||
    session.connectionEpoch.length === 0 ||
    !Number.isSafeInteger(session.routeGeneration) ||
    session.routeGeneration < 1
  ) {
    throw new P2pMultiplexerError('inactive_session', 'invalid_session_handle');
  }
}

export async function closeProtocolSessionWithResult(
  session: P2pProtocolSessionHandle,
): Promise<P2pSessionCloseResult> {
  try {
    const result = await session.closeWithResult();
    if (result && typeof result.ok === 'boolean') {
      return Object.freeze({
        ok: result.ok,
        ...(Object.hasOwn(result, 'error') ? { error: result.error } : {}),
        ...(Object.hasOwn(result, 'secureError') ? { secureError: result.secureError } : {}),
        ...(Object.hasOwn(result, 'underlyingError')
          ? { underlyingError: result.underlyingError }
          : {}),
      });
    }
    return Object.freeze({ ok: false, error: new Error('invalid_close_result') });
  } catch (error) {
    return Object.freeze({ ok: false, error });
  }
}

/**
 * Epoch-bound single-active-writer session multiplexer implementing ADR 0041 §7.
 * Holds at most one active business session, one quarantined staged P2P session,
 * and one warm standby/control Relay session.
 */
export class P2pSessionMultiplexer {
  #active: TrackedSessionSlot | null = null;
  #staged: TrackedSessionSlot | null = null;
  #standby: TrackedSessionSlot | null = null;
  #fenced = false;
  readonly #retiredSessionIds = new Set<string>();
  readonly #closeFailures: P2pSessionCloseResult[] = [];

  get activeSession(): P2pProtocolSessionHandle | null {
    return this.#active?.session ?? null;
  }

  get stagedSession(): P2pProtocolSessionHandle | null {
    return this.#staged?.session ?? null;
  }

  get standbySession(): P2pProtocolSessionHandle | null {
    return this.#standby?.session ?? null;
  }

  get isFenced(): boolean {
    return this.#fenced;
  }

  get closeFailures(): readonly P2pSessionCloseResult[] {
    return Object.freeze([...this.#closeFailures]);
  }

  get relayMode(): P2pSessionMode {
    if (this.#active?.session.role === 'relay') return this.#active.mode;
    if (this.#standby?.session.role === 'relay') return this.#standby.mode;
    return 'closed';
  }

  get directMode(): P2pSessionMode {
    if (this.#active?.session.role === 'direct') return this.#active.mode;
    if (this.#staged?.session.role === 'direct') return this.#staged.mode;
    return 'closed';
  }

  setFenced(fenced: boolean): void {
    this.#fenced = fenced;
  }

  hasKnownSessionId(sessionId: string): boolean {
    return (
      this.#retiredSessionIds.has(sessionId) ||
      this.#findSlotBySessionId(sessionId) !== null
    );
  }

  installActive(
    session: P2pProtocolSessionHandle,
    mode: 'active' | 'read_only_reconciliation' = 'active',
  ): P2pProtocolSessionHandle | null {
    assertValidSessionHandle(session);
    if (this.#retiredSessionIds.has(session.sessionId)) {
      throw new P2pMultiplexerError('closed_session', 'retired_session_id');
    }
    const collided = this.#findSlotKindBySessionId(session.sessionId);
    if (collided !== null && collided !== 'active') {
      throw new P2pMultiplexerError('inactive_session', 'session_id_collision');
    }
    const previous = this.#active?.session ?? null;
    if (previous !== null && previous.sessionId !== session.sessionId) {
      this.#retireSessionId(previous.sessionId);
    }
    this.#active = {
      session,
      mode,
      lastControlSequence: 0,
      lastBusinessSequence: 0,
    };
    return previous;
  }

  setActiveMode(mode: 'active' | 'read_only_reconciliation'): void {
    if (this.#active === null) return;
    this.#active.mode = mode;
  }

  installStaged(session: P2pProtocolSessionHandle): P2pProtocolSessionHandle | null {
    assertValidSessionHandle(session);
    if (session.role !== 'direct') {
      throw new P2pMultiplexerError('inactive_session', 'staged_requires_direct');
    }
    if (this.#active === null || this.#active.session.role !== 'relay') {
      throw new P2pMultiplexerError('inactive_session', 'staged_requires_active_relay');
    }
    if (this.#retiredSessionIds.has(session.sessionId)) {
      throw new P2pMultiplexerError('closed_session', 'retired_session_id');
    }
    const collided = this.#findSlotKindBySessionId(session.sessionId);
    if (collided !== null && collided !== 'staged') {
      throw new P2pMultiplexerError('inactive_session', 'session_id_collision');
    }
    if (session.connectionEpoch === this.#active.session.connectionEpoch) {
      throw new P2pMultiplexerError('stale_epoch', 'staged_epoch_matches_active');
    }
    const previous = this.#staged?.session ?? null;
    if (previous !== null && previous.sessionId !== session.sessionId) {
      this.#retireSessionId(previous.sessionId);
    }
    this.#staged = {
      session,
      mode: 'staged_quarantined',
      lastControlSequence: 0,
      lastBusinessSequence: 0,
    };
    return previous;
  }

  promoteStagedToActive(): P2pPromotionOutcome {
    if (this.#staged === null) {
      throw new P2pMultiplexerError('inactive_session', 'no_staged_session');
    }
    if (this.#active === null || this.#active.session.role !== 'relay') {
      throw new P2pMultiplexerError('inactive_session', 'no_active_relay');
    }
    if (this.#active.mode === 'read_only_reconciliation') {
      throw new P2pMultiplexerError('inactive_session', 'read_only_reconciliation');
    }
    const promotedSlot = this.#staged;
    const previousActiveSlot = this.#active;
    const previousStandby = this.#standby?.session ?? null;
    if (previousStandby !== null && previousStandby.sessionId !== previousActiveSlot.session.sessionId) {
      this.#retireSessionId(previousStandby.sessionId);
    }
    this.#staged = null;
    this.#active = {
      session: promotedSlot.session,
      mode: 'active',
      // Preserve control sequence across promotion to block control replay;
      // business sequence starts at 0 because staged quarantined all business frames.
      lastControlSequence: promotedSlot.lastControlSequence,
      lastBusinessSequence: 0,
    };
    // Preserve demoted Relay's sequence counters so prior control frames are rejected as duplicates.
    this.#standby = {
      session: previousActiveSlot.session,
      mode: 'standby_control',
      lastControlSequence: previousActiveSlot.lastControlSequence,
      lastBusinessSequence: previousActiveSlot.lastBusinessSequence,
    };
    return Object.freeze({
      activated: promotedSlot.session,
      demoted: this.#standby.session,
    });
  }

  clearStaged(): P2pProtocolSessionHandle | null {
    const previous = this.#staged?.session ?? null;
    this.#staged = null;
    if (previous !== null) this.#retireSessionId(previous.sessionId);
    return previous;
  }

  clearStandby(): P2pProtocolSessionHandle | null {
    const previous = this.#standby?.session ?? null;
    this.#standby = null;
    if (previous !== null) this.#retireSessionId(previous.sessionId);
    return previous;
  }

  clearActive(): P2pProtocolSessionHandle | null {
    const previous = this.#active?.session ?? null;
    this.#active = null;
    if (previous !== null) this.#retireSessionId(previous.sessionId);
    return previous;
  }

  assertCanDispatchBusinessWrite(role: P2pSessionRole, connectionEpoch: string): void {
    if (this.#active === null) {
      throw new P2pMultiplexerError('inactive_session', 'no_active_session');
    }
    if (
      this.#standby !== null &&
      this.#standby.session.role === role &&
      this.#standby.session.connectionEpoch === connectionEpoch
    ) {
      throw new P2pMultiplexerError('standby_business_frame');
    }
    if (
      this.#staged !== null &&
      this.#staged.session.role === role &&
      this.#staged.session.connectionEpoch === connectionEpoch
    ) {
      throw new P2pMultiplexerError('quarantined_business_frame');
    }
    if (this.#active.mode === 'read_only_reconciliation') {
      throw new P2pMultiplexerError('inactive_session', 'read_only_reconciliation');
    }
    if (this.#fenced) {
      throw new P2pMultiplexerError('inactive_session', 'write_fenced');
    }
    if (this.#active.session.role !== role) {
      throw new P2pMultiplexerError('inactive_session', 'role_mismatch');
    }
    if (this.#active.session.connectionEpoch !== connectionEpoch) {
      throw new P2pMultiplexerError('stale_epoch');
    }
  }

  canDispatchOperationStatusQuery(role: P2pSessionRole, connectionEpoch: string): boolean {
    if (this.#active === null) return false;
    if (this.#active.mode !== 'active' && this.#active.mode !== 'read_only_reconciliation') {
      return false;
    }
    return (
      this.#active.session.role === role &&
      this.#active.session.connectionEpoch === connectionEpoch
    );
  }

  classifyFrame(frame: P2pInboundFrameDescriptor): P2pFrameDecision {
    if (this.#retiredSessionIds.has(frame.sessionId)) {
      return Object.freeze({ status: 'rejected', reason: 'closed_session' });
    }
    const slot = this.#findSlotBySessionId(frame.sessionId);
    if (slot === null) {
      return Object.freeze({ status: 'rejected', reason: 'closed_session' });
    }
    if (slot.session.role !== frame.role) {
      return Object.freeze({ status: 'rejected', reason: 'inactive_session' });
    }
    if (
      !Number.isSafeInteger(frame.routeGeneration) ||
      frame.routeGeneration !== slot.session.routeGeneration
    ) {
      return Object.freeze({ status: 'rejected', reason: 'stale_generation' });
    }
    if (slot.mode === 'staged_quarantined') {
      if (frame.isBusinessFrame || !frame.isControlFrame) {
        return Object.freeze({ status: 'rejected', reason: 'quarantined_business_frame' });
      }
      return this.#checkEpochAndSequence(slot, frame);
    }
    if (slot.mode === 'standby_control') {
      if (frame.isBusinessFrame || !frame.isControlFrame) {
        return Object.freeze({ status: 'rejected', reason: 'standby_business_frame' });
      }
      return this.#checkEpochAndSequence(slot, frame);
    }
    if (slot.mode === 'closed') {
      return Object.freeze({ status: 'rejected', reason: 'closed_session' });
    }
    if (slot.mode === 'read_only_reconciliation' && (frame.isBusinessFrame || !frame.isControlFrame)) {
      return Object.freeze({ status: 'rejected', reason: 'inactive_session' });
    }
    return this.#checkEpochAndSequence(slot, frame);
  }

  handleSessionClosed(
    sessionId: string,
    closeResult: P2pSessionCloseResult,
  ): P2pSessionCloseDispatchOutcome {
    const normalized = Object.freeze({
      ok: closeResult.ok === true,
      ...(Object.hasOwn(closeResult, 'error') ? { error: closeResult.error } : {}),
      ...(Object.hasOwn(closeResult, 'secureError')
        ? { secureError: closeResult.secureError }
        : {}),
      ...(Object.hasOwn(closeResult, 'underlyingError')
        ? { underlyingError: closeResult.underlyingError }
        : {}),
    });
    const kind = this.#findSlotKindBySessionId(sessionId);
    if (kind === null) {
      return Object.freeze({ matched: false, slot: null, closeResult: normalized });
    }
    if (kind === 'active') this.#active = null;
    else if (kind === 'staged') this.#staged = null;
    else this.#standby = null;
    this.#retireSessionId(sessionId);
    if (!normalized.ok) this.#closeFailures.push(normalized);
    return Object.freeze({ matched: true, slot: kind, closeResult: normalized });
  }

  recordCloseFailure(closeResult: P2pSessionCloseResult): void {
    if (closeResult.ok) return;
    this.#closeFailures.push(
      Object.freeze({
        ok: false,
        ...(Object.hasOwn(closeResult, 'error') ? { error: closeResult.error } : {}),
        ...(Object.hasOwn(closeResult, 'secureError')
          ? { secureError: closeResult.secureError }
          : {}),
        ...(Object.hasOwn(closeResult, 'underlyingError')
          ? { underlyingError: closeResult.underlyingError }
          : {}),
      }),
    );
  }

  #checkEpochAndSequence(
    slot: TrackedSessionSlot,
    frame: P2pInboundFrameDescriptor,
  ): P2pFrameDecision {
    if (frame.connectionEpoch !== slot.session.connectionEpoch) {
      return Object.freeze({ status: 'rejected', reason: 'stale_epoch' });
    }
    if (!Number.isSafeInteger(frame.sequence) || frame.sequence < 1) {
      return Object.freeze({ status: 'rejected', reason: 'invalid_sequence' });
    }
    const isControlOnly = frame.isControlFrame && !frame.isBusinessFrame;
    const lastSequence = isControlOnly ? slot.lastControlSequence : slot.lastBusinessSequence;
    if (frame.sequence <= lastSequence) {
      return Object.freeze({
        status: 'duplicate',
        sequence: frame.sequence,
        sessionRole: frame.role,
      });
    }
    const expectedSequence = lastSequence + 1;
    if (frame.sequence > expectedSequence) {
      return Object.freeze({
        status: 'resync_required',
        sessionRole: frame.role,
        expectedSequence,
        receivedSequence: frame.sequence,
      });
    }
    if (isControlOnly) slot.lastControlSequence = frame.sequence;
    else slot.lastBusinessSequence = frame.sequence;
    return Object.freeze({
      status: 'accepted',
      sequence: frame.sequence,
      sessionRole: frame.role,
      connectionEpoch: frame.connectionEpoch,
    });
  }

  #findSlotBySessionId(sessionId: string): TrackedSessionSlot | null {
    if (this.#active?.session.sessionId === sessionId) return this.#active;
    if (this.#staged?.session.sessionId === sessionId) return this.#staged;
    if (this.#standby?.session.sessionId === sessionId) return this.#standby;
    return null;
  }

  #findSlotKindBySessionId(sessionId: string): SlotKind | null {
    if (this.#active?.session.sessionId === sessionId) return 'active';
    if (this.#staged?.session.sessionId === sessionId) return 'staged';
    if (this.#standby?.session.sessionId === sessionId) return 'standby';
    return null;
  }

  #retireSessionId(sessionId: string): void {
    this.#retiredSessionIds.delete(sessionId);
    this.#retiredSessionIds.add(sessionId);
    while (this.#retiredSessionIds.size > MAX_RETIRED_SESSION_IDS) {
      const oldest = this.#retiredSessionIds.values().next().value;
      if (oldest === undefined) break;
      this.#retiredSessionIds.delete(oldest);
    }
  }
}
