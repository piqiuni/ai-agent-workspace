import type {
  AuthState,
  CandidateState,
  EffectivePath,
  IceState,
  QualityState,
  SwitchState,
} from '@sovrel/p2p-transport';
import { P2pDiagnosticsBuffer } from './p2pDiagnostics';
import {
  P2pTimeoutError,
  disabledP2pHandoffCoordinator,
  runP2pHandoffSequence,
  withP2pTimeout,
} from './p2pHandoffContract';
import {
  boundedPositiveInt,
  checkP2pStartBarred,
  computeP2pBackoffDelayMs,
  decidePolicyUpdate,
  extractKillGeneration,
  extractTicketSessionId,
  isAuthTransitionAllowed,
  isCandidateTransitionAllowed,
  isIceTransitionAllowed,
  isLowercaseSha256Hex,
  mapCapabilityFailure,
  mergeAuthorityPatch,
  reasonForP2pErrorCode,
  relayContextAuthorityChanged,
  type P2pPolicyRevisionKey,
} from './p2pPathGuards';
import {
  DEFAULT_P2P_MAX_BACKOFF_MS,
  DEFAULT_P2P_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_P2P_PATH_TIMEOUTS,
  DEFAULT_P2P_RETRY_BASE_MS,
  INITIAL_P2P_PATH_STATUS,
  NON_RETRYABLE_P2P_CODES,
  NON_RETRYABLE_P2P_REASONS,
  type P2pAttemptCancelReason,
  type P2pAttemptHandleContract,
  type P2pAttemptPolicyInput,
  type P2pAuthoritySnapshot,
  type P2pDiagnosticCode,
  type P2pDiagnosticEvent,
  type P2pDiagnosticsSink,
  type P2pHandoffCoordinator,
  type P2pPathControllerOptions,
  type P2pPathStatusSnapshot,
  type P2pPathTimers,
  type P2pPathTimeouts,
  type P2pRelayContext,
  type P2pRttBucket,
  type P2pStartAttemptCallbacks,
  type P2pStayOnRelayReason,
  type P2pThroughputBucket,
  type ValidatedP2pAttemptPolicy,
} from './p2pPathTypes';
import { P2pQualityEvaluator, parseAttemptPolicy } from './p2pQualityEvaluator';

export {
  DEFAULT_P2P_MAX_BACKOFF_MS,
  DEFAULT_P2P_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_P2P_PATH_TIMEOUTS,
  DEFAULT_P2P_RETRY_BASE_MS,
  computeP2pBackoffDelayMs,
};

const SYSTEM_TIMERS: P2pPathTimers = Object.freeze({
  setTimeout: (cb: () => void, ms: number): unknown => globalThis.setTimeout(cb, ms),
  clearTimeout: (handle: unknown): void => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
});

type TimerKind = 'schedule' | 'retry' | 'signaling' | 'ice' | 'noise';

/**
 * Relay-first, background P2P path controller. Relay availability never awaits
 * P2P checks, signaling, ICE, Noise auth, or quality sampling. Defaults to
 * DisabledP2pHandoffCoordinator so production stays on Relay until #469 lands.
 */
export class P2pPathController {
  readonly #timers: P2pPathTimers;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #checkCapability?: P2pPathControllerOptions['checkCapability'];
  readonly #requestTicket?: P2pPathControllerOptions['requestTicket'];
  readonly #startAttempt?: P2pPathControllerOptions['startAttempt'];
  readonly #handoffCoordinator: P2pHandoffCoordinator;
  readonly #diagnostics: P2pDiagnosticsSink;
  readonly #onStateChange?: (snapshot: P2pPathStatusSnapshot) => void;
  readonly #timeouts: P2pPathTimeouts;
  readonly #retryBaseMs: number;
  readonly #maxBackoffMs: number;
  readonly #maxConsecutiveFailures: number;
  readonly #quality = new P2pQualityEvaluator();
  readonly #handles: Record<TimerKind, unknown> = {
    schedule: null, retry: null, signaling: null, ice: null, noise: null,
  };

  #relayContext: P2pRelayContext | null = null;
  #policy: ValidatedP2pAttemptPolicy | null = null;
  #lastAcceptedPolicyRevision: number | null = null;
  #disabledAtRevision: P2pPolicyRevisionKey | null = null;
  #highestKillGeneration = 0;
  #killBlockedUntilAbove = -1;
  #policyBlockReason: P2pStayOnRelayReason = 'policy_unavailable';
  #policyBlockCode: P2pDiagnosticCode = 'policy_missing';
  #revoked = false;
  #backgrounded = false;
  #cleanupPoisoned = false;
  #disposed = false;
  #pendingCancel: Promise<void> | null = null;

  #attemptSequence = 0;
  #activeAttemptId: string | null = null;
  #activeSessionId: string | null = null;
  #activeBindingDigest: string | null = null;
  #activeHandle: P2pAttemptHandleContract | null = null;
  #activeAbort: AbortController | null = null;
  #handoffInProgress = false;

  #candidateState: CandidateState = 'not_requested';
  #iceState: IceState = 'not_started';
  #authState: AuthState = 'not_started';
  #qualityState: QualityState = 'not_started';
  #switchState: SwitchState = 'blocked';
  #effectivePath: EffectivePath = 'none';
  #stayOnRelayReason: P2pStayOnRelayReason = 'direct_not_attempted';
  #consecutiveFailures = 0;
  #backoffUntil: number | null = null;
  #relayReady = false;
  #snapshot: P2pPathStatusSnapshot = INITIAL_P2P_PATH_STATUS;

  constructor(options: P2pPathControllerOptions = {}) {
    this.#timers = options.timers ?? SYSTEM_TIMERS;
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? Math.random;
    this.#checkCapability = options.checkCapability;
    this.#requestTicket = options.requestTicket;
    this.#startAttempt = options.startAttempt;
    this.#handoffCoordinator = options.handoffCoordinator ?? disabledP2pHandoffCoordinator;
    this.#diagnostics = options.diagnostics ?? new P2pDiagnosticsBuffer(options.maxDiagnostics);
    this.#onStateChange = options.onStateChange;
    const t = options.timeouts;
    this.#timeouts = Object.freeze({
      signalingMs: boundedPositiveInt(t?.signalingMs, DEFAULT_P2P_PATH_TIMEOUTS.signalingMs, 15_000),
      iceMs: boundedPositiveInt(t?.iceMs, DEFAULT_P2P_PATH_TIMEOUTS.iceMs, 15_000),
      noiseMs: boundedPositiveInt(t?.noiseMs, DEFAULT_P2P_PATH_TIMEOUTS.noiseMs, 5_000),
      handoffPrepareMs: boundedPositiveInt(t?.handoffPrepareMs, DEFAULT_P2P_PATH_TIMEOUTS.handoffPrepareMs, 5_000),
      handoffCommitMs: boundedPositiveInt(t?.handoffCommitMs, DEFAULT_P2P_PATH_TIMEOUTS.handoffCommitMs, 5_000),
    });
    this.#retryBaseMs = boundedPositiveInt(options.retryBaseMs, DEFAULT_P2P_RETRY_BASE_MS, DEFAULT_P2P_MAX_BACKOFF_MS);
    this.#maxBackoffMs = boundedPositiveInt(options.maxBackoffMs, DEFAULT_P2P_MAX_BACKOFF_MS, DEFAULT_P2P_MAX_BACKOFF_MS);
    this.#maxConsecutiveFailures = boundedPositiveInt(options.maxConsecutiveFailures, DEFAULT_P2P_MAX_CONSECUTIVE_FAILURES, DEFAULT_P2P_MAX_CONSECUTIVE_FAILURES);
    if (options.policy !== undefined) this.setPolicy(options.policy); else this.#publishSnapshot(this.#now());
  }

  getSnapshot(): P2pPathStatusSnapshot {
    return this.#snapshot;
  }

  setPolicy(input: P2pAttemptPolicyInput | null): void {
    if (this.#disposed) return;
    if (input === null) { this.#clearPolicy('policy_unavailable', 'policy_missing'); return; }
    const incomingKill = extractKillGeneration(input);
    if (incomingKill !== null && incomingKill < this.#highestKillGeneration) {
      this.#emit('policy_rejected', 'kill_switched', 'kill_generation_stale', false); return;
    }
    const parsed = parseAttemptPolicy(input, {
      now: this.#now(), platform: this.#relayContext?.platform, protocolVersion: this.#relayContext?.protocolVersion,
    });
    const decision = decidePolicyUpdate({
      raw: input, parsed, highestKillGeneration: this.#highestKillGeneration,
      killBlockedUntilAbove: this.#killBlockedUntilAbove,
      lastAcceptedPolicyRevision: this.#lastAcceptedPolicyRevision,
      currentPolicyRevision: this.#policy?.policyRevision ?? null,
      disabledAtRevision: this.#disabledAtRevision,
    });
    if (decision.kind === 'ignore_stale') {
      this.#emit('policy_rejected', this.#stayOnRelayReason, decision.code, false); return;
    }
    if (decision.kind === 'clear') {
      if (decision.nextHighestKill !== undefined) this.#highestKillGeneration = Math.max(this.#highestKillGeneration, decision.nextHighestKill);
      if (decision.nextLastAcceptedPolicyRevision !== undefined) this.#lastAcceptedPolicyRevision = decision.nextLastAcceptedPolicyRevision;
      if (decision.nextDisabledAtRevision !== undefined) this.#disabledAtRevision = decision.nextDisabledAtRevision;
      this.#clearPolicy(decision.reason, decision.code); return;
    }
    this.#highestKillGeneration = decision.nextHighestKill; this.#disabledAtRevision = null;
    this.#policy = decision.policy; this.#policyBlockReason = 'none'; this.#policyBlockCode = 'none';
    this.#quality.setPolicy(decision.policy.qualityPolicy);
    if (decision.resetRetryBudget) {
      this.#lastAcceptedPolicyRevision = decision.policy.policyRevision;
      this.#resetRetryBudget('policy_updated');
    }
    if (decision.abortExisting) {
      this.#trackCancel(this.#abortActiveOrFallback('policy_changed', 'direct_not_attempted', 'policy_updated'));
    }
    this.#emit('policy_updated', this.#stayOnRelayReason, 'policy_updated', false);
    this.#scheduleBackgroundAttempt();
  }

  applyKillGeneration(killGeneration: number): void {
    if (this.#disposed || !Number.isSafeInteger(killGeneration) || killGeneration < 0) return;
    if (killGeneration < this.#highestKillGeneration) {
      this.#emit('policy_rejected', 'kill_switched', 'kill_generation_stale', false); return;
    }
    this.#highestKillGeneration = killGeneration;
    this.#killBlockedUntilAbove = Math.max(this.#killBlockedUntilAbove, killGeneration);
    this.#disabledAtRevision = null; this.#clearTimer('schedule'); this.#clearTimer('retry');
    this.#policy = null; this.#policyBlockReason = 'kill_switched'; this.#policyBlockCode = 'kill_switched';
    this.#quality.setPolicy(null); this.#stayOnRelayReason = 'kill_switched';
    this.#record('kill_switched', 'kill_switched', 'kill_switched', false);
    this.#trackCancel(this.#abortActiveOrFallback('policy_changed', 'kill_switched', 'kill_switched'));
    this.#publishSnapshot(this.#now());
  }

  onRelayReady(context: P2pRelayContext): void {
    if (this.#disposed) return;
    const changed = this.#relayContext !== null && relayContextAuthorityChanged(this.#relayContext, context);
    this.#relayContext = Object.freeze({ ...context });
    if (context.revoked === true) {
      this.#revoked = true; this.#relayReady = context.routeKind === 'relay';
      this.#effectivePath = this.#relayReady ? 'relay' : 'none'; this.#stayOnRelayReason = 'auth_invalidated';
      this.#trackCancel(this.#abortActiveOrFallback('revoked', 'auth_invalidated', 'revoked'));
      this.#publishSnapshot(this.#now()); return;
    }
    if (changed) {
      this.#quality.resetWindows('not_started');
      this.#trackCancel(this.#abortActiveOrFallback('policy_changed', 'auth_invalidated', 'authority_changed'));
    }
    if (context.routeKind !== 'relay') {
      this.#relayReady = false; this.#effectivePath = 'none'; this.#switchState = 'blocked';
      this.#stayOnRelayReason = 'strict_route_preference'; this.#clearTimer('schedule'); this.#clearTimer('retry');
      this.#emit('attempt_skipped', 'strict_route_preference', 'ssh_route_active', false); return;
    }
    this.#relayReady = context.relayHealthy !== false;
    if (this.#effectivePath !== 'direct') { this.#effectivePath = this.#relayReady ? 'relay' : 'none'; this.#switchState = 'blocked'; }
    this.#emit('relay_ready', this.#stayOnRelayReason, 'relay_ready', false);
    this.#scheduleBackgroundAttempt();
  }

  onRelayReauthenticated(context?: P2pRelayContext): void {
    if (this.#disposed) return;
    this.#revoked = false;
    this.#quality.clearCooldown();
    this.#resetRetryBudget('relay_ready');
    if (context !== undefined) {
      this.onRelayReady(context);
      return;
    }
    this.#publishSnapshot(this.#now());
    this.#scheduleBackgroundAttempt();
  }

  onRelayLost(): void {
    if (this.#disposed) return;
    this.#relayReady = false; this.#clearTimer('schedule'); this.#clearTimer('retry');
    const wasDirect = this.#effectivePath === 'direct';
    const handle = this.#activeHandle; const abort = this.#activeAbort;
    const prev = { attemptId: this.#activeAttemptId, p2pSessionId: this.#activeSessionId, routeGeneration: this.#relayContext?.routeGeneration ?? null };
    this.#clearActiveAttemptState(); this.#quality.resetWindows('not_started');
    this.#effectivePath = 'none'; this.#switchState = 'blocked'; this.#stayOnRelayReason = 'direct_not_attempted';
    this.#record('relay_lost', 'direct_not_attempted', 'relay_not_ready', false);
    abort?.abort();
    if (handle !== null || wasDirect) {
      this.#trackCancel((async () => {
        if (handle !== null) await this.#safeCancelHandle(handle, 'cancelled');
        if (wasDirect) await this.#handoffCoordinator.fallbackToRelay({ ...prev, reason: 'direct_unavailable', code: 'relay_not_ready' }).catch(() => undefined);
        if (!this.#disposed && this.#cleanupPoisoned) this.#publishSnapshot(this.#now());
      })());
    }
    this.#publishSnapshot(this.#now());
  }

  updateAuthority(patch: Partial<P2pAuthoritySnapshot>): void {
    if (this.#disposed || this.#relayContext === null) return;
    const { next, changed, revoked, code } = mergeAuthorityPatch(this.#relayContext, patch);
    this.#relayContext = next;
    if (!changed) return;
    if (revoked) this.#revoked = true;
    this.#relayReady = next.routeKind === 'relay' && next.relayHealthy !== false;
    this.#quality.resetWindows('not_started');
    this.#record('authority_invalidated', 'auth_invalidated', code, false);
    this.#trackCancel(this.#abortActiveOrFallback(revoked ? 'revoked' : 'policy_changed', 'auth_invalidated', code));
    this.#publishSnapshot(this.#now());
  }

  onAppBackgrounded(): void {
    if (this.#disposed) return;
    this.#backgrounded = true;
    this.#clearTimer('schedule');
    this.#clearTimer('retry');
    this.#quality.resetWindows('not_started');
    this.#stayOnRelayReason = 'app_backgrounded';
    this.#record('attempt_cancelled', 'app_backgrounded', 'app_backgrounded', false);
    this.#trackCancel(this.#abortActiveOrFallback('app_backgrounded', 'app_backgrounded', 'app_backgrounded'));
    this.#publishSnapshot(this.#now());
  }

  onAppForegrounded(): void {
    if (this.#disposed || !this.#backgrounded) return;
    this.#backgrounded = false;
    this.#resetRetryBudget('none');
    this.#publishSnapshot(this.#now());
    this.#scheduleBackgroundAttempt();
  }

  onNetworkChanged(): void {
    if (this.#disposed) return;
    this.#clearTimer('schedule');
    this.#resetRetryBudget('none');
    this.#quality.resetWindows('not_started');
    this.#record('attempt_cancelled', 'network_changed', 'network_changed', false);
    this.#trackCancel(this.#abortActiveOrFallback('network_changed', 'network_changed', 'network_changed'));
    this.#publishSnapshot(this.#now());
    this.#scheduleBackgroundAttempt();
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#clearAllTimers();
    const handle = this.#activeHandle;
    const abort = this.#activeAbort;
    this.#clearActiveAttemptState();
    abort?.abort();
    if (handle !== null) await handle.cancel('cancelled').catch(() => undefined);
  }

  #trackCancel(task: Promise<void>): void {
    const tracked = this.#pendingCancel ? this.#pendingCancel.then(() => task) : task;
    this.#pendingCancel = tracked;
    void tracked.finally(() => {
      if (this.#pendingCancel === tracked) this.#pendingCancel = null;
    });
  }

  #clearPolicy(reason: P2pStayOnRelayReason, code: P2pDiagnosticCode): void {
    this.#policy = null;
    this.#policyBlockReason = reason;
    this.#policyBlockCode = code;
    this.#quality.setPolicy(null);
    this.#trackCancel(this.#abortActiveOrFallback('policy_changed', reason, code));
    this.#emit('policy_rejected', reason, code, false);
  }

  #resetRetryBudget(code: P2pDiagnosticCode): void {
    this.#consecutiveFailures = 0;
    this.#backoffUntil = null;
    this.#clearTimer('retry');
    this.#record('backoff_reset', 'direct_not_attempted', code, false);
  }

  #scheduleBackgroundAttempt(): void {
    if (this.#disposed || this.#handles.schedule !== null || this.#activeAttemptId !== null) return;
    this.#handles.schedule = this.#timers.setTimeout(() => {
      this.#handles.schedule = null;
      void this.#maybeStartBackgroundAttempt();
    }, 0);
  }

  #checkBarredReason(): Readonly<{ reason: P2pStayOnRelayReason; code: P2pDiagnosticCode }> | null {
    const now = this.#now();
    const res = checkP2pStartBarred({
      cleanupPoisoned: this.#cleanupPoisoned, revoked: this.#revoked, backgrounded: this.#backgrounded,
      relayReady: this.#relayReady, context: this.#relayContext, policy: this.#policy,
      policyBlockReason: this.#policyBlockReason, policyBlockCode: this.#policyBlockCode,
      killBlockedUntilAbove: this.#killBlockedUntilAbove, now,
      consecutiveFailures: this.#consecutiveFailures, maxConsecutiveFailures: this.#maxConsecutiveFailures,
      backoffUntil: this.#backoffUntil, qualityCooldownActive: this.#quality.isCooldownActive(now),
      hasRuntimeHooks: Boolean(this.#checkCapability && this.#requestTicket && this.#startAttempt),
    });
    if (res?.expirePolicy) {
      this.#policy = null; this.#policyBlockReason = 'policy_unavailable';
      this.#policyBlockCode = 'policy_expired'; this.#quality.setPolicy(null);
    }
    return res ? { reason: res.reason, code: res.code } : null;
  }

  #scheduleCooldownResume(): void {
    if (this.#handles.retry !== null || this.#quality.cooldownUntil === null) return;
    if (this.#disposed || this.#cleanupPoisoned || this.#revoked || this.#backgrounded) return;
    if (this.#consecutiveFailures >= this.#maxConsecutiveFailures) return;
    const waitMs = Math.max(1, this.#quality.cooldownUntil - this.#now());
    this.#backoffUntil = this.#now() + waitMs;
    this.#handles.retry = this.#timers.setTimeout(() => {
      this.#handles.retry = null; this.#backoffUntil = null;
      void this.#maybeStartBackgroundAttempt();
    }, waitMs);
  }

  async #maybeStartBackgroundAttempt(): Promise<void> {
    if (this.#disposed || this.#activeAttemptId !== null) return;
    while (this.#pendingCancel !== null) {
      await this.#pendingCancel;
      if (this.#disposed || this.#activeAttemptId !== null) return;
    }
    const barred = this.#checkBarredReason();
    if (barred !== null) {
      this.#stayOnRelayReason = barred.reason;
      if (barred.code === 'quality_cooldown') this.#scheduleCooldownResume();
      this.#emit('attempt_skipped', barred.reason, barred.code, false);
      return;
    }
    const capability = await this.#checkCapability!().catch(() =>
      Object.freeze({ available: false as const, reason: 'native_module_incompatible' as const }),
    );
    if (this.#disposed || this.#activeAttemptId !== null) return;
    if (!capability.available) {
      const mapped = mapCapabilityFailure(capability.reason);
      this.#stayOnRelayReason = mapped.reason;
      this.#emit('attempt_skipped', mapped.reason, mapped.code, false);
      return;
    }
    const postCapBar = this.#checkBarredReason();
    if (postCapBar !== null) {
      this.#stayOnRelayReason = postCapBar.reason;
      if (postCapBar.code === 'quality_cooldown') this.#scheduleCooldownResume();
      this.#emit('attempt_skipped', postCapBar.reason, postCapBar.code, false);
      return;
    }
    const ctx = this.#relayContext!; const policy = this.#policy!;
    this.#attemptSequence += 1;
    const attemptId = `p2p-${ctx.routeGeneration}-${this.#attemptSequence}`;
    const abort = new AbortController();
    this.#activeAttemptId = attemptId; this.#activeAbort = abort;
    this.#candidateState = 'gathering'; this.#iceState = 'not_started';
    this.#authState = 'not_started'; this.#qualityState = 'not_started';
    this.#switchState = 'blocked'; this.#effectivePath = this.#relayReady ? 'relay' : 'none';
    this.#stayOnRelayReason = 'checking_direct'; this.#quality.resetWindows('not_started');
    this.#emit('attempt_started', 'checking_direct', 'none', false);
    this.#startStageTimer('signaling', attemptId, this.#timeouts.signalingMs, 'direct_unavailable', 'signaling_timeout');

    let ticket: unknown;
    try {
      ticket = await withP2pTimeout(
        this.#timers,
        this.#requestTicket!({
          attemptId, gatewayId: ctx.gatewayId, deviceId: ctx.deviceId, routeGeneration: ctx.routeGeneration,
          gatewayKeyEpoch: ctx.gatewayKeyEpoch, deviceKeyEpoch: ctx.deviceKeyEpoch, grantRevision: ctx.grantRevision,
          capabilitySetDigest: ctx.capabilitySetDigest, policyRevision: policy.policyRevision, killGeneration: policy.killGeneration,
        }, abort.signal),
        this.#timeouts.signalingMs,
        'signaling_timeout',
      );
    } catch (error) {
      if (!this.#isActiveAttempt(attemptId)) return;
      await this.#failActiveAttempt(attemptId, 'direct_unavailable',
        error instanceof P2pTimeoutError ? 'signaling_timeout' : 'ticket_request_failed', true);
      return;
    }
    if (!this.#isActiveAttempt(attemptId)) return;
    this.#activeSessionId = extractTicketSessionId(ticket);
    let handle: P2pAttemptHandleContract;
    try {
      handle = await this.#startAttempt!({ attemptId, ticket, signal: abort.signal, callbacks: this.#createAttemptCallbacks(attemptId) });
    } catch {
      if (!this.#isActiveAttempt(attemptId)) return;
      await this.#failActiveAttempt(attemptId, 'direct_unavailable', 'unknown_error', true); return;
    }
    if (!this.#isActiveAttempt(attemptId)) {
      const wasPoisoned = this.#cleanupPoisoned;
      await this.#safeCancelHandle(handle, 'cancelled');
      if (!wasPoisoned && this.#cleanupPoisoned && !this.#disposed) this.#publishSnapshot(this.#now());
      return;
    }
    this.#activeHandle = handle;
    if (this.#activeSessionId === null) this.#activeSessionId = extractTicketSessionId(null, handle.ticketSessionId);
  }

  #createAttemptCallbacks(boundAttemptId: string): P2pStartAttemptCallbacks {
    const isCurrent = (id: string): boolean => {
      if (id === boundAttemptId && this.#isActiveAttempt(boundAttemptId)) return true;
      this.#record('attempt_skipped', this.#stayOnRelayReason, 'stale_attempt_ignored', false);
      return false;
    };
    const callbacks: P2pStartAttemptCallbacks = {
      onCandidateState: (attemptId: string, state: CandidateState) => {
        if (!isCurrent(attemptId)) return;
        if (!isCandidateTransitionAllowed(this.#candidateState, state)) {
          this.#record('candidate_state', this.#stayOnRelayReason, 'stale_attempt_ignored', false); return;
        }
        this.#candidateState = state;
        this.#record('candidate_state', this.#stayOnRelayReason, 'none', false);
        if (state === 'failed') void this.#failActiveAttempt(boundAttemptId, 'direct_unavailable', 'ice_failed', true);
        else this.#publishSnapshot(this.#now());
      },
      onIceState: (attemptId: string, state: IceState) => {
        if (!isCurrent(attemptId)) return;
        if ((state !== 'not_started' && this.#candidateState !== 'complete') || !isIceTransitionAllowed(this.#iceState, state)) {
          this.#record('ice_state', this.#stayOnRelayReason, 'stale_attempt_ignored', false); return;
        }
        const prevIceState = this.#iceState;
        this.#iceState = state;
        if (state === 'checking') {
          this.#clearTimer('signaling');
          this.#startStageTimer('ice', boundAttemptId, this.#timeouts.iceMs, 'direct_unavailable', 'ice_timeout');
        } else if (state === 'connected') {
          this.#clearTimer('signaling'); this.#clearTimer('ice');
          // ADR 0041 §4.3.2: start the 5s Noise timer only on the first connected transition before auth completes.
          if (prevIceState !== 'connected' && (this.#authState === 'not_started' || this.#authState === 'handshaking')) {
            this.#startStageTimer('noise', boundAttemptId, this.#timeouts.noiseMs, 'auth_invalidated', 'noise_timeout');
          }
        }
        this.#record('ice_state', this.#stayOnRelayReason, 'none', false);
        if (state === 'failed' || state === 'closed') void this.#failActiveAttempt(boundAttemptId, 'direct_unavailable', 'ice_failed', true);
        else this.#publishSnapshot(this.#now());
      },
      onAuthState: (attemptId: string, state: AuthState, meta?: Readonly<{ p2pBindingDigest?: string; leaseValid?: boolean }>) => {
        if (!isCurrent(attemptId)) return;
        if (state === 'not_started') {
          if (this.#authState !== 'not_started') this.#record('auth_state', this.#stayOnRelayReason, 'stale_attempt_ignored', false);
          return;
        }
        if (this.#iceState !== 'connected' || !isAuthTransitionAllowed(this.#authState, state)) {
          this.#record('auth_state', this.#stayOnRelayReason, 'stale_attempt_ignored', false); return;
        }
        if (state === 'handshaking') {
          this.#authState = 'handshaking';
          this.#startStageTimer('noise', boundAttemptId, this.#timeouts.noiseMs, 'auth_invalidated', 'noise_timeout');
          this.#emit('auth_state', this.#stayOnRelayReason, 'none', false); return;
        }
        this.#clearTimer('noise');
        if (state === 'authenticated') {
          if (!isLowercaseSha256Hex(meta?.p2pBindingDigest) || meta?.leaseValid === false) {
            void this.#failActiveAttempt(boundAttemptId, 'auth_invalidated', 'noise_failed', false); return;
          }
          if (this.#authState === 'authenticated') {
            if (this.#activeBindingDigest !== meta.p2pBindingDigest) {
              void this.#failActiveAttempt(boundAttemptId, 'auth_invalidated', 'noise_failed', false);
            }
            return;
          }
          this.#authState = 'authenticated'; this.#activeBindingDigest = meta.p2pBindingDigest;
          this.#emit('auth_state', this.#stayOnRelayReason, 'none', false); return;
        }
        this.#authState = 'failed';
        void this.#failActiveAttempt(boundAttemptId, 'auth_invalidated', 'noise_failed', true);
      },
      onQualityPair: (attemptId: string, input: Readonly<{ relay: unknown; direct: unknown; now?: number }>) => {
        if (!isCurrent(attemptId)) return;
        if (this.#authState !== 'authenticated') {
          this.#record('quality_state', this.#stayOnRelayReason, 'stale_attempt_ignored', false); return;
        }
        const now = input.now ?? this.#now();
        if (this.#policy === null || now >= this.#policy.expiresAt) {
          this.#trackCancel(this.#abortActiveOrFallback('policy_changed', 'policy_unavailable', 'policy_expired')); return;
        }
        const res = this.#quality.evaluateWindow({
          relay: input.relay, direct: input.direct, now, isDirectEffective: this.#effectivePath === 'direct',
          expectedRouteGeneration: this.#relayContext?.routeGeneration, expectedSessionId: this.#activeSessionId ?? undefined,
          expectedBindingDigest: this.#activeBindingDigest ?? undefined,
        });
        this.#qualityState = res.qualityState;
        this.#record('quality_evaluated', res.reason, res.code, false, res.rttBucket, res.throughputBucket);
        if (this.#effectivePath === 'direct' && res.qualityState !== 'passed') {
          void this.#fallbackFromDirect(boundAttemptId, res.reason, res.code, res.qualityState === 'degraded'); return;
        }
        if (res.accepted && res.code === 'quality_accepted' && res.qualityState === 'passed' && this.#effectivePath === 'relay') {
          this.#publishSnapshot(now); void this.#runHandoff(boundAttemptId); return;
        }
        if (this.#effectivePath === 'relay' && !res.accepted) this.#stayOnRelayReason = res.reason;
        this.#publishSnapshot(now);
      },
      onError: (attemptId: string, input: Readonly<{ code: P2pDiagnosticCode; retryable: boolean; reason?: P2pStayOnRelayReason }>) => {
        if (!isCurrent(attemptId)) return;
        if (input.code === 'cleanup_failed') { this.#poisonCleanup(boundAttemptId); return; }
        if (input.code === 'revoked') this.#revoked = true;
        void this.#failActiveAttempt(boundAttemptId, input.reason ?? reasonForP2pErrorCode(input.code), input.code, input.retryable);
      },
      onClosed: (attemptId: string, input: Readonly<{ cleanup: 'complete' | 'failed' }>) => {
        if (!isCurrent(attemptId)) return;
        if (input.cleanup === 'failed') { this.#poisonCleanup(boundAttemptId); return; }
        this.#record('attempt_closed', this.#stayOnRelayReason, 'none', false);
        if (this.#effectivePath === 'direct') void this.#fallbackFromDirect(boundAttemptId, 'direct_unavailable', 'ice_failed', true);
        else { this.#clearActiveAttemptState(); this.#publishSnapshot(this.#now()); }
      },
    };
    return Object.freeze(callbacks);
  }

  async #runHandoff(attemptId: string): Promise<void> {
    if (this.#handoffInProgress || !this.#isActiveAttempt(attemptId) || this.#authState !== 'authenticated' ||
      this.#qualityState !== 'passed' || this.#effectivePath !== 'relay' || !this.#relayReady ||
      this.#activeBindingDigest === null || this.#activeSessionId === null || this.#relayContext === null) return;
    this.#handoffInProgress = true;
    try {
      const outcome = await runP2pHandoffSequence({
        coordinator: this.#handoffCoordinator, timers: this.#timers, attemptId,
        p2pSessionId: this.#activeSessionId, routeGeneration: this.#relayContext.routeGeneration,
        p2pBindingDigest: this.#activeBindingDigest, relayConnectionEpoch: this.#relayContext.connectionEpoch ?? null,
        signal: this.#activeAbort!.signal, prepareTimeoutMs: this.#timeouts.handoffPrepareMs, commitTimeoutMs: this.#timeouts.handoffCommitMs,
        canContinue: () => this.#isActiveAttempt(attemptId) && !this.#revoked && !this.#backgrounded &&
          !this.#cleanupPoisoned && this.#relayReady && this.#policy !== null &&
          this.#policy.killGeneration > this.#killBlockedUntilAbove && this.#now() < this.#policy.expiresAt &&
          this.#authState === 'authenticated' && this.#qualityState === 'passed',
        onSwitchPhase: (phase) => {
          this.#switchState = phase;
          if (phase === 'barrier') this.#publishSnapshot(this.#now());
          else this.#emit(phase === 'preparing' ? 'handoff_prepare' : 'handoff_commit', 'checking_direct', 'none', false);
        },
      });
      if (outcome.status === 'aborted') return;
      if (outcome.status === 'disabled') {
        this.#switchState = 'blocked'; this.#effectivePath = 'relay'; this.#stayOnRelayReason = 'handoff_disabled';
        this.#emit('handoff_prepare', 'handoff_disabled', 'handoff_disabled', false); return;
      }
      if (outcome.status === 'rolled_back') {
        this.#switchState = 'rolled_back'; this.#effectivePath = 'relay'; this.#stayOnRelayReason = outcome.reason;
        this.#emit('handoff_rollback', outcome.reason, outcome.code, outcome.retryable); return;
      }
      this.#switchState = 'committed'; this.#effectivePath = 'direct'; this.#stayOnRelayReason = 'none';
      this.#consecutiveFailures = 0; this.#backoffUntil = null;
      this.#emit('handoff_commit', 'none', 'handoff_committed', false);
    } finally {
      this.#handoffInProgress = false;
    }
  }

  async #abortActiveOrFallback(cancelReason: P2pAttemptCancelReason, stayReason: P2pStayOnRelayReason, code: P2pDiagnosticCode): Promise<void> {
    const wasDirect = this.#effectivePath === 'direct';
    const handle = this.#activeHandle;
    const abort = this.#activeAbort;
    const prev = { attemptId: this.#activeAttemptId, p2pSessionId: this.#activeSessionId, routeGeneration: this.#relayContext?.routeGeneration ?? null };
    this.#clearActiveAttemptState();
    this.#effectivePath = this.#relayReady ? 'relay' : 'none';
    this.#switchState = wasDirect ? 'fallback_only' : 'blocked';
    this.#stayOnRelayReason = stayReason;
    abort?.abort();
    if (handle !== null) await this.#safeCancelHandle(handle, cancelReason);
    if (wasDirect) {
      this.#record('fallback_to_relay', stayReason, code, false);
      await this.#handoffCoordinator.fallbackToRelay({ ...prev, reason: stayReason, code }).catch(() => undefined);
    }
    this.#publishSnapshot(this.#now());
  }

  async #fallbackFromDirect(attemptId: string, reason: P2pStayOnRelayReason, code: P2pDiagnosticCode, scheduleRetry: boolean): Promise<void> {
    if (!this.#isActiveAttempt(attemptId)) return;
    const handle = this.#activeHandle;
    const abort = this.#activeAbort;
    const prev = { attemptId, p2pSessionId: this.#activeSessionId, routeGeneration: this.#relayContext?.routeGeneration ?? null };
    this.#clearActiveAttemptState();
    this.#effectivePath = this.#relayReady ? 'relay' : 'none';
    this.#switchState = 'fallback_only';
    this.#stayOnRelayReason = reason;
    this.#record('fallback_to_relay', reason, code, scheduleRetry);
    abort?.abort();
    const cancelTask = (async () => {
      if (handle !== null) await this.#safeCancelHandle(handle, 'cancelled');
      await this.#handoffCoordinator.fallbackToRelay({ ...prev, reason, code }).catch(() => undefined);
      if (scheduleRetry) this.#scheduleRetryOrExhaust(reason);
      if (!this.#disposed) this.#publishSnapshot(this.#now());
    })();
    this.#trackCancel(cancelTask);
    this.#publishSnapshot(this.#now());
    await cancelTask;
  }

  async #failActiveAttempt(attemptId: string, reason: P2pStayOnRelayReason, code: P2pDiagnosticCode, retryable: boolean): Promise<void> {
    if (!this.#isActiveAttempt(attemptId)) return;
    const isRetryable = retryable && !NON_RETRYABLE_P2P_CODES.has(code) && !NON_RETRYABLE_P2P_REASONS.has(reason);
    if (this.#effectivePath === 'direct') {
      await this.#fallbackFromDirect(attemptId, reason, code, isRetryable); return;
    }
    const handle = this.#activeHandle;
    const abort = this.#activeAbort;
    this.#clearActiveAttemptState();
    this.#effectivePath = this.#relayReady ? 'relay' : 'none';
    this.#switchState = 'blocked';
    this.#stayOnRelayReason = reason;
    this.#record('attempt_failed', reason, code, isRetryable);
    abort?.abort();
    if (handle !== null) {
      const cancelTask = this.#safeCancelHandle(handle, 'cancelled');
      this.#trackCancel(cancelTask);
      await cancelTask;
    }
    if (isRetryable && !this.#cleanupPoisoned) this.#scheduleRetryOrExhaust(reason);
    this.#publishSnapshot(this.#now());
  }

  #scheduleRetryOrExhaust(reason: P2pStayOnRelayReason): void {
    if (this.#disposed || this.#cleanupPoisoned || this.#revoked || this.#backgrounded) return;
    this.#consecutiveFailures += 1;
    if (this.#consecutiveFailures >= this.#maxConsecutiveFailures) {
      this.#backoffUntil = null; this.#clearTimer('retry');
      this.#stayOnRelayReason = 'attempt_limit_reached';
      this.#record('backoff_exhausted', 'attempt_limit_reached', 'attempt_limit_reached', false);
      return;
    }
    const now = this.#now();
    const backoffDelay = computeP2pBackoffDelayMs(this.#consecutiveFailures, this.#retryBaseMs, this.#maxBackoffMs, this.#random());
    const cooldownRemaining = this.#quality.cooldownUntil === null ? 0 : Math.max(0, this.#quality.cooldownUntil - now);
    const delayMs = Math.max(backoffDelay, cooldownRemaining);
    this.#backoffUntil = now + delayMs;
    this.#stayOnRelayReason = reason === 'direct_unavailable' ? 'backoff_cooling' : reason;
    this.#record('backoff_scheduled', this.#stayOnRelayReason, 'backoff_scheduled', true);
    this.#clearTimer('retry');
    this.#handles.retry = this.#timers.setTimeout(() => {
      this.#handles.retry = null; this.#backoffUntil = null;
      void this.#maybeStartBackgroundAttempt();
    }, delayMs);
  }

  #poisonCleanup(attemptId: string): void {
    if (!this.#isActiveAttempt(attemptId) && this.#cleanupPoisoned) return;
    const wasDirect = this.#effectivePath === 'direct';
    const abort = this.#activeAbort;
    const prev = { attemptId: this.#activeAttemptId, p2pSessionId: this.#activeSessionId, routeGeneration: this.#relayContext?.routeGeneration ?? null };
    this.#cleanupPoisoned = true;
    this.#clearAllTimers();
    this.#clearActiveAttemptState();
    this.#effectivePath = this.#relayReady ? 'relay' : 'none';
    this.#switchState = wasDirect ? 'fallback_only' : 'blocked';
    this.#stayOnRelayReason = 'cleanup_blocked';
    abort?.abort();
    if (wasDirect) {
      this.#record('fallback_to_relay', 'cleanup_blocked', 'cleanup_failed', false);
      this.#trackCancel(this.#handoffCoordinator.fallbackToRelay({ ...prev, reason: 'cleanup_blocked', code: 'cleanup_failed' }).catch(() => undefined));
    }
    this.#emit('cleanup_poisoned', 'cleanup_blocked', 'cleanup_failed', false);
  }

  async #safeCancelHandle(handle: P2pAttemptHandleContract, reason: P2pAttemptCancelReason): Promise<void> {
    try {
      const result = await handle.cancel(reason);
      if (result?.cleanupFailed !== true) return;
    } catch {
      // Fall through to poison cleanup state while keeping Relay healthy.
    }
    this.#cleanupPoisoned = true; this.#clearTimer('schedule'); this.#clearTimer('retry');
    this.#stayOnRelayReason = 'cleanup_blocked';
    this.#record('cleanup_poisoned', 'cleanup_blocked', 'cleanup_failed', false);
  }

  #startStageTimer(kind: 'signaling' | 'ice' | 'noise', attemptId: string, ms: number, reason: P2pStayOnRelayReason, code: P2pDiagnosticCode): void {
    if (this.#handles[kind] !== null) return;
    this.#handles[kind] = this.#timers.setTimeout(() => {
      this.#handles[kind] = null;
      if (this.#isActiveAttempt(attemptId)) void this.#failActiveAttempt(attemptId, reason, code, true);
    }, ms);
  }

  #clearTimer(kind: TimerKind): void {
    const handle = this.#handles[kind];
    if (handle === null) return;
    this.#timers.clearTimeout(handle); this.#handles[kind] = null;
  }

  #clearAllTimers(): void {
    (['schedule', 'retry', 'signaling', 'ice', 'noise'] as const).forEach((k) => this.#clearTimer(k));
  }

  #clearActiveAttemptState(): void {
    this.#clearTimer('signaling'); this.#clearTimer('ice'); this.#clearTimer('noise');
    this.#activeAttemptId = null; this.#activeSessionId = null; this.#activeBindingDigest = null;
    this.#activeHandle = null; this.#activeAbort = null; this.#handoffInProgress = false;
    this.#candidateState = 'not_requested'; this.#iceState = 'not_started';
    this.#authState = 'not_started'; this.#qualityState = 'not_started';
  }

  #isActiveAttempt(attemptId: string): boolean {
    return !this.#disposed && this.#activeAttemptId === attemptId;
  }

  #emit(event: P2pDiagnosticEvent, reason: P2pStayOnRelayReason, code: P2pDiagnosticCode, retryable: boolean): void {
    this.#record(event, reason, code, retryable);
    this.#publishSnapshot(this.#now());
  }

  #record(event: P2pDiagnosticEvent, reason: P2pStayOnRelayReason, code: P2pDiagnosticCode, retryable: boolean, rttBucket: P2pRttBucket = 'none', throughputBucket: P2pThroughputBucket = 'none'): void {
    this.#diagnostics.record({
      at: this.#now(), event, candidateState: this.#candidateState, iceState: this.#iceState,
      authState: this.#authState, qualityState: this.#qualityState, switchState: this.#switchState,
      effectivePath: this.#effectivePath, reason, code, attemptSequence: this.#attemptSequence,
      rttBucket, throughputBucket, retryable,
    });
  }

  #publishSnapshot(at: number): void {
    const isDirectValid = this.#effectivePath === 'direct' && this.#switchState === 'committed' &&
      this.#authState === 'authenticated' && this.#qualityState === 'passed';
    const snapshot: P2pPathStatusSnapshot = Object.freeze({
      candidateState: this.#candidateState, iceState: this.#iceState, authState: this.#authState,
      qualityState: this.#qualityState, switchState: this.#switchState,
      effectivePath: isDirectValid ? 'direct' : this.#relayReady ? 'relay' : 'none',
      stayOnRelayReason: this.#stayOnRelayReason, attemptId: this.#activeAttemptId,
      consecutiveFailures: this.#consecutiveFailures, backoffUntil: this.#backoffUntil,
      policyRevision: this.#policy?.policyRevision ?? null, killGeneration: this.#highestKillGeneration,
      routeGeneration: this.#relayContext?.routeGeneration ?? null, relayReady: this.#relayReady,
      lastUpdatedAt: at, diagnostics: this.#diagnostics.snapshot(),
    });
    this.#snapshot = snapshot;
    this.#onStateChange?.(snapshot);
  }
}
