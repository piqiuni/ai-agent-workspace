import crypto from "node:crypto";
import {
  MAX_ACTIVE_DIRECT_SESSIONS,
  MAX_CONCURRENT_ATTEMPTS,
  P2pContractError,
  encodeCandidateTicketDigestInput,
  parseCandidateTicket,
  type CandidateTicket,
} from "@sovrel/p2p-transport";

import { GatewayP2pAttempt } from "./attempt.js";
import {
  assertGatewayP2pAuthorityMatches,
} from "./authority.js";
import { deriveTicketScope } from "./binding.js";
import {
  GatewayP2pError,
  normalizeGatewayP2pError,
} from "./errors.js";
import { createLazyNodeDataChannelRuntimeFactory } from "./nodeRuntime.js";
import { systemGatewayP2pTimers } from "./timers.js";
import type {
  GatewayP2pAdapterOptions,
  GatewayP2pAdapterStats,
  GatewayP2pAttemptContext,
  GatewayP2pAttemptHandle,
  GatewayP2pAttemptInitialize,
  GatewayP2pOpenAttemptInput,
  GatewayP2pProtocolConnection,
  GatewayP2pRuntime,
  GatewayP2pSignalProjection,
} from "./types.js";

const ROUTE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export class GatewayP2pAdapter {
  readonly #options: GatewayP2pAdapterOptions;
  readonly #enabled: boolean;
  readonly #sessions = new Map<string, GatewayP2pAttempt>();
  readonly #consumedSessions = new Map<
    string,
    { readonly candidateTicketDigest: string; readonly expiresAt: number }
  >();
  readonly #activeIds = new Set<string>();
  readonly #trackedConnections = new Set<{
    readonly deviceId: string;
    readonly connection: GatewayP2pProtocolConnection;
    retired: boolean;
  }>();
  readonly #byDevice = new Map<string, string>();
  readonly #now: () => number;
  readonly #randomBytes: (size: number) => Uint8Array;
  readonly #timers: import("./types.js").GatewayP2pTimers;
  readonly #runtimeFactory: import("./types.js").GatewayP2pRuntimeFactory;
  #runtime: GatewayP2pRuntime | null = null;
  #openSerial: Promise<void> = Promise.resolve();
  #disposed = false;
  #cleanupBlocked = false;
  #closed = false;

  constructor(options: GatewayP2pAdapterOptions) {
    if (
      typeof options !== "object" ||
      options === null ||
      typeof options.authorize !== "function" ||
      typeof options.createProtocolConnection !== "function" ||
      typeof options.gatewayX25519PrivateKey !== "function"
    ) {
      throw new GatewayP2pError("p2p_invalid_request", "P2P adapter options are invalid");
    }
    if (!options.noiseEngine || typeof options.noiseEngine.startResponder !== "function") {
      throw new GatewayP2pError("p2p_invalid_request", "P2P Noise engine is required");
    }
    this.#options = options;
    this.#enabled = options.enabled !== false;
    this.#now = options.now ?? Date.now;
    this.#randomBytes =
      options.randomBytes ?? ((size) => Uint8Array.from(crypto.randomBytes(size)));
    this.#timers = options.timers ?? systemGatewayP2pTimers;
    this.#runtimeFactory =
      options.runtimeFactory ?? createLazyNodeDataChannelRuntimeFactory();
  }

  get enabled(): boolean {
    return this.#enabled && !this.#disposed;
  }

  async openAttempt(input: GatewayP2pOpenAttemptInput): Promise<GatewayP2pAttemptHandle> {
    this.#assertAdapterOpen();
    const operation = this.#openSerial.then(() => {
      this.#assertAdapterOpen();
      return this.#openAttemptUnlocked(input);
    });
    this.#openSerial = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async revokeDevice(deviceId: string): Promise<void> {
    if (typeof deviceId !== "string" || deviceId.length === 0) return;
    const targets = [...this.#sessions.values()].filter(
      (attempt) => attempt.getSnapshot().deviceId === deviceId,
    );
    const results = await Promise.allSettled(
      targets.map((attempt) => attempt.revoke()),
    );
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failure) throw normalizeGatewayP2pError(failure.reason, "p2p_cleanup_failed");
  }

  async closeSession(
    p2pSessionId: string,
    reason: import("@sovrel/p2p-transport").CloseReason = "normal",
  ): Promise<void> {
    const attempt = this.#sessions.get(p2pSessionId);
    if (!attempt) return;
    await attempt.close(reason);
  }

  async evictExpired(): Promise<void> {
    const now = this.#now();
    for (const [sessionId, consumed] of this.#consumedSessions) {
      if (consumed.expiresAt <= now) this.#consumedSessions.delete(sessionId);
    }
    const expired: GatewayP2pAttempt[] = [];
    for (const attempt of this.#sessions.values()) {
      const id = attempt.p2pSessionId;
      if (this.#activeIds.has(id)) {
        const leaseExpiresAt = attempt.sessionExpiresAt();
        if (leaseExpiresAt === null || leaseExpiresAt <= now) expired.push(attempt);
      } else if (attempt.ticketExpiresAt() <= now) {
        expired.push(attempt);
      }
    }
    for (const attempt of expired) {
      try {
        await attempt.cancel("timeout");
      } catch (error) {
        this.#cleanupBlocked = true;
        throw normalizeGatewayP2pError(error, "p2p_cleanup_failed");
      }
    }
  }

  stats(): GatewayP2pAdapterStats {
    return Object.freeze({
      attempts: [...this.#sessions.keys()].filter((id) => !this.#activeIds.has(id)).length,
      activeSessions: this.#activeIds.size,
      cleanupBlocked: this.#cleanupBlocked,
      runtimeLoaded: this.#runtime !== null,
    });
  }

  inspectWriteState(deviceId: string): {
    readonly inspectable: boolean;
    readonly connections: number;
    readonly inFlightWrites: number;
  } {
    let connections = 0;
    let inFlightWrites = 0;
    for (const tracked of this.#trackedConnections) {
      let count: number;
      try {
        count = tracked.connection.inFlightCount();
      } catch {
        return { inspectable: false, connections: 0, inFlightWrites: 0 };
      }
      if (!Number.isSafeInteger(count) || count < 0) {
        return { inspectable: false, connections: 0, inFlightWrites: 0 };
      }
      if (count === 0) {
        if (tracked.retired) this.#trackedConnections.delete(tracked);
        continue;
      }
      if (tracked.deviceId !== deviceId) continue;
      connections += 1;
      inFlightWrites += count;
    }
    if (this.#trackedConnections.size > 512) {
      return { inspectable: false, connections: 0, inFlightWrites: 0 };
    }
    return { inspectable: true, connections, inFlightWrites };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#disposed = true;
    const errors: unknown[] = [];
    for (const attempt of [...this.#sessions.values()]) {
      try {
        await attempt.cancel("cancelled");
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await this.#options.noiseEngine.close?.();
    } catch (error) {
      errors.push(error);
    }
    try {
      this.#runtime?.cleanup?.();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) {
      this.#cleanupBlocked = true;
      throw new GatewayP2pError("p2p_cleanup_failed", "Gateway P2P cleanup failed", {
        cause: errors[0],
      });
    }
  }

  async #openAttemptUnlocked(input: GatewayP2pOpenAttemptInput): Promise<GatewayP2pAttemptHandle> {
    this.#assertAdapterOpen();
    const projection = validateProjection(input.projection);
    let ticket: CandidateTicket;
    try {
      ticket = parseCandidateTicket(projection.ticket);
    } catch (error) {
      if (error instanceof P2pContractError) {
        throw new GatewayP2pError("p2p_ticket_rejected", "P2P ticket failed validation", {
          cause: error,
        });
      }
      throw normalizeGatewayP2pError(error, "p2p_ticket_rejected");
    }
    const now = this.#now();
    if (
      now < ticket.issuedAt ||
      now >= ticket.expiresAt ||
      ticket.expiresAt - ticket.issuedAt !== 15_000
    ) {
      throw new GatewayP2pError("p2p_ticket_expired", "P2P ticket is not active");
    }
    const scope = deriveTicketScope(ticket);
    if (
      projection.ticket.p2pSessionId !== ticket.p2pSessionId ||
      projection.candidateTicketDigest !== scope.candidateTicketDigest ||
      projection.sessionScopeDigest !== scope.sessionScopeDigest
    ) {
      throw new GatewayP2pError(
        "p2p_binding_mismatch",
        "P2P ticket projection does not match the signed ticket",
      );
    }
    if (!this.#options.verifyTicket) {
      throw new GatewayP2pError("p2p_ticket_rejected", "P2P ticket verifier is unavailable");
    }
    let verified = false;
    try {
      verified = await this.#options.verifyTicket(
        ticket,
        encodeCandidateTicketDigestInput(ticket),
      );
    } catch (error) {
      throw new GatewayP2pError("p2p_ticket_rejected", "P2P ticket verification failed", {
        cause: error,
      });
    }
    this.#assertAdapterOpen();
    this.#assertTicketActive(ticket);
    if (verified !== true) {
      throw new GatewayP2pError("p2p_ticket_rejected", "P2P ticket signature is invalid");
    }

    await this.evictExpired();
    this.#assertAdapterOpen();
    this.#assertTicketActive(ticket);
    const consumed = this.#consumedSessions.get(ticket.p2pSessionId);
    if (consumed) {
      if (consumed.candidateTicketDigest !== scope.candidateTicketDigest) {
        throw new GatewayP2pError(
          "p2p_binding_mismatch",
          "P2P session identifier is bound to another ticket",
        );
      }
      throw new GatewayP2pError(
        "p2p_ticket_consumed",
        "P2P ticket and session were already consumed",
      );
    }
    let initialAuthority;
    try {
      initialAuthority = await this.#options.authorize({
        ticket,
        candidateTicketDigest: scope.candidateTicketDigest,
        sessionScopeDigest: scope.sessionScopeDigest,
        stage: "ticket",
        routeId: projection.routeId,
        connectionId: projection.connectionId,
      });
    } catch (error) {
      throw new GatewayP2pError(
        "p2p_authorization_changed",
        "P2P authorization could not be verified",
        { cause: error },
      );
    }
    this.#assertAdapterOpen();
    this.#assertTicketActive(ticket);
    if (!initialAuthority) {
      throw new GatewayP2pError(
        "p2p_identity_revoked",
        "P2P device or route authorization is not active",
      );
    }
    try {
      assertGatewayP2pAuthorityMatches(initialAuthority, ticket, projection, this.#now());
    } catch (error) {
      throw normalizeGatewayP2pError(error, "p2p_authorization_changed");
    }
    if (this.#cleanupBlocked) {
      throw new GatewayP2pError(
        "p2p_cleanup_blocked",
        "Gateway P2P is blocked after a native cleanup failure",
      );
    }

    const deviceKey = `${ticket.gatewayId}\u0000${ticket.deviceId}`;
    const existingId = this.#byDevice.get(deviceKey);
    if (existingId) {
      const existing = this.#sessions.get(existingId);
      if (existing) {
        if (this.#activeIds.has(existingId)) {
          throw new GatewayP2pError(
            "p2p_device_attempt_exists",
            "This device already has an active direct session",
          );
        }
        try {
          await existing.cancel("cancelled");
        } catch (error) {
          this.#cleanupBlocked = true;
          throw normalizeGatewayP2pError(error, "p2p_cleanup_blocked");
        }
        this.#assertAdapterOpen();
        this.#assertTicketActive(ticket);
      } else {
        this.#byDevice.delete(deviceKey);
      }
    }
    await this.evictExpired();
    this.#assertAdapterOpen();
    this.#assertTicketActive(ticket);
    if (this.#attemptCount() >= MAX_CONCURRENT_ATTEMPTS) {
      throw new GatewayP2pError(
        "p2p_attempt_limit",
        "Gateway P2P concurrent attempt limit was reached",
      );
    }
    if (this.#sessions.has(ticket.p2pSessionId)) {
      throw new GatewayP2pError(
        "p2p_binding_mismatch",
        "P2P session identifier was already used",
      );
    }

    if (!this.#runtime) {
      try {
        this.#runtime = this.#runtimeFactory.create();
      } catch (error) {
        throw normalizeGatewayP2pError(error, "p2p_runtime_unavailable");
      }
    }
    const context: GatewayP2pAttemptContext = {
      runtime: this.#runtime,
      noiseEngine: this.#options.noiseEngine,
      now: this.#now,
      randomBytes: this.#randomBytes,
      timers: this.#timers,
      ...(this.#options.stunServers === undefined
        ? {}
        : { stunServers: this.#options.stunServers }),
      ...(this.#options.stunAllowedHosts === undefined
        ? {}
        : { stunAllowedHosts: this.#options.stunAllowedHosts }),
      ...(this.#options.writeGate === undefined
        ? {}
        : { writeGate: this.#options.writeGate }),
      ...(this.#options.allowStagedRequest === undefined
        ? {}
        : { allowStagedRequest: this.#options.allowStagedRequest }),
      gatewayX25519PrivateKey: this.#options.gatewayX25519PrivateKey,
      authorize: async (authorizationInput) => {
        if (this.#disposed) return null;
        const snapshot = await this.#options.authorize(authorizationInput);
        return this.#disposed ? null : snapshot;
      },
      createProtocolConnection: (factoryInput) => {
        const raw = this.#options.createProtocolConnection(factoryInput);
        const tracked = {
          deviceId: factoryInput.auth.deviceId,
          connection: raw,
          retired: false,
        };
        this.#trackedConnections.add(tracked);
        const connection: GatewayP2pProtocolConnection = {
          receive: (input) => raw.receive(input),
          ...(raw.receiveBinary
            ? {
                receiveBinary: (input: Uint8Array) => raw.receiveBinary!(input),
              }
            : {}),
          close: async (reason) => {
            try {
              await raw.close(reason);
            } finally {
              tracked.retired = true;
            }
          },
          invalidateAuthorization: async () => {
            try {
              await raw.invalidateAuthorization();
            } finally {
              tracked.retired = true;
            }
          },
          inFlightCount: () => raw.inFlightCount(),
          outcomeUnknownCount: () => raw.outcomeUnknownCount(),
        };
        return connection;
      },
      ...(this.#options.classifyRequest === undefined
        ? {}
        : { classifyRequest: this.#options.classifyRequest }),
      reserveActive: (attempt) => this.#reserveActive(attempt),
      release: (attempt) => this.#release(attempt),
      onCleanupFailed: () => {
        this.#cleanupBlocked = true;
      },
    };
    const initialize: GatewayP2pAttemptInitialize = {
      ticket,
      projection,
      scope,
      initialAuthority,
      ...(input.callbacks === undefined ? {} : { callbacks: input.callbacks }),
    };
    let attempt: GatewayP2pAttempt;
    try {
      attempt = new GatewayP2pAttempt(context, initialize);
    } catch (error) {
      throw normalizeGatewayP2pError(error, "p2p_authorization_changed");
    }
    if (this.#disposed) {
      await attempt.cancel("cancelled").catch(() => {});
      throw new GatewayP2pError("p2p_closed", "Gateway P2P adapter is closed");
    }
    this.#sessions.set(attempt.p2pSessionId, attempt);
    this.#byDevice.set(deviceKey, attempt.p2pSessionId);
    this.#consumedSessions.set(attempt.p2pSessionId, {
      candidateTicketDigest: scope.candidateTicketDigest,
      expiresAt: ticket.expiresAt,
    });
    return attempt;
  }

  #attemptCount(): number {
    let count = 0;
    for (const id of this.#sessions.keys()) {
      if (!this.#activeIds.has(id)) count += 1;
    }
    return count;
  }

  async #reserveActive(attempt: GatewayP2pAttempt): Promise<void> {
    if (
      this.#disposed ||
      this.#cleanupBlocked ||
      this.#sessions.get(attempt.p2pSessionId) !== attempt
    ) {
      throw new GatewayP2pError("p2p_closed", "P2P attempt is no longer active");
    }
    await this.evictExpired();
    this.#assertAdapterOpen();
    if (
      this.#sessions.get(attempt.p2pSessionId) !== attempt ||
      !attempt.isOpen()
    ) {
      throw new GatewayP2pError("p2p_closed", "P2P attempt closed while reserving an active slot");
    }
    if (this.#activeIds.has(attempt.p2pSessionId)) return;
    if (this.#activeIds.size >= MAX_ACTIVE_DIRECT_SESSIONS) {
      throw new GatewayP2pError(
        "p2p_session_limit",
        "Gateway P2P active direct session limit was reached",
      );
    }
    this.#activeIds.add(attempt.p2pSessionId);
  }

  #release(attempt: GatewayP2pAttempt): void {
    const id = attempt.p2pSessionId;
    if (this.#sessions.get(id) === attempt) this.#sessions.delete(id);
    this.#activeIds.delete(id);
    const snapshot = attempt.getSnapshot();
    const deviceKey = `${snapshot.gatewayId}\u0000${snapshot.deviceId}`;
    if (this.#byDevice.get(deviceKey) === id) this.#byDevice.delete(deviceKey);
  }

  #assertAdapterOpen(): void {
    if (!this.#enabled) {
      throw new GatewayP2pError("p2p_disabled", "Gateway P2P is disabled");
    }
    if (this.#disposed) {
      throw new GatewayP2pError("p2p_closed", "Gateway P2P adapter is closed");
    }
    if (this.#cleanupBlocked) {
      throw new GatewayP2pError(
        "p2p_cleanup_blocked",
        "Gateway P2P is blocked after a native cleanup failure",
      );
    }
  }

  #assertTicketActive(ticket: CandidateTicket): void {
    const now = this.#now();
    if (now < ticket.issuedAt || now >= ticket.expiresAt) {
      throw new GatewayP2pError("p2p_ticket_expired", "P2P ticket is not active");
    }
  }
}

function validateProjection(input: unknown): GatewayP2pSignalProjection {
  if (
    typeof input !== "object" ||
    input === null ||
    (input as GatewayP2pSignalProjection).authenticated !== true ||
    (input as GatewayP2pSignalProjection).role !== "mobile" ||
    typeof (input as GatewayP2pSignalProjection).routeId !== "string" ||
    !ROUTE_ID.test((input as GatewayP2pSignalProjection).routeId) ||
    typeof (input as GatewayP2pSignalProjection).connectionId !== "string" ||
    (input as GatewayP2pSignalProjection).connectionId.length < 1 ||
    (input as GatewayP2pSignalProjection).connectionId.length > 128 ||
    CONTROL.test((input as GatewayP2pSignalProjection).connectionId) ||
    typeof (input as GatewayP2pSignalProjection).candidateTicketDigest !== "string" ||
    typeof (input as GatewayP2pSignalProjection).sessionScopeDigest !== "string" ||
    typeof (input as GatewayP2pSignalProjection).ticket !== "object" ||
    (input as GatewayP2pSignalProjection).ticket === null
  ) {
    throw new GatewayP2pError(
      "p2p_invalid_request",
      "Authenticated P2P signaling projection is invalid",
    );
  }
  return input as GatewayP2pSignalProjection;
}

