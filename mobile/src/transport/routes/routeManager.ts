import type { MobileRouteDescriptor } from '../../security/contracts';
import {
  initialRouteHealth,
  normalizeConfiguredRoutes,
  orderRouteCandidates,
  validateRoutePolicy,
} from './routeSelection';
import {
  DEFAULT_ROUTE_POLICY,
  type RouteBlockReason,
  type RouteConnectionResult,
  type RouteDiagnostic,
  type RouteFrame,
  type RouteFrameResult,
  type RouteHealth,
  type RouteManagerOptions,
  type RouteManagerPhase,
  type RouteManagerState,
  type RoutePolicy,
  type RouteSession,
  type RouteSwitchResult,
  type RouteSwitchOptions,
  type RouteWriteState,
} from './types';
import {
  blockedReasonForWrites, closeDiagnosticCode, failedRouteHealth, failureCode,
  healthyRouteHealth, isOperationId, validateSession, validateSnapshot,
  validatedOperationIds, withRouteTimeout,
  type ActiveRouteTransition,
  type RouteTransitionLock,
} from './routeManagerGuards';
import { RouteCapabilityTracker } from './routeCapabilityTracker';
import { RouteSessionCloser } from './routeSessionCloser';
export { routeKeyFor } from './routeSelection';
const DEFAULT_MAX_DIAGNOSTICS = 100;
const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;

/**
 * Coordinates configured SSH and Relay routes without owning any gateway
 * protocol state. Every dial receives a new generation and must authenticate
 * again; a successful route change always establishes a fresh cursor snapshot.
 */
export class GatewayRouteManager {
  private readonly routes: readonly {
    readonly routeKey: string;
    readonly route: MobileRouteDescriptor;
  }[];
  private readonly policy: RoutePolicy;
  private readonly connector: RouteManagerOptions['connector'];
  private readonly now: () => number;
  private readonly maxDiagnostics: number;
  private readonly disposeTimeoutMs: number;
  private readonly sessionCloser: RouteSessionCloser;
  private readonly capabilities = new RouteCapabilityTracker();
  private readonly health = new Map<string, RouteHealth>();
  private readonly diagnostics: RouteDiagnostic[] = [];
  private readonly inFlightWrites = new Set<string>();
  private readonly unknownWrites = new Set<string>();
  private phase: RouteManagerPhase = 'idle';
  private activeRouteKey: string | null = null;
  private activeGeneration: number | null = null;
  private generationCounter = 0;
  private activeSession: RouteSession | null = null;
  private routeTransition: ActiveRouteTransition | null = null;
  private transitionCounter = 0;
  private disposeRequested = false;
  private disposeInFlight: Promise<void> | null = null;
  private resyncInFlight: {
    readonly session: RouteSession;
    readonly generation: number;
    readonly abortController: AbortController;
    readonly promise: Promise<boolean>;
  } | null = null;
  private resyncGapEpoch = 0;
  private cursor: string | null;
  private resyncRequired = false;
  private manualPreference: RouteManagerState['manualPreference'] = null;
  private blockedReason: RouteBlockReason | null = null;
  private lastSequence: number | null = null;

  constructor(options: RouteManagerOptions) {
    if (!options?.connector || typeof options.connector.connect !== 'function') {
      throw new TypeError('invalid_route_connector');
    }
    this.routes = normalizeConfiguredRoutes(options.routes);
    this.policy = options.policy ? validateRoutePolicy(options.policy) : DEFAULT_ROUTE_POLICY;
    this.connector = options.connector;
    this.now = options.now ?? Date.now;
    const disposeTimeoutMs = options.disposeTimeoutMs ?? DEFAULT_DISPOSE_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(disposeTimeoutMs) ||
      disposeTimeoutMs < 1 ||
      disposeTimeoutMs > 60_000
    ) {
      throw new TypeError('invalid_dispose_timeout');
    }
    this.disposeTimeoutMs = disposeTimeoutMs;
    this.sessionCloser = new RouteSessionCloser(disposeTimeoutMs, (code, routeKey) =>
      this.addDiagnostic(code, false, routeKey),
    );
    this.cursor = typeof options.initialCursor === 'string' && options.initialCursor
      ? options.initialCursor
      : null;
    this.maxDiagnostics = Number.isSafeInteger(options.maxDiagnostics)
      ? Math.max(10, Math.min(500, options.maxDiagnostics!))
      : DEFAULT_MAX_DIAGNOSTICS;
    for (const entry of initialRouteHealth(this.routes)) {
      this.health.set(entry.routeKey, entry);
    }
  }

  getState(): RouteManagerState {
    const writes = this.writes();
    const capabilities = this.capabilities.snapshot();
    return Object.freeze({
      phase: this.phase,
      activeRouteKey: this.activeRouteKey,
      activeGeneration: this.activeGeneration,
      authenticated: this.phase === 'ready' && this.activeSession !== null,
      capabilityDigest: capabilities.digest,
      capabilitiesReady: capabilities.ready,
      capabilityRevision: capabilities.revision,
      resyncRequired: this.resyncRequired,
      cursor: this.cursor,
      manualPreference: this.manualPreference,
      blockedReason: this.blockedReason,
      writes,
      health: Object.freeze(
        [...this.health.values()]
          .sort((left, right) => {
            const order = new Map(this.routes.map((entry, index) => [entry.routeKey, index]));
            return (order.get(left.routeKey) ?? 0) - (order.get(right.routeKey) ?? 0);
          })
          .map((entry) => Object.freeze({ ...entry })),
      ),
      diagnostics: Object.freeze(this.diagnostics.map((entry) => Object.freeze({ ...entry }))),
    });
  }

  async connect(reason: 'initial' | 'transport_reconnect' = 'initial'): Promise<RouteConnectionResult> {
    if (this.phase === 'disposed') return this.failure('all_routes_failed');
    if (this.transitionBusy()) return this.failure('transition_in_progress');
    if (this.phase === 'ready') {
      return Object.freeze({ ok: true, routeKey: this.activeRouteKey });
    }
    const writeBlock = blockedReasonForWrites(this.writes());
    if (writeBlock) {
      this.block(writeBlock);
      return this.failure('all_routes_failed');
    }
    const transition = this.startTransition();
    if (!transition) return this.failure('transition_in_progress');
    try {
      if (this.activeSession) {
        if (!(await this.#closeActive('route_retry_close'))) {
          return this.failure('all_routes_failed');
        }
        if (blockedReasonForWrites(this.writes()) === null) {
          this.phase = 'idle';
          this.blockedReason = null;
        }
      }
      if (!this.isTransitionCurrent(transition.id)) {
        return this.failure('all_routes_failed');
      }
      return await this.#connectCandidates({
        manualRouteKey: this.manualPreference?.routeKey ?? null,
        strictManual: this.manualPreference?.strict ?? false,
        reason: reason === 'transport_reconnect' ? 'transport_reconnect' : 'initial',
        transitionId: transition.id,
      });
    } finally {
      transition.finish();
    }
  }

  async switchTo(routeKey: string, options: RouteSwitchOptions = {}): Promise<RouteSwitchResult> {
    if (this.phase === 'disposed') {
      return Object.freeze({ ok: false, routeKey: null, reason: 'all_routes_failed' });
    }
    if (!this.routes.some((entry) => entry.routeKey === routeKey)) {
      return Object.freeze({ ok: false, routeKey: null, reason: 'manual_route_unknown' });
    }
    if (this.transitionBusy()) {
      return Object.freeze({
        ok: false,
        routeKey: this.activeRouteKey,
        reason: 'transition_in_progress',
      });
    }
    const writeBlock = blockedReasonForWrites(this.writes());
    const recovery = options.recovery === true;
    if (writeBlock && (!recovery || writeBlock !== 'write_outcome_unknown')) {
      return Object.freeze({ ok: false, routeKey: this.activeRouteKey, reason: writeBlock });
    }
    if (routeKey === this.activeRouteKey && this.phase === 'ready') {
      this.manualPreference = Object.freeze({ routeKey, strict: options.strict === true });
      return Object.freeze({ ok: true, routeKey });
    }

    const transition = this.startTransition();
    if (!transition) {
      return Object.freeze({
        ok: false,
        routeKey: this.activeRouteKey,
        reason: 'transition_in_progress',
      });
    }
    try {
      this.manualPreference = Object.freeze({ routeKey, strict: options.strict === true });
      this.capabilities.invalidate();
      this.phase = 'connecting';
      if (!(await this.#cancelActiveResync('route_resync_cancelled_for_switch'))) {
        this.phase = 'blocked';
        this.blockedReason = 'route_switch_failed';
        return Object.freeze({ ok: false, routeKey: null, reason: 'all_routes_failed' });
      }
      if (!this.isTransitionCurrent(transition.id)) {
        return Object.freeze({ ok: false, routeKey: null, reason: 'all_routes_failed' });
      }
      if (!(await this.#closeActive('route_switch'))) {
        return Object.freeze({ ok: false, routeKey: null, reason: 'all_routes_failed' });
      }
      if (!this.isTransitionCurrent(transition.id)) {
        return Object.freeze({ ok: false, routeKey: null, reason: 'all_routes_failed' });
      }
      const result = await this.#connectCandidates({
        manualRouteKey: routeKey,
        strictManual: options.strict === true,
        reason: 'route_switch',
        transitionId: transition.id,
      });
      if (result.ok && this.unknownWrites.size > 0) {
        this.blockedReason = 'write_outcome_unknown';
        this.addDiagnostic('route_recovery_read_only', false, result.routeKey ?? undefined);
      }
      return result;
    } finally {
      transition.finish();
    }
  }

  clearManualPreference(): void {
    this.manualPreference = null;
  }

  restoreUnknownWrites(operationIds: readonly string[]): void {
    if (this.phase === 'disposed') throw new Error('route_manager_disposed');
    for (const operationId of validatedOperationIds(operationIds)) this.unknownWrites.add(operationId);
    if (this.unknownWrites.size > 0) this.blockedReason = 'write_outcome_unknown';
  }

  async reportTransportFailure(input: {
    readonly routeKey: string;
    readonly generation: number;
    readonly code?: string;
    readonly retryable?: boolean;
  }): Promise<RouteConnectionResult> {
    if (this.transitionBusy()) return this.failure('transition_in_progress');
    if (
      this.phase !== 'ready' ||
      input.routeKey !== this.activeRouteKey ||
      input.generation !== this.activeGeneration
    ) {
      return this.failure('no_matching_route');
    }
    const transition = this.startTransition();
    if (!transition) return this.failure('transition_in_progress');
    try {
      this.capabilities.invalidate();
      this.markFailure(input.routeKey, input.code ?? 'transport_lost', input.retryable !== false);
      if (this.inFlightWrites.size > 0) {
        for (const operationId of this.inFlightWrites) this.unknownWrites.add(operationId);
        this.inFlightWrites.clear();
        this.block('write_outcome_unknown');
        if (!(await this.#cancelActiveResync('route_resync_cancelled_for_reconnect'))) {
          return this.failure('all_routes_failed');
        }
        await this.#closeActive('write_outcome_unknown');
        return this.failure('all_routes_failed');
      }
      const writeBlock = blockedReasonForWrites(this.writes());
      if (writeBlock) {
        this.block(writeBlock);
        if (!(await this.#cancelActiveResync('route_resync_cancelled_for_reconnect'))) {
          return this.failure('all_routes_failed');
        }
        await this.#closeActive(writeBlock);
        return this.failure('all_routes_failed');
      }
      if (!(await this.#cancelActiveResync('route_resync_cancelled_for_reconnect'))) {
        return this.failure('all_routes_failed');
      }
      if (!(await this.#closeActive('transport_lost'))) {
        return this.failure('all_routes_failed');
      }
      if (!this.isTransitionCurrent(transition.id)) {
        return this.failure('all_routes_failed');
      }
      return await this.#connectCandidates({
        manualRouteKey: this.manualPreference?.routeKey ?? null,
        strictManual: this.manualPreference?.strict ?? false,
        reason: 'transport_reconnect',
        transitionId: transition.id,
      });
    } finally {
      transition.finish();
    }
  }

  beginWrite(operationId: string): void {
    if (!isOperationId(operationId)) throw new TypeError('invalid_operation_id');
    if (this.phase !== 'ready') throw new Error('route_not_ready');
    if (this.unknownWrites.size > 0 || this.inFlightWrites.has(operationId)) {
      throw new Error('write_outcome_unknown');
    }
    this.inFlightWrites.add(operationId);
  }

  settleWrite(operationId: string, outcome: 'succeeded' | 'not_dispatched' | 'unknown'): void {
    if (!this.inFlightWrites.has(operationId)) throw new Error('write_not_in_flight');
    this.inFlightWrites.delete(operationId);
    if (outcome === 'unknown') {
      this.unknownWrites.add(operationId);
      this.block('write_outcome_unknown');
    }
  }

  reconcileUnknown(operationId: string, outcome: 'applied' | 'not_applied'): void {
    if (!this.unknownWrites.has(operationId)) throw new Error('write_not_unknown');
    this.unknownWrites.delete(operationId);
    this.addDiagnostic(
      outcome === 'applied' ? 'write_confirmed_applied' : 'write_confirmed_not_applied',
      false,
    );
      if (
        this.unknownWrites.size === 0 &&
        (this.phase === 'blocked' || this.phase === 'ready')
      ) {
      this.blockedReason = null;
      if (this.activeSession && this.capabilities.snapshot().ready) {
        this.phase = 'ready';
      } else if (this.activeSession) {
        this.phase = 'blocked';
        this.blockedReason = 'route_switch_failed';
      } else {
        this.phase = 'idle';
      }
    }
  }

  acceptFrame(frame: RouteFrame): RouteFrameResult {
    if (!frame || !Number.isSafeInteger(frame.sequence) || frame.sequence < 1) {
      return Object.freeze({ status: 'rejected', reason: 'invalid_sequence' });
    }
    if (
      this.phase !== 'ready' ||
      frame.routeKey !== this.activeRouteKey ||
      frame.generation !== this.activeGeneration
    ) {
      return Object.freeze({ status: 'rejected', reason: 'stale_generation' });
    }
    if (this.lastSequence !== null && frame.sequence <= this.lastSequence) {
      return Object.freeze({ status: 'duplicate', sequence: frame.sequence });
    }
    if (this.lastSequence !== null && frame.sequence !== this.lastSequence + 1) {
      this.resyncGapEpoch += 1;
      this.resyncRequired = true;
      this.addDiagnostic('route_sequence_gap', false, this.activeRouteKey);
      return Object.freeze({ status: 'resync_required' });
    }
    if (this.lastSequence === null && frame.sequence !== 1) {
      this.resyncGapEpoch += 1;
      this.resyncRequired = true;
      this.addDiagnostic('route_sequence_gap', false, this.activeRouteKey);
      return Object.freeze({ status: 'resync_required' });
    }
    this.lastSequence = frame.sequence;
    return Object.freeze({ status: 'accepted', sequence: frame.sequence });
  }

  resyncActive(): Promise<boolean> {
    if (this.transitionBusy() || this.phase !== 'ready' ||
        !this.activeSession || this.activeGeneration === null) {
      return Promise.resolve(false);
    }
    const session = this.activeSession;
    const generation = this.activeGeneration;
    if (this.resyncInFlight?.session === session &&
        this.resyncInFlight.generation === generation) {
      return this.resyncInFlight.promise;
    }
    const abortController = new AbortController();
    const promise = this.#resyncActiveOnce(
      session,
      generation,
      abortController,
      this.resyncGapEpoch,
    );
    const inFlight = { session, generation, abortController, promise };
    this.resyncInFlight = inFlight;
    void promise.then(
      () => {
        if (this.resyncInFlight === inFlight) this.resyncInFlight = null;
      },
      () => {
        if (this.resyncInFlight === inFlight) this.resyncInFlight = null;
      },
    );
    return promise;
  }

  async #resyncActiveOnce(
    session: RouteSession,
    generation: number,
    abortController: AbortController,
    gapEpoch: number,
  ): Promise<boolean> {
    const signal = abortController.signal;
    try {
      const snapshot = validateSnapshot(
        await withRouteTimeout(
          session.resync({
            cursor: this.cursor,
            generation,
            reason: 'gap',
            signal,
          }),
          this.disposeTimeoutMs,
          'route_resync_timeout',
        ),
        generation,
      );
      if (snapshot.capabilityDigest !== session.capabilityDigest) {
        throw Object.assign(new Error('capability digest changed'), {
          code: 'route_capability_digest_mismatch',
        });
      }
      if (
        signal.aborted ||
        this.resyncGapEpoch !== gapEpoch ||
        this.phase !== 'ready' ||
        this.activeSession !== session ||
        this.activeGeneration !== generation
      ) {
        return false;
      }
      this.cursor = snapshot.cursor;
      this.lastSequence = null;
      this.resyncRequired = false;
      this.addDiagnostic('route_resynced', false, this.activeRouteKey ?? undefined);
      return true;
    } catch (error) {
      const timedOut = failureCode(error) === 'route_resync_timeout';
      if (timedOut && !signal.aborted) abortController.abort(error);
      const externalCancellation =
        signal.aborted && failureCode(signal.reason) !== 'route_resync_timeout';
      if (
        externalCancellation ||
        this.activeSession !== session ||
        this.activeGeneration !== generation ||
        this.phase !== 'ready'
      ) {
        return false;
      }
      if (
        this.resyncInFlight?.session === session &&
        this.resyncInFlight.generation === generation
      ) {
        this.resyncInFlight = null;
      }
      await this.reportTransportFailure({
        routeKey: this.activeRouteKey!,
        generation,
        code: failureCode(error),
        retryable: true,
      });
      return false;
    }
  }

  async #cancelActiveResync(reason: string): Promise<boolean> {
    const active = this.resyncInFlight;
    if (!active) return true;
    active.abortController.abort(Object.assign(new Error(reason), { code: reason }));
    try {
      await withRouteTimeout(active.promise.then(() => undefined),
        this.disposeTimeoutMs, 'route_resync_observe_timeout');
      this.addDiagnostic(reason, false);
      return true;
    } catch {
      this.addDiagnostic('route_resync_observe_timeout', false);
      return false;
    }
  }

  dispose(): Promise<void> {
    if (this.disposeInFlight) return this.disposeInFlight;
    this.disposeRequested = true;
    this.phase = 'disposed';
    this.capabilities.invalidate();
    const task = this.#performDispose();
    this.disposeInFlight = task;
    const clear = () => {
      if (this.disposeInFlight === task) this.disposeInFlight = null;
    };
    void task.then(clear, clear);
    return task;
  }

  async #performDispose(): Promise<void> {
    const pendingTransition = this.routeTransition;
    pendingTransition?.abortController.abort(new Error('route_disposed'));
    if (!(await this.#cancelActiveResync('route_resync_cancelled_for_dispose'))) {
      throw new Error('route_resync_observe_timeout');
    }
    if (!(await this.#closeActive('dispose'))) throw new Error('route_close_failed');
    if (!(await this.sessionCloser.closeRegistered())) throw new Error('route_close_failed');
    if (pendingTransition) {
      try {
        await withRouteTimeout(
          pendingTransition.completion,
          this.disposeTimeoutMs,
          'route_dispose_timeout',
        );
      } catch {
        this.addDiagnostic('route_dispose_timeout', false);
        throw new Error('route_dispose_timeout');
      }
    }
    if (!(await this.sessionCloser.closeRegistered())) throw new Error('route_close_failed');
    this.phase = 'disposed';
    this.activeRouteKey = null;
    this.activeGeneration = null;
    this.blockedReason = null;
  }

  async #connectCandidates(input: {
    readonly manualRouteKey: string | null;
    readonly strictManual: boolean;
    readonly reason: 'initial' | 'route_switch' | 'transport_reconnect';
    readonly transitionId: number;
  }): Promise<RouteConnectionResult> {
    const transition = this.routeTransition;
    if (!transition || !this.isTransitionCurrent(input.transitionId)) {
      return this.failure('all_routes_failed');
    }
    const transitionSignal = transition.abortController.signal;
    const candidates = orderRouteCandidates({
      routes: this.routes,
      health: [...this.health.values()],
      policy: this.policy,
      manualRouteKey: input.manualRouteKey,
      now: this.now(),
    });
    const selected = input.strictManual
      ? candidates.filter((entry) => entry.routeKey === input.manualRouteKey)
      : this.policy.allowAutomaticFallback
        ? candidates
        : candidates.slice(0, 1);
    if (selected.length === 0) return this.failure('no_matching_route');
    if (this.activeSession) {
      this.capabilities.invalidate();
      this.phase = 'blocked';
      this.blockedReason = 'route_switch_failed';
      this.addDiagnostic('route_close_required', false);
      return this.failure('all_routes_failed');
    }

    this.capabilities.invalidate();
    this.phase = input.reason === 'transport_reconnect' ? 'reconnecting' : 'connecting';
    this.blockedReason = null;
    for (const candidate of selected) {
      const generation = ++this.generationCounter;
      this.addDiagnostic('route_connect_started', true, candidate.routeKey);
      let session: RouteSession | null = null;
      try {
        session = await this.connector.connect({
          route: candidate.route,
          routeKey: candidate.routeKey,
          generation,
          freshAuthentication: true,
          signal: transitionSignal,
        });
        this.sessionCloser.register({
          session,
          routeKey: candidate.routeKey,
          generation,
        });
        if (!this.isTransitionCurrent(input.transitionId)) {
          await this.#discardCandidate(session, candidate.routeKey, generation);
          return this.failure('all_routes_failed');
        }
        validateSession(session);
        const snapshot = validateSnapshot(
          await withRouteTimeout(
            session.resync({
              cursor: this.cursor,
              generation,
              reason: input.reason,
              signal: transitionSignal,
            }),
            this.disposeTimeoutMs,
            'route_resync_timeout',
          ),
          generation,
        );
        if (snapshot.capabilityDigest !== session.capabilityDigest) {
          throw Object.assign(new Error('capability digest changed during resync'), {
            code: 'route_capability_digest_mismatch',
          });
        }
        if (!this.isTransitionCurrent(input.transitionId)) {
          await this.#discardCandidate(session, candidate.routeKey, generation);
          return this.failure('all_routes_failed');
        }
        this.sessionCloser.release(session);
        this.activeSession = session;
        this.activeRouteKey = candidate.routeKey;
        this.activeGeneration = generation;
        this.cursor = snapshot.cursor;
        this.lastSequence = null;
        this.resyncRequired = false;
        this.phase = 'ready';
        if (this.capabilities.publish(snapshot.capabilityDigest)) {
          this.addDiagnostic('route_capabilities_changed', false, candidate.routeKey);
        }
        this.updateHealth(candidate.routeKey, (current) =>
          healthyRouteHealth(current, this.now()),
        );
        this.addDiagnostic(
          input.reason === 'route_switch' ? 'route_switched' : 'route_connected',
          false,
          candidate.routeKey,
        );
        return Object.freeze({ ok: true, routeKey: candidate.routeKey });
      } catch (error) {
        this.markFailure(candidate.routeKey, failureCode(error), true);
        if (session && !(await this.#discardCandidate(session, candidate.routeKey, generation))) {
          return this.failure('all_routes_failed');
        }
        if (!this.isTransitionCurrent(input.transitionId)) {
          return this.failure('all_routes_failed');
        }
      }
    }
    if (this.isTransitionCurrent(input.transitionId)) {
      this.phase = 'blocked';
      this.blockedReason = 'route_switch_failed';
    }
    return this.failure('all_routes_failed');
  }

  private startTransition(): RouteTransitionLock | null {
    if (this.routeTransition || this.disposeRequested || this.phase === 'disposed') return null;
    let release!: () => void;
    const completion = new Promise<void>((resolve) => {
      release = resolve;
    });
    const id = ++this.transitionCounter;
    const abortController = new AbortController();
    this.routeTransition = Object.freeze({ id, completion, abortController });
    let finished = false;
    return Object.freeze({
      id,
      finish: () => {
        if (finished) return;
        finished = true;
        release();
        if (this.routeTransition?.id === id) this.routeTransition = null;
      },
    });
  }

  private transitionBusy(): boolean {
    return (
      this.routeTransition !== null ||
      this.phase === 'connecting' ||
      this.phase === 'reconnecting'
    );
  }

  private isTransitionCurrent(id: number): boolean {
    return (
      !this.disposeRequested &&
      this.phase !== 'disposed' &&
      this.routeTransition?.id === id
    );
  }

  private writes(): RouteWriteState {
    return Object.freeze({
      inFlightOperationIds: Object.freeze([...this.inFlightWrites].sort()),
      unknownOperationIds: Object.freeze([...this.unknownWrites].sort()),
    });
  }

  private block(reason: RouteBlockReason): void {
    this.phase = 'blocked';
    this.blockedReason = reason;
    this.addDiagnostic(reason, false, this.activeRouteKey ?? undefined);
  }

  private markFailure(routeKey: string, code: string, retryable: boolean): void {
    this.updateHealth(routeKey, (current) =>
      failedRouteHealth(current, code, retryable, this.now(), this.policy.failureCooldownMs),
    );
    this.addDiagnostic(code, retryable, routeKey);
  }

  private updateHealth(routeKey: string, update: (current: RouteHealth) => RouteHealth): void {
    const current = this.health.get(routeKey);
    if (current) this.health.set(routeKey, update(current));
  }

  async #closeActive(reason: string): Promise<boolean> {
    const session = this.activeSession;
    this.capabilities.invalidate();
    if (!session) {
      this.activeRouteKey = null;
      this.activeGeneration = null;
      this.lastSequence = null;
      this.resyncRequired = false;
      if (this.phase !== 'blocked' && this.phase !== 'disposed') this.phase = 'idle';
      return true;
    }
    try {
      await this.sessionCloser.close(session);
    } catch (error) {
      this.addDiagnostic(closeDiagnosticCode(error), false, this.activeRouteKey ?? undefined);
      if (!this.disposeRequested) {
        if (this.phase !== 'blocked') {
          this.phase = 'blocked';
          this.blockedReason = 'route_switch_failed';
        } else if (this.blockedReason === null) {
          this.blockedReason = 'route_switch_failed';
        }
      }
      return false;
    }
    this.activeSession = null;
    this.activeRouteKey = null;
    this.activeGeneration = null;
    this.lastSequence = null;
    this.resyncRequired = false;
    if (this.phase !== 'blocked' && this.phase !== 'disposed') this.phase = 'idle';
    this.addDiagnostic(reason, false);
    return true;
  }

  async #discardCandidate(
    session: RouteSession,
    routeKey: string,
    generation: number,
  ): Promise<boolean> {
    try {
      await this.sessionCloser.close(session);
      this.sessionCloser.release(session);
      return true;
    } catch (error) {
      this.capabilities.invalidate();
      this.addDiagnostic(closeDiagnosticCode(error), false, routeKey);
      if (this.disposeRequested) {
        this.sessionCloser.register({ session, routeKey, generation });
        return false;
      }
      this.sessionCloser.release(session);
      this.phase = 'blocked';
      this.blockedReason = 'route_switch_failed';
      this.activeSession = session;
      this.activeRouteKey = routeKey;
      this.activeGeneration = generation;
      this.lastSequence = null;
      this.resyncRequired = false;
      return false;
    }
  }

  private failure(reason: RouteConnectionResult['reason']): RouteConnectionResult {
    return Object.freeze({ ok: false, routeKey: null, reason });
  }

  private addDiagnostic(code: string, retryable: boolean, routeKey?: string): void {
    this.diagnostics.push(
      Object.freeze({
        at: this.now(),
        code,
        ...(routeKey ? { routeKey } : {}),
        retryable,
      }),
    );
    if (this.diagnostics.length > this.maxDiagnostics) {
      this.diagnostics.splice(0, this.diagnostics.length - this.maxDiagnostics);
    }
  }
}
