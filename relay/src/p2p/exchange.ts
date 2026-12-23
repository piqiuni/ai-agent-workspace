import {
  emitP2PSignalingAudit,
  type P2PSignalingAuditEvent,
} from "./audit.js";
import type {
  P2PSignalingAuthorizationBinding,
  P2PSignalingPrincipal,
} from "./authorization.js";
import type { P2PRole, P2PSignalingType } from "./constants.js";
import {
  type ConfirmP2PSignalingReceiptResult,
  type ExpireP2PSignalingResult,
  type OpenP2PSignalingSessionResult,
  type P2PSignalingExchangeLimits,
  type P2PSignalingExchangeOptions,
  type P2PSignalingExchangeStats,
  type P2PSignalingRevocationReason,
  type P2PSignalingSessionState,
  type P2PSignalingSessionView,
  type QueryP2PSignalingResult,
  type QueriedSignalingEnvelope,
  type RetryState,
  type StoredSignalingMessage,
  type StoredSignalingSession,
  type SubmitP2PSignalingEnvelopeResult,
  type SubmitP2PSignalingEnvelopeOptions,
} from "./exchangeTypes.js";
import {
  P2PSignalingError,
  isP2PRole,
  isRecord,
  signalingDigestsEqual,
  validateP2PSignalingSessionBinding,
  type ParsedSignalingEnvelope,
  type P2PSignalingSessionBinding,
} from "./envelope.js";
import { parseP2PSignalingEnvelope } from "./envelopeParser.js";
import {
  ACTIVE_ATTEMPT_STATES,
  TERMINAL_STATES,
  auditCode,
  bindingMatchesAuthorization,
  bindingsEqual,
  mapAuthorizationError,
  opposite,
  prepareStageUpdate,
  resolveLimits,
  sessionMatchesAuthorization,
  validPrincipal,
  validateCommitTokenProof,
  validateConfirmInput,
} from "./exchangeSupport.js";
import { P2PSignalingOperationLimiter } from "./operationLimiter.js";
import { validateEnvelopeAgainstTicket, validateP2PSignalingTicketProjection } from "./ticketProjection.js";

const SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class P2PSignalingExchange {
  readonly #now: () => number;
  readonly #authorizer: P2PSignalingExchangeOptions["authorizer"];
  readonly #limits: P2PSignalingExchangeLimits;
  readonly #audit: P2PSignalingExchangeOptions["audit"];
  readonly #sessions = new Map<string, StoredSignalingSession>();
  readonly #activeByPair = new Map<string, string>();
  readonly #retries = new Map<string, RetryState>();
  readonly #operationLimiter: P2PSignalingOperationLimiter;

  constructor(options: P2PSignalingExchangeOptions) {
    if (typeof options.authorizer !== "function") {
      throw new TypeError("p2p signaling authorizer hook is required");
    }
    this.#now = options.now ?? Date.now;
    this.#authorizer = options.authorizer;
    this.#limits = resolveLimits(options.limits ?? {});
    this.#audit = options.audit;
    this.#operationLimiter = new P2PSignalingOperationLimiter(this.#limits);
  }

  get limits(): P2PSignalingExchangeLimits {
    return this.#limits;
  }

  openSession(
    principal: P2PSignalingPrincipal,
    bindingInput: unknown,
    ticketInput: unknown,
  ): OpenP2PSignalingSessionResult {
    const now = this.#now();
    let role: P2PRole = isP2PRole(principal?.role) ? principal.role : "gateway";
    try {
      this.#requirePrincipal(principal);
      role = principal.role;
      this.#operationLimiter.consume(principal, now);
      const binding = validateP2PSignalingSessionBinding(bindingInput);
      const ticket = validateP2PSignalingTicketProjection(ticketInput);
      if (principal.role !== "gateway") {
        throw new P2PSignalingError("forbidden", "only gateway may open a signaling session");
      }
      const authorization = this.#authorize(principal, now);
      if (!bindingMatchesAuthorization(binding, authorization)) {
        throw new P2PSignalingError("stale_binding", "ticket binding does not match live state");
      }
      const { expired, purged } = this.#expireDue(now);
      if (expired > 0) {
        emitP2PSignalingAudit(
          this.#audit,
          now,
          "p2p_signaling_expired",
          "gateway",
          "success",
          "expired",
        );
      }
      void purged;
      const ttl = binding.expiresAt - binding.issuedAt;
      if (ttl !== this.#limits.sessionTtlMs) {
        throw new P2PSignalingError("invalid_request", "ticket TTL must be fixed at 15 seconds");
      }
      if (binding.issuedAt > now) {
        throw new P2PSignalingError("invalid_request", "ticket issue time is in the future");
      }
      if (binding.expiresAt <= now) {
        throw new P2PSignalingError("ticket_expired", "ticket has expired");
      }
      const existing = this.#sessions.get(binding.p2pSessionId);
      if (existing) {
        if (
          bindingsEqual(existing.binding, binding) &&
          existing.state === "ticket_issued" &&
          existing.envelopeCount === 0
        ) {
          return Object.freeze({ created: false, session: this.#sessionView(existing) });
        }
        throw new P2PSignalingError("replay", "p2p session ID is already used");
      }
      this.#checkRetryGate(binding, now);
      const pairKey = this.#pairKey(binding);
      const priorId = this.#activeByPair.get(pairKey);
      if (priorId && priorId !== binding.p2pSessionId) {
        const prior = this.#sessions.get(priorId);
        if (prior && !TERMINAL_STATES.has(prior.state)) this.#supersede(prior, now);
      }
      const activeAttempts = [...this.#sessions.values()].filter((session) =>
        ACTIVE_ATTEMPT_STATES.has(session.state),
      ).length;
      const activeSessions = [...this.#sessions.values()].filter(
        (session) => !TERMINAL_STATES.has(session.state),
      ).length;
      if (
        activeAttempts >= this.#limits.maxConcurrentAttempts ||
        activeSessions >= this.#limits.maxActiveSessions
      ) {
        throw new P2PSignalingError("limit_exceeded", "p2p signaling concurrency limit reached");
      }
      const session: StoredSignalingSession = {
        accountId: authorization.accountId,
        binding,
        ticket,
        state: "ticket_issued",
        createdAt: now,
        updatedAt: now,
        offerDigest: null,
        signalingBindingDigest: null,
        p2pBindingDigest: null,
        messages: { gateway: [], mobile: [] },
        nonces: new Set<string>(),
        lastSeq: { gateway: 0, mobile: 0 },
        confirmedThrough: { gateway: 0, mobile: 0 },
        candidates: { gateway: 0, mobile: 0 },
        candidateIndexes: { gateway: new Set(), mobile: new Set() },
        confirmEnvelopes: { gateway: false, mobile: false },
        envelopeCount: 0,
        ciphertextBytes: 0,
        hasAnswer: false,
        purgeAfter: null,
        revocationReason: null,
      };
      this.#sessions.set(binding.p2pSessionId, session);
      this.#activeByPair.set(pairKey, binding.p2pSessionId);
      emitP2PSignalingAudit(
        this.#audit,
        now,
        "p2p_signaling_session_opened",
        "gateway",
        "success",
        "ok",
      );
      return Object.freeze({ created: true, session: this.#sessionView(session) });
    } catch (error) {
      this.#rejectAudit(role, error, now);
      throw this.#safeError(error);
    }
  }

  submit(
    principal: P2PSignalingPrincipal,
    envelopeInput: unknown,
    options: SubmitP2PSignalingEnvelopeOptions = {},
  ): SubmitP2PSignalingEnvelopeResult {
    const now = this.#now();
    let role: P2PRole = isP2PRole(principal?.role) ? principal.role : "gateway";
    try {
      this.#requirePrincipal(principal);
      role = principal.role;
      this.#operationLimiter.consume(principal, now);
      this.#expireDue(now);
      const authorization = this.#authorize(principal, now);
      const parsed = parseP2PSignalingEnvelope(envelopeInput);
      if (parsed.canonicalBytes.byteLength > this.#limits.maxEnvelopeBytes) {
        throw new P2PSignalingError("payload_too_large", "signaling envelope exceeds its limit");
      }
      const envelope = parsed.envelope;
      const session = this.#requireSession(principal, envelope.p2pSessionId, authorization, now);
      if (
        parsed.envelopeBytes >
        Math.min(this.#limits.maxEnvelopeBytes, session.ticket.limits.maxEnvelopeBytes)
      ) {
        throw new P2PSignalingError("limit_exceeded", "ticket envelope byte limit reached");
      }
      if (principal.role !== envelope.senderRole) {
        throw new P2PSignalingError("role_swap", "envelope sender role does not match route role");
      }
      this.#validateEnvelopeBinding(session, parsed, now);
      validateEnvelopeAgainstTicket(envelope, session.ticket, this.#limits.maxCandidatesPerRole);
      const existing = session.messages[principal.role].find(
        (message) => message.seq === envelope.seq,
      );
      if (existing) {
        if (
          existing.nonce === envelope.nonce &&
          signalingDigestsEqual(existing.envelopeDigest, parsed.envelopeDigest)
        ) {
          return Object.freeze({
            accepted: true as const,
            duplicate: true,
            envelopeDigest: parsed.envelopeDigest,
            state: session.state,
            confirmedThrough: Object.freeze({ ...session.confirmedThrough }),
          });
        }
        throw new P2PSignalingError("replay", "same sequence was submitted with different bytes");
      }
      validateCommitTokenProof(session, envelope, options);
      if (session.nonces.has(envelope.nonce)) {
        throw new P2PSignalingError("replay", "envelope nonce was already used");
      }
      if (session.state === "closed") {
        throw new P2PSignalingError("session_closed", "signaling session is closed");
      }
      if (
        session.envelopeCount >=
        Math.min(this.#limits.maxEnvelopesPerSession, session.ticket.limits.maxSignalingEnvelopes)
      ) {
        throw new P2PSignalingError("limit_exceeded", "envelope count limit reached");
      }
      if (
        session.ciphertextBytes + parsed.envelopeBytes >
        Math.min(
          this.#limits.maxSessionCiphertextBytes,
          session.ticket.limits.maxTotalCiphertextBytes,
        )
      ) {
        throw new P2PSignalingError("limit_exceeded", "ciphertext byte limit reached");
      }
      const expectedSeq = session.lastSeq[principal.role] + 1;
      if (envelope.seq !== expectedSeq) {
        throw new P2PSignalingError("out_of_order", "envelope sequence is out of order");
      }
      const update = prepareStageUpdate(session, envelope);
      let newCandidateIndexes: number[] = [];
      if (envelope.type === "candidate-batch") {
        newCandidateIndexes = envelope.candidates.map((candidate) => candidate.candidateIndex);
        if (
          newCandidateIndexes.some((index) =>
            session.candidateIndexes[principal.role].has(index),
          ) ||
          new Set(newCandidateIndexes).size !== newCandidateIndexes.length
        ) {
          throw new P2PSignalingError("replay", "candidateIndex was reused");
        }
      }
      const nextCandidates =
        session.candidates[principal.role] +
        (envelope.type === "candidate-batch" ? envelope.candidates.length : 0);
      if (
        nextCandidates >
        Math.min(
          this.#limits.maxCandidatesPerRole,
          session.ticket.limits.maxCandidatesPerEnd,
          session.ticket.candidatePolicy.maxCandidatesPerEnd,
        )
      ) {
        throw new P2PSignalingError("limit_exceeded", "candidate count limit reached");
      }
      const message: StoredSignalingMessage = {
        seq: envelope.seq,
        nonce: envelope.nonce,
        envelopeDigest: parsed.envelopeDigest,
        type: envelope.type,
        envelope,
        ciphertextBytes: parsed.envelopeBytes,
        receivedAt: now,
      };
      session.messages[principal.role].push(message);
      session.nonces.add(envelope.nonce);
      session.lastSeq[principal.role] = envelope.seq;
      session.envelopeCount += 1;
      session.ciphertextBytes += parsed.envelopeBytes;
      session.candidates[principal.role] = nextCandidates;
      for (const index of newCandidateIndexes) {
        session.candidateIndexes[principal.role].add(index);
      }
      session.updatedAt = now;
      if (update.setOffer) {
        session.offerDigest = update.offerDigest;
        session.signalingBindingDigest = update.signalingBindingDigest;
      }
      if (update.setAnswer) {
        session.hasAnswer = true;
        session.p2pBindingDigest = update.p2pBindingDigest;
      }
      if (update.setConfirmEnvelope) {
        session.confirmEnvelopes[principal.role] = true;
        if (principal.role === "mobile") {
          this.#retries.delete(this.#pairKey(session.binding));
        }
      }
      if (update.close) {
        session.state = "closed";
        if (!session.confirmEnvelopes.mobile && !session.confirmEnvelopes.gateway) {
          this.#recordFailure(session, now);
        }
      } else if (update.setConfirmEnvelope) {
        if (principal.role === "mobile") session.state = "confirmed";
      } else if (ACTIVE_ATTEMPT_STATES.has(update.nextState)) {
        session.state = update.nextState;
      }
      emitP2PSignalingAudit(
        this.#audit,
        now,
        "p2p_signaling_envelope_accepted",
        role,
        "success",
        "ok",
        parsed.envelopeBytes,
      );
      return Object.freeze({
        accepted: true as const,
        duplicate: false,
        envelopeDigest: parsed.envelopeDigest,
        state: session.state,
        confirmedThrough: Object.freeze({ ...session.confirmedThrough }),
      });
    } catch (error) {
      this.#rejectAudit(role, error, now);
      throw this.#safeError(error);
    }
  }

  query(
    principal: P2PSignalingPrincipal,
    request: { readonly p2pSessionId: string },
  ): QueryP2PSignalingResult {
    const now = this.#now();
    let role: P2PRole = isP2PRole(principal?.role) ? principal.role : "gateway";
    try {
      this.#requirePrincipal(principal);
      role = principal.role;
      this.#operationLimiter.consume(principal, now);
      this.#expireDue(now);
      if (
        !isRecord(request) ||
        Object.keys(request).length !== 1 ||
        !Object.hasOwn(request, "p2pSessionId") ||
        typeof request.p2pSessionId !== "string" ||
        !SESSION_ID_PATTERN.test(request.p2pSessionId)
      ) {
        throw new P2PSignalingError("invalid_request", "query request is invalid");
      }
      const authorization = this.#authorize(principal, now);
      const session = this.#requireSession(
        principal,
        request.p2pSessionId,
        authorization,
        now,
      );
      const other = opposite(principal.role);
      const through = session.confirmedThrough[other];
      const messages: QueriedSignalingEnvelope[] = session.messages[other]
        .filter((message) => message.seq > through)
        .map((message) =>
          Object.freeze({
            envelope: Object.freeze({ ...message.envelope }),
            envelopeDigest: message.envelopeDigest,
            receivedAt: message.receivedAt,
          }),
        );
      return Object.freeze({
        messages: Object.freeze(messages),
        sessionState: session.state,
        confirmedThrough: through,
        expiresAt: session.binding.expiresAt,
      });
    } catch (error) {
      this.#rejectAudit(role, error, now);
      throw this.#safeError(error);
    }
  }

  confirmReceipt(
    principal: P2PSignalingPrincipal,
    input: unknown,
  ): ConfirmP2PSignalingReceiptResult {
    const now = this.#now();
    let role: P2PRole = isP2PRole(principal?.role) ? principal.role : "gateway";
    try {
      this.#requirePrincipal(principal);
      role = principal.role;
      this.#operationLimiter.consume(principal, now);
      this.#expireDue(now);
      const confirmation = validateConfirmInput(input);
      const authorization = this.#authorize(principal, now);
      const session = this.#requireSession(
        principal,
        confirmation.p2pSessionId,
        authorization,
        now,
      );
      if (confirmation.senderRole === principal.role) {
        throw new P2PSignalingError("role_swap", "participant cannot confirm its own envelope");
      }
      const senderRole = confirmation.senderRole;
      const message = session.messages[senderRole].find(
        (candidate) => candidate.seq === confirmation.seq,
      );
      if (!message) {
        if (confirmation.seq > session.lastSeq[senderRole]) {
          throw new P2PSignalingError(
            "confirmation_out_of_order",
            "confirmation references an envelope that has not arrived",
          );
        }
        throw new P2PSignalingError("not_found", "confirmation envelope was not found");
      }
      if (
        message.nonce !== confirmation.nonce ||
        !signalingDigestsEqual(message.envelopeDigest, confirmation.envelopeDigest)
      ) {
        throw new P2PSignalingError("tamper", "confirmation does not match stored envelope");
      }
      const through = session.confirmedThrough[senderRole];
      if (confirmation.seq <= through) {
        throw new P2PSignalingError(
          "duplicate_confirmation",
          "envelope was already confirmed",
        );
      }
      if (confirmation.seq !== through + 1) {
        throw new P2PSignalingError(
          "confirmation_out_of_order",
          "confirmations must be contiguous",
        );
      }
      session.confirmedThrough[senderRole] = confirmation.seq;
      session.updatedAt = now;
      emitP2PSignalingAudit(
        this.#audit,
        now,
        "p2p_signaling_envelope_confirmed",
        role,
        "success",
        "ok",
      );
      return Object.freeze({
        confirmedThrough: confirmation.seq,
        state: session.state,
      });
    } catch (error) {
      this.#rejectAudit(role, error, now);
      throw this.#safeError(error);
    }
  }

  expire(now = this.#now()): ExpireP2PSignalingResult {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new P2PSignalingError("invalid_request", "expiry time is invalid");
    }
    const result = this.#expireDue(now);
    if (result.expired > 0) {
      emitP2PSignalingAudit(
        this.#audit,
        now,
        "p2p_signaling_expired",
        "gateway",
        "success",
        "expired",
      );
    }
    return Object.freeze(result);
  }

  revokeRoute(
    routeId: string,
    reason: P2PSignalingRevocationReason,
    now = this.#now(),
  ): number {
    let revoked = 0;
    for (const session of this.#sessions.values()) {
      if (session.binding.routeId !== routeId || TERMINAL_STATES.has(session.state)) continue;
      this.#invalidate(session, "revoked", reason, now);
      revoked += 1;
    }
    if (revoked > 0) {
      emitP2PSignalingAudit(
        this.#audit,
        now,
        "p2p_signaling_revoked",
        "gateway",
        "success",
        "revoked",
      );
    }
    return revoked;
  }

  resetRetryBudget(gatewayId: string, deviceId: string): void {
    this.#retries.delete(`${gatewayId}\0${deviceId}`);
  }

  stats(): P2PSignalingExchangeStats {
    let activeAttempts = 0;
    let activeSessions = 0;
    let tombstones = 0;
    for (const session of this.#sessions.values()) {
      if (TERMINAL_STATES.has(session.state)) tombstones += 1;
      else if (session.state !== "closed") activeSessions += 1;
      if (ACTIVE_ATTEMPT_STATES.has(session.state)) activeAttempts += 1;
    }
    return Object.freeze({
      sessions: this.#sessions.size,
      activeAttempts,
      activeSessions,
      tombstones,
      retryStates: this.#retries.size,
      operationLimiterKeys: this.#operationLimiter.size(),
    });
  }

  #requirePrincipal(principal: P2PSignalingPrincipal): void {
    if (!validPrincipal(principal)) {
      throw new P2PSignalingError("invalid_request", "signaling principal is invalid");
    }
  }

  #authorize(
    principal: P2PSignalingPrincipal,
    now: number,
  ): P2PSignalingAuthorizationBinding {
    let decision;
    try {
      decision = this.#authorizer({ principal, now });
    } catch {
      throw new P2PSignalingError("unavailable", "signaling authorization is unavailable");
    }
    if (!decision.allowed) {
      if (decision.reason === "revoked" || decision.reason === "stale_binding") {
        for (const session of this.#sessions.values()) {
          if (
            session.binding.routeId === principal.routeId &&
            !TERMINAL_STATES.has(session.state)
          ) {
            this.#invalidate(
              session,
              decision.reason === "revoked" ? "revoked" : "stale",
              decision.reason === "revoked" ? "route_revoked" : null,
              now,
            );
          }
        }
      }
      throw mapAuthorizationError(decision.reason);
    }
    return decision.binding;
  }

  #requireSession(
    principal: P2PSignalingPrincipal,
    sessionId: string,
    authorization: P2PSignalingAuthorizationBinding,
    now: number,
  ): StoredSignalingSession {
    const session = this.#sessions.get(sessionId);
    if (
      !session ||
      session.binding.routeId !== principal.routeId ||
      session.accountId !== authorization.accountId
    ) {
      throw new P2PSignalingError("not_found", "signaling session was not found");
    }
    if (session.state === "expired") {
      throw new P2PSignalingError("session_expired", "signaling session has expired");
    }
    if (session.state === "revoked") {
      throw new P2PSignalingError("revoked", "signaling session is revoked");
    }
    if (session.state === "stale") {
      throw new P2PSignalingError("stale_binding", "signaling binding is stale");
    }
    if (session.state === "superseded") {
      throw new P2PSignalingError("not_found", "signaling session was superseded");
    }
    if (!sessionMatchesAuthorization(session, authorization)) {
      this.#invalidate(session, "stale", null, now);
      throw new P2PSignalingError("stale_binding", "signaling binding is stale");
    }
    if (session.binding.expiresAt <= now) {
      this.#invalidate(session, "expired", null, now);
      throw new P2PSignalingError("session_expired", "signaling session has expired");
    }
    return session;
  }

  #validateEnvelopeBinding(
    session: StoredSignalingSession,
    parsed: ParsedSignalingEnvelope,
    now: number,
  ): void {
    const envelope = parsed.envelope;
    if (
      envelope.p2pSessionId !== session.binding.p2pSessionId ||
      envelope.sessionScopeDigest !== session.binding.sessionScopeDigest
    ) {
      throw new P2PSignalingError("digest_mismatch", "envelope binding does not match session");
    }
    if (
      envelope.sentAt < session.binding.issuedAt ||
      envelope.sentAt > now ||
      envelope.expiresAt <= envelope.sentAt ||
      envelope.expiresAt > session.binding.expiresAt ||
      envelope.expiresAt - envelope.sentAt > this.#limits.sessionTtlMs ||
      envelope.expiresAt <= now
    ) {
      throw new P2PSignalingError("ticket_expired", "envelope time bounds are invalid");
    }
  }

  #checkRetryGate(binding: P2PSignalingSessionBinding, now: number): void {
    const state = this.#retries.get(this.#pairKey(binding));
    if (!state) return;
    if (state.failures >= this.#limits.maxFailures) {
      throw new P2PSignalingError(
        "retry_limit",
        "automatic p2p signaling retries are exhausted",
      );
    }
    if (state.nextRetryAt !== null && now < state.nextRetryAt) {
      throw new P2PSignalingError(
        "retry_cooldown",
        "p2p signaling retry is cooling down",
        state.nextRetryAt - now,
      );
    }
  }

  #expireDue(now: number): ExpireP2PSignalingResult {
    let expired = 0;
    for (const session of [...this.#sessions.values()]) {
      if (!TERMINAL_STATES.has(session.state) && session.binding.expiresAt <= now) {
        const failed =
          session.state !== "confirmed" && session.state !== "closed";
        this.#invalidate(session, "expired", null, now);
        if (failed) this.#recordFailure(session, session.binding.expiresAt);
        expired += 1;
      }
    }
    let purged = 0;
    for (const [id, session] of [...this.#sessions]) {
      if (session.purgeAfter !== null && session.purgeAfter <= now) {
        this.#sessions.delete(id);
        purged += 1;
      }
    }
    let tombstones = 0;
    for (const session of this.#sessions.values()) {
      if (TERMINAL_STATES.has(session.state)) tombstones += 1;
    }
    while (tombstones > this.#limits.maxTombstones) {
      let oldestId: string | null = null;
      let oldestPurge = Number.POSITIVE_INFINITY;
      for (const [id, session] of this.#sessions) {
        if (
          TERMINAL_STATES.has(session.state) &&
          (session.purgeAfter ?? Number.POSITIVE_INFINITY) < oldestPurge
        ) {
          oldestPurge = session.purgeAfter ?? Number.POSITIVE_INFINITY;
          oldestId = id;
        }
      }
      if (oldestId === null) break;
      this.#sessions.delete(oldestId);
      tombstones -= 1;
      purged += 1;
    }
    return { expired, purged, tombstones };
  }

  #invalidate(
    session: StoredSignalingSession,
    state: "expired" | "revoked" | "stale" | "superseded",
    reason: P2PSignalingRevocationReason | null,
    now: number,
  ): void {
    session.state = state;
    session.purgeAfter = now + this.#limits.tombstoneTtlMs;
    session.revocationReason = reason;
    session.updatedAt = now;
    session.messages.gateway.length = 0;
    session.messages.mobile.length = 0;
    session.nonces.clear();
    if (this.#activeByPair.get(this.#pairKey(session.binding)) === session.binding.p2pSessionId) {
      this.#activeByPair.delete(this.#pairKey(session.binding));
    }
  }

  #recordFailure(session: StoredSignalingSession, now: number): void {
    const key = this.#pairKey(session.binding);
    const existing = this.#retries.get(key);
    if (!existing && this.#retries.size >= this.#limits.maxRateKeys) {
      let oldestKey: string | null = null;
      let oldestUpdated = Number.POSITIVE_INFINITY;
      for (const [candidateKey, candidate] of this.#retries) {
        if (candidate.updatedAt < oldestUpdated) {
          oldestUpdated = candidate.updatedAt;
          oldestKey = candidateKey;
        }
      }
      if (oldestKey !== null) this.#retries.delete(oldestKey);
    }
    const failures = Math.min(this.#limits.maxFailures, (existing?.failures ?? 0) + 1);
    const delay = Math.min(
      this.#limits.retryMaxMs,
      this.#limits.retryBaseMs * 2 ** Math.max(0, failures - 1),
    );
    this.#retries.set(key, {
      failures,
      nextRetryAt: failures >= this.#limits.maxFailures ? null : now + delay,
      updatedAt: now,
    });
  }

  #supersede(session: StoredSignalingSession, now: number): void {
    this.#invalidate(session, "superseded", null, now);
  }

  #pairKey(binding: P2PSignalingSessionBinding): string {
    return `${binding.gatewayId}\0${binding.deviceId}`;
  }

  #sessionView(session: StoredSignalingSession): P2PSignalingSessionView {
    return Object.freeze({
      accountId: session.accountId,
      binding: session.binding,
      ticket: session.ticket,
      state: session.state,
      offerDigest: session.offerDigest,
      signalingBindingDigest: session.signalingBindingDigest,
      p2pBindingDigest: session.p2pBindingDigest,
      envelopeCount: session.envelopeCount,
      ciphertextBytes: session.ciphertextBytes,
      confirmedThrough: Object.freeze({ ...session.confirmedThrough }),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    });
  }

  #rejectAudit(role: P2PRole, error: unknown, now: number): void {
    const signalingError =
      error instanceof P2PSignalingError
        ? error
        : new P2PSignalingError("unavailable", "p2p signaling operation failed");
    emitP2PSignalingAudit(
      this.#audit,
      now,
      "p2p_signaling_rejected",
      role,
      "denied",
      auditCode(signalingError),
    );
  }

  #safeError(error: unknown): P2PSignalingError {
    return error instanceof P2PSignalingError
      ? error
      : new P2PSignalingError("unavailable", "p2p signaling operation failed");
  }
}

export type { P2PSignalingAuditEvent, P2PSignalingType };
