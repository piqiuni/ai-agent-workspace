import {
  P2P_WIRE_VERSION,
  parseLeaseReport,
  verifyLeaseReport,
  type CandidateTicket,
  type SignalingEnvelope,
} from "@sovrel/p2p-transport";

import { mobileGrantSetDigest } from "../identity/capabilities.js";
import type { MobileIdentityService } from "../identity/service.js";
import type { SqliteMobileIdentityRepository } from "../identity/sqliteRepository.js";
import type { MobileRelayCredentialService } from "../relay/credentialService.js";
import type {
  MobileGatewayIdentity,
} from "../gateway/identity.js";
import type {
  GatewayP2pAdapter,
} from "./adapter.js";
import { deriveTicketScope } from "./binding.js";
import { validateGatewayP2pLease } from "./authority.js";
import {
  GatewayP2pError,
  normalizeGatewayP2pError,
} from "./errors.js";
import {
  parseGatewayP2pSignaling,
} from "./signaling.js";
import {
  issueGatewayP2pCandidateTicket,
} from "./ticketIssuer.js";
import type {
  GatewayP2pAttemptCallbacks,
  GatewayP2pAttemptHandle,
  GatewayP2pLeaseState,
  GatewayP2pRelaySignalingContext,
  GatewayP2pRelaySignalingHandler,
  GatewayP2pRoutePolicy,
  GatewayP2pRoutePolicyProvider,
  GatewayP2pSignalProjection,
  GatewayP2pStunServer,
  GatewayP2pTimers,
} from "./types.js";

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_RENEWAL_DELAY_MS = 20_000;

export interface GatewayP2pProductionSignalingOptions {
  readonly adapter: GatewayP2pAdapter;
  readonly gateway: MobileGatewayIdentity;
  readonly signer: { sign(preimage: Uint8Array): Promise<string> | string };
  readonly identityRepository: Pick<
    SqliteMobileIdentityRepository,
    "findDeviceById" | "listActiveGrants"
  >;
  readonly identityService: Pick<
    MobileIdentityService,
    "authContextForDevice"
  >;
  readonly relayCredentials: Pick<
    MobileRelayCredentialService,
    "routeBindingContext"
  >;
  readonly policyProvider: GatewayP2pRoutePolicyProvider;
  readonly now: () => number;
  readonly randomBytes: (size: number) => Uint8Array;
  readonly randomUUID?: () => string;
  readonly timers: GatewayP2pTimers;
  readonly stunServers?: readonly GatewayP2pStunServer[];
  readonly resolveWriteFenceGeneration?: (
    context: GatewayP2pRelaySignalingContext,
    input: {
      readonly p2pSessionId: string;
      readonly connectionEpoch: number;
      readonly p2pBindingDigest: string;
    },
  ) => number | null | Promise<number | null>;
  readonly onCleanupError?: (error: unknown) => void;
}

interface AttemptEntry {
  readonly sessionId: string;
  readonly connectionId: string;
  readonly routeId: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly ticket: CandidateTicket;
  readonly handle: GatewayP2pAttemptHandle;
  readonly send: (message: unknown) => Promise<void>;
  sendChain: Promise<void>;
  answerSent: boolean;
  readonly pendingEnvelopes: SignalingEnvelope[];
  renewalTimer: unknown | null;
  closed: boolean;
}

export class GatewayP2pProductionSignaling
  implements GatewayP2pRelaySignalingHandler
{
  readonly #options: GatewayP2pProductionSignalingOptions;
  readonly #sessions = new Map<string, AttemptEntry>();

  constructor(options: GatewayP2pProductionSignalingOptions) {
    this.#options = options;
  }

  async handle(input: {
    readonly context: GatewayP2pRelaySignalingContext;
    readonly message: unknown;
    readonly send: (message: unknown) => Promise<void>;
  }): Promise<void> {
    let sessionId: string | undefined;
    try {
      if (!isRecord(input.message)) {
        throw new GatewayP2pError(
          "p2p_invalid_request",
          "P2P signaling message must be an object",
        );
      }
      sessionId = typeof input.message.p2pSessionId === "string"
        ? input.message.p2pSessionId
        : undefined;
      if (typeof input.message.op === "string") {
        await this.#handleControl(input.context, input.message, input.send);
        return;
      }
      await this.#handleEnvelope(input.context, input.message);
    } catch (error) {
      const normalized = error instanceof GatewayP2pError
        ? error
        : normalizeGatewayP2pError(error, "p2p_invalid_request");
      await input.send({
        v: P2P_WIRE_VERSION,
        op: "p2p.error",
        code: normalized.code,
        ...(sessionId === undefined ? {} : { p2pSessionId: sessionId }),
      }).catch(() => {});
    }
  }

  async closeConnection(connectionId: string): Promise<void> {
    const entries = [...this.#sessions.values()].filter(
      (entry) => entry.connectionId === connectionId,
    );
    const results = await Promise.allSettled(
      entries.map((entry) => this.#closeEntry(entry, "policy_changed")),
    );
    for (const result of results) {
      if (result.status === "rejected") this.#options.onCleanupError?.(result.reason);
    }
  }

  async close(): Promise<void> {
    const entries = [...this.#sessions.values()];
    const results = await Promise.allSettled(
      entries.map((entry) => this.#closeEntry(entry, "cancelled")),
    );
    for (const result of results) {
      if (result.status === "rejected") this.#options.onCleanupError?.(result.reason);
    }
  }

  async #handleControl(
    context: GatewayP2pRelaySignalingContext,
    message: Record<string, unknown>,
    send: (message: unknown) => Promise<void>,
  ): Promise<void> {
    if (message.v !== P2P_WIRE_VERSION) {
      throw new GatewayP2pError("p2p_invalid_request", "P2P control version is invalid");
    }
    if (message.op === "p2p.ticket.request") {
      requireExactKeys(message, ["v", "op"]);
      await this.#issueTicket(context, send);
      return;
    }
    if (message.op === "p2p.lease.renew") {
      requireExactKeys(message, ["v", "op", "p2pSessionId"]);
      const sessionId = requireSessionId(message.p2pSessionId);
      const entry = this.#requireEntry(sessionId, context);
      await this.#renewLease(entry);
      return;
    }
    throw new GatewayP2pError("p2p_invalid_request", "P2P control operation is unknown");
  }

  async #issueTicket(
    context: GatewayP2pRelaySignalingContext,
    send: (message: unknown) => Promise<void>,
  ): Promise<void> {
    if (!this.#options.adapter.enabled) {
      throw new GatewayP2pError("p2p_disabled", "Gateway P2P is disabled");
    }
    const now = this.#options.now();
    const policy = await this.#options.policyProvider.inspect({
      connectionId: context.connectionId,
      routeId: context.routeId,
      gatewayId: this.#options.gateway.gatewayId,
      userId: context.userId,
      deviceId: context.deviceId,
      ticketIssuedAt: now,
    });
    const normalizedPolicy = requireLivePolicy(policy, context, this.#options.gateway);
    try {
      validateGatewayP2pLease(normalizedPolicy.lease, now);
    } catch {
      throw new GatewayP2pError(
        "p2p_authorization_changed",
        "P2P policy lease is not active",
      );
    }
    const device = this.#options.identityRepository.findDeviceById(context.deviceId);
    if (
      !device ||
      device.status !== "active" ||
      device.userId !== context.userId ||
      !Number.isSafeInteger(device.publicBundle.keyEpoch) ||
      device.publicBundle.keyEpoch < 1
    ) {
      throw new GatewayP2pError("p2p_identity_revoked", "P2P device is not active");
    }
    const auth = this.#options.identityService.authContextForDevice(
      context.userId,
      context.deviceId,
    );
    const grantRevision = Number(auth?.grantRevision);
    if (
      !auth ||
      auth.userId !== context.userId ||
      auth.deviceId !== context.deviceId ||
      !Number.isSafeInteger(grantRevision) ||
      grantRevision < 1 ||
      auth.grants.length === 0
    ) {
      throw new GatewayP2pError(
        "p2p_authorization_changed",
        "P2P grant authority is unavailable",
      );
    }
    const grants = this.#options.identityRepository.listActiveGrants(
      context.deviceId,
      context.userId,
    );
    if (grants.length === 0) {
      throw new GatewayP2pError("p2p_identity_revoked", "P2P device has no active grants");
    }
    const capabilitySetDigest = mobileGrantSetDigest(
      grants.map(({ capability, resource, constraints }) => ({
        capability,
        resource,
        constraints: constraints ?? {},
      })),
    );
    const route = this.#options.relayCredentials.routeBindingContext(
      context.routeId,
      context.deviceId,
    );
    const bootstrapDigest = route?.approved?.bootstrapDigest;
    if (
      !route ||
      route.gatewayId !== this.#options.gateway.gatewayId ||
      route.approved?.userId !== context.userId ||
      !bootstrapDigest ||
      !/^[0-9a-f]{64}$/.test(bootstrapDigest)
    ) {
      throw new GatewayP2pError(
        "p2p_authorization_changed",
        "P2P Relay route binding is unavailable",
      );
    }
    const ticket = await issueGatewayP2pCandidateTicket(
      {
        gateway: this.#options.gateway,
        sign: (preimage) => this.#signTicket(preimage),
        now: () => now,
        randomBytes: this.#options.randomBytes,
        ...(this.#options.randomUUID === undefined
          ? {}
          : { randomUUID: this.#options.randomUUID }),
        ...(this.#options.stunServers === undefined
          ? {}
          : { stunServers: this.#options.stunServers }),
      },
      {
        deviceId: context.deviceId,
        deviceKeyEpoch: device.publicBundle.keyEpoch,
        grantRevision,
        capabilitySetDigest,
        p2pPolicyRevision: normalizedPolicy.p2pPolicyRevision,
        killGeneration: normalizedPolicy.killGeneration,
        routeGeneration: normalizedPolicy.routeGeneration,
        bootstrapDigest,
      },
    );
    const scope = deriveTicketScope(ticket);
    const projection: GatewayP2pSignalProjection = Object.freeze({
      authenticated: true,
      role: "mobile",
      connectionId: context.connectionId,
      routeId: context.routeId,
      ticket,
      candidateTicketDigest: scope.candidateTicketDigest,
      sessionScopeDigest: scope.sessionScopeDigest,
    });
    const entryRef: { current: AttemptEntry | null } = { current: null };
    const callbacks: GatewayP2pAttemptCallbacks = {
      onSignalingEnvelope: async (envelope) => {
        const entry = entryRef.current;
        if (!entry || entry.closed) return;
        if (!entry.answerSent) {
          entry.pendingEnvelopes.push(envelope);
          return;
        }
        await this.#enqueueSend(entry, envelope);
      },
      onNoiseAuthenticated: async () => {
        const entry = entryRef.current;
        if (!entry || entry.closed) return;
        await this.#sendLease(entry);
        this.#scheduleRenewal(entry);
      },
      onError: (error) => {
        const entry = entryRef.current;
        if (!entry || entry.closed) return;
        void this.#enqueueSend(
          entry,
          {
            v: P2P_WIRE_VERSION,
            op: "p2p.error",
            p2pSessionId: entry.sessionId,
            code: error.code,
          },
          { allowClosed: true },
        ).catch(() => {});
      },
      onClosed: (event) => {
        this.#clearSession(event.p2pSessionId);
      },
    };
    const handle = await this.#options.adapter.openAttempt({ projection, callbacks });
    const entry: AttemptEntry = {
      sessionId: ticket.p2pSessionId,
      connectionId: context.connectionId,
      routeId: context.routeId,
      userId: context.userId,
      deviceId: context.deviceId,
      ticket,
      handle,
      send,
      sendChain: Promise.resolve(),
      answerSent: false,
      pendingEnvelopes: [],
      renewalTimer: null,
      closed: false,
    };
    entryRef.current = entry;
    this.#sessions.set(entry.sessionId, entry);
    try {
      await send({
        v: P2P_WIRE_VERSION,
        op: "p2p.ticket.issued",
        ticket,
      });
    } catch (error) {
      await this.#closeEntry(entry, "failed").catch(() => {});
      throw error;
    }
  }

  async #handleEnvelope(
    context: GatewayP2pRelaySignalingContext,
    message: Record<string, unknown>,
  ): Promise<void> {
    const envelope = parseGatewayP2pSignaling(message);
    const entry = this.#requireEntry(envelope.p2pSessionId, context);
    switch (envelope.type) {
      case "offer": {
        const answer = await entry.handle.acceptOffer(envelope);
        await this.#enqueueSend(entry, answer);
        entry.answerSent = true;
        for (const pending of entry.pendingEnvelopes.splice(0)) {
          await this.#enqueueSend(entry, pending);
        }
        return;
      }
      case "candidate-batch":
        await entry.handle.acceptCandidateBatch(envelope);
        return;
      case "end-of-candidates":
        await entry.handle.acceptEndOfCandidates(envelope);
        return;
      case "close":
        await entry.handle.acceptClose(envelope);
        return;
      case "confirm": {
        const writeFenceGeneration =
          await this.#options.resolveWriteFenceGeneration?.(context, {
            p2pSessionId: envelope.p2pSessionId,
            connectionEpoch: envelope.connectionEpoch,
            p2pBindingDigest: envelope.p2pBindingDigest,
          });
        if (
          !Number.isSafeInteger(writeFenceGeneration) ||
          (writeFenceGeneration ?? -1) < 0
        ) {
          throw new GatewayP2pError(
            "p2p_write_hazard",
            "A trusted P2P write-fence generation is unavailable",
          );
        }
        const result = await entry.handle.acceptConfirm(envelope, {
          writeFenceGeneration: writeFenceGeneration!,
        });
        await this.#enqueueSend(entry, {
          v: P2P_WIRE_VERSION,
          op: "p2p.confirmed",
          p2pSessionId: result.p2pSessionId,
          connectionEpoch: result.connectionEpoch,
          p2pBindingDigest: result.p2pBindingDigest,
          ...(result.writeFenceGeneration === undefined
            ? {}
            : { writeFenceGeneration: result.writeFenceGeneration }),
        });
        return;
      }
      case "answer":
        throw new GatewayP2pError(
          "p2p_binding_mismatch",
          "Mobile may not send an Answer",
        );
    }
  }

  async #renewLease(entry: AttemptEntry): Promise<void> {
    try {
      await entry.handle.renewAuthorization();
      await this.#sendLease(entry);
      this.#scheduleRenewal(entry);
    } catch (error) {
      await entry.handle.close("policy_changed").catch(() => {});
      this.#clearSession(entry.sessionId);
      throw error;
    }
  }

  async #sendLease(entry: AttemptEntry): Promise<void> {
    const lease = requireLease(entry.handle.getLeaseState());
    const binding = entry.handle.getBindingMaterial();
    const report = parseLeaseReport({
      v: P2P_WIRE_VERSION,
      p2pSessionId: entry.sessionId,
      routeGeneration: entry.ticket.routeGeneration,
      grantRevision: entry.ticket.grantRevision,
      p2pPolicyRevision: entry.ticket.p2pPolicyRevision,
      killGeneration: entry.ticket.killGeneration,
      p2pBindingDigest: binding.p2pBindingDigest,
      sessionStartedAt: lease.sessionStartedAt,
      issuedAt: lease.issuedAt,
      expiresAt: lease.expiresAt,
      absoluteExpiresAt: lease.absoluteExpiresAt,
    });
    verifyLeaseReport(report, entry.ticket, binding, this.#options.now());
    await this.#enqueueSend(entry, report);
  }

  #scheduleRenewal(entry: AttemptEntry): void {
    this.#cancelRenewal(entry);
    if (entry.closed) return;
    const lease = entry.handle.getLeaseState();
    if (!lease) return;
    const remaining = lease.expiresAt - this.#options.now();
    if (!Number.isSafeInteger(remaining) || remaining <= 0) return;
    const delay = Math.max(
      1,
      Math.min(MAX_RENEWAL_DELAY_MS, Math.floor(remaining / 2)),
    );
    entry.renewalTimer = this.#options.timers.setTimeout(() => {
      entry.renewalTimer = null;
      if (entry.closed || this.#sessions.get(entry.sessionId) !== entry) return;
      void this.#renewLease(entry).catch((error) => {
        this.#options.onCleanupError?.(error);
        this.#clearSession(entry.sessionId);
      });
    }, delay);
  }

  #cancelRenewal(entry: AttemptEntry): void {
    if (entry.renewalTimer === null) return;
    this.#options.timers.clearTimeout(entry.renewalTimer);
    entry.renewalTimer = null;
  }

  #enqueueSend(
    entry: AttemptEntry,
    message: unknown,
    options: { readonly allowClosed?: boolean } = {},
  ): Promise<void> {
    const operation = entry.sendChain.then(async () => {
      if (entry.closed && options.allowClosed !== true) {
        throw new GatewayP2pError("p2p_closed", "P2P Relay signaling is closed");
      }
      await entry.send(message);
    });
    entry.sendChain = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  #requireEntry(
    sessionId: string,
    context: GatewayP2pRelaySignalingContext,
  ): AttemptEntry {
    const entry = this.#sessions.get(sessionId);
    if (
      !entry ||
      entry.closed ||
      entry.connectionId !== context.connectionId ||
      entry.routeId !== context.routeId ||
      entry.userId !== context.userId ||
      entry.deviceId !== context.deviceId
    ) {
      throw new GatewayP2pError(
        "p2p_session_not_found",
        "P2P attempt is not active on this Relay connection",
      );
    }
    return entry;
  }

  async #closeEntry(
    entry: AttemptEntry,
    reason: "policy_changed" | "cancelled" | "failed",
  ): Promise<void> {
    if (entry.closed) return;
    entry.closed = true;
    this.#cancelRenewal(entry);
    if (this.#sessions.get(entry.sessionId) === entry) {
      this.#sessions.delete(entry.sessionId);
    }
    await entry.handle.close(reason);
  }

  #clearSession(sessionId: string): void {
    const entry = this.#sessions.get(sessionId);
    if (!entry) return;
    entry.closed = true;
    this.#cancelRenewal(entry);
    this.#sessions.delete(sessionId);
  }

  async #signTicket(preimage: Uint8Array): Promise<Uint8Array> {
    const encoded = await this.#options.signer.sign(preimage);
    let raw: Buffer;
    if (/^[0-9a-f]{128}$/u.test(encoded)) {
      raw = Buffer.from(encoded, "hex");
    } else {
      raw = Buffer.from(encoded, "base64url");
      if (raw.toString("base64url") !== encoded) {
        throw new GatewayP2pError(
          "p2p_ticket_rejected",
          "Gateway P2P ticket signer returned an invalid signature",
        );
      }
    }
    if (raw.byteLength !== 64) {
      throw new GatewayP2pError(
        "p2p_ticket_rejected",
        "Gateway P2P ticket signer returned an invalid signature",
      );
    }
    return Uint8Array.from(raw);
  }
}

function requireLivePolicy(
  policy: GatewayP2pRoutePolicy | null,
  context: GatewayP2pRelaySignalingContext,
  gateway: Pick<MobileGatewayIdentity, "gatewayId">,
): GatewayP2pRoutePolicy {
  if (
    !policy ||
    policy.relayRouteId !== context.routeId ||
    policy.relaySessionId !== context.connectionId ||
    policy.relayHealthy !== true ||
    !Number.isSafeInteger(policy.routeGeneration) ||
    policy.routeGeneration < 1 ||
    !Number.isSafeInteger(policy.p2pPolicyRevision) ||
    policy.p2pPolicyRevision < 1 ||
    !Number.isSafeInteger(policy.killGeneration) ||
    policy.killGeneration < 0 ||
    gateway.gatewayId.length === 0
  ) {
    throw new GatewayP2pError(
      "p2p_authorization_changed",
      "P2P Relay session policy is not active",
    );
  }
  return policy;
}

function requireLease(lease: GatewayP2pLeaseState | null): GatewayP2pLeaseState {
  if (!lease) {
    throw new GatewayP2pError(
      "p2p_authorization_changed",
      "P2P session lease is unavailable",
    );
  }
  return lease;
}

function requireSessionId(value: unknown): string {
  if (typeof value !== "string" || !UUID_V4.test(value)) {
    throw new GatewayP2pError("p2p_invalid_request", "P2P session id is invalid");
  }
  return value;
}

function requireExactKeys(record: Record<string, unknown>, keys: readonly string[]): void {
  if (
    Object.keys(record).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(record, key))
  ) {
    throw new GatewayP2pError("p2p_invalid_request", "P2P control fields are invalid");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
