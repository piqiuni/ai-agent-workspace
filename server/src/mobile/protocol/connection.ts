import { createHash, randomUUID } from "node:crypto";
import {
  BINARY_TRANSFER_FRAME_HEADER_BYTES,
  UUID_PATTERN,
  decodeBinaryTransferFrame,
  parseProtocolMessage,
  parseStrictJson,
  selectProtocolVersion,
  validateRequestForCapability,
  validateResponse,
  validateWelcome,
  type CapabilityListPage,
  type JsonValue,
  type OperationReceipt,
  type ProtocolError,
  type ProtocolLimits,
  type ProtocolMessage,
  type Request,
  type Response,
  type StreamAck,
  type SubscribeParams,
  type Welcome,
} from "@sovrel/mobile-contracts";
import { MobileProtocolRegistry } from "./capabilities.js";
import {
  DEFAULT_PROTOCOL_FEATURES,
  cloneSanitizedError,
  decodePageToken,
  encodePageToken,
  extractReplyTo,
  isUuid,
  rejectUnknownKeys,
  requireReplayStream,
  resolveFeatures,
  resolveLimits,
  validateAuth,
  validateOperationResult,
  validateUuid,
} from "./connectionSupport.js";
import {
  MobileProtocolDisabledError,
  MobileProtocolError,
  normalizeProtocolError,
  protocolErrorFor,
} from "./errors.js";
import { readMobileProtocolFeatureGate } from "./featureGate.js";
import { operationFingerprint } from "./fingerprint.js";
import { ProtocolSubscriptionManager } from "./subscriptionManager.js";
import type {
  MobileAuthContext,
  MobileMethodCallContext,
  MobileOperationCallContext,
  MobileProtocolRequestRecord,
  MobileProtocolRuntimeOptions,
  MobileReadMethodRegistration,
  MobileStreamMethodRegistration,
  ResolvedMobileMethod,
} from "./types.js";

const MAX_CONNECTION_REQUEST_IDS = 4096;

export type MobileProtocolConnectionState =
  | "transport_authenticated"
  | "hello_sent"
  | "ready"
  | "draining"
  | "closed";

export class MobileProtocolConnection {
  readonly connectionId: string;
  readonly connectionEpoch: string;
  private state: MobileProtocolConnectionState = "transport_authenticated";
  private readonly options: MobileProtocolRuntimeOptions;
  private readonly registry: MobileProtocolRegistry;
  private readonly auth: MobileAuthContext;
  private readonly limits: ProtocolLimits;
  private readonly now: () => number;
  private readonly uuid: () => string;
  private readonly features: readonly string[];
  private readonly activeRequests = new Map<string, MobileProtocolRequestRecord>();
  private readonly seenRequestIds = new Set<string>();
  private subscriptions: ProtocolSubscriptionManager | undefined;
  private resolvedCapabilities: ReturnType<MobileProtocolRegistry["resolve"]> | undefined;
  private transportBroken = false;

  private constructor(options: MobileProtocolRuntimeOptions) {
    const gate = readMobileProtocolFeatureGate(options.env);
    const enabled = options.enabled ?? gate.enabled;
    if (!enabled) throw new MobileProtocolDisabledError(gate.rawValue);
    validateAuth(options.auth);
    if (!options.gatewayVersion.trim()) throw new Error("gatewayVersion is required");
    this.options = options;
    this.registry = options.registry;
    this.auth = Object.freeze({
      ...options.auth,
      grants: Object.freeze([...new Set(options.auth.grants)]),
    });
    this.limits = resolveLimits(options.limits);
    this.now = options.now ?? Date.now;
    this.uuid = options.randomUUID ?? randomUUID;
    this.connectionId = options.connectionId ?? this.uuid();
    this.connectionEpoch = options.connectionEpoch ?? this.uuid();
    validateUuid(this.connectionId);
    if (!this.connectionEpoch.trim()) throw new Error("connectionEpoch is required");
    this.features = resolveFeatures(options.protocolFeatures, options.operationLedger.durable);
  }

  static create(options: MobileProtocolRuntimeOptions): MobileProtocolConnection {
    return new MobileProtocolConnection(options);
  }

  phase(): MobileProtocolConnectionState {
    return this.state;
  }

  capabilityDigest(): string | undefined {
    return this.resolvedCapabilities?.digest;
  }

  inFlightCount(): number {
    return this.activeRequests.size;
  }

  outcomeUnknownCount(): number {
    return this.options.operationLedger.countOutcomeUnknown(
      { userId: this.auth.userId, deviceId: this.auth.deviceId },
      this.now(),
    );
  }

  subscriptionCount(): number {
    return this.subscriptions?.count() ?? 0;
  }

  async receive(input: unknown): Promise<void> {
    if (this.state === "closed") return;
    let message: ProtocolMessage;
    try {
      message = this.parseInbound(input);
    } catch (error) {
      await this.handleInboundFailure(input, error);
      return;
    }

    if (message.type === "hello") {
      await this.handleHello(message);
      return;
    }
    if (message.type === "request") {
      if (this.state !== "ready") {
        await this.sendError(message.requestId, protocolErrorFor("not_ready"));
        return;
      }
      await this.handleRequest(message);
      return;
    }
    if (message.type === "stream.ack") {
      if (this.state !== "ready" || !this.subscriptions) {
        await this.close("protocol_violation");
        return;
      }
      try {
        await this.subscriptions.acknowledge(message);
        await this.subscriptions.flush();
      } catch (error) {
        const protocolError = normalizeProtocolError(error);
        await this.close(protocolError.messageKey);
      }
      return;
    }

    // Client-originated welcome/response/stream frames are invalid by direction.
    const replyTo =
      message.type === "welcome" ? message.replyTo
        : message.type === "response" ? message.replyTo
          : message.type === "stream" ? message.subscriptionId
            : undefined;
    if (replyTo && UUID_PATTERN.test(replyTo)) {
      await this.sendError(replyTo, protocolErrorFor("unexpected_message"));
    }
    await this.close("unexpected_message");
  }

  async receiveBinary(input: Uint8Array): Promise<void> {
    if (this.state === "closed") return;
    if (this.state !== "ready") {
      await this.close("not_ready");
      return;
    }
    try {
      if (!(input instanceof Uint8Array)) {
        throw new MobileProtocolError({
          code: "protocol_violation",
          messageKey: "mobile.error.protocol_violation",
          safeToRetrySameOperation: false,
        });
      }
      if (
        input.byteLength >
        BINARY_TRANSFER_FRAME_HEADER_BYTES + this.limits.maxBinaryFrameBytes
      ) {
        throw new MobileProtocolError({
          code: "message_too_large",
          messageKey: "mobile.error.message_too_large",
          safeToRetrySameOperation: false,
        });
      }
      const frame = decodeBinaryTransferFrame(input, {
        maxPayloadBytes: this.limits.maxBinaryFrameBytes,
      });
      if (frame.kind !== "upload") {
        throw new MobileProtocolError({
          code: "protocol_violation",
          messageKey: "mobile.error.binary_kind_unsupported",
          safeToRetrySameOperation: false,
        });
      }
      const handler = this.registry.getBinaryTransferHandler();
      if (!handler) {
        throw new MobileProtocolError({
          code: "unsupported_capability",
          messageKey: "mobile.error.unsupported_capability",
          safeToRetrySameOperation: false,
        });
      }
      try {
        await handler({
          frame,
          auth: this.auth,
          connectionId: this.connectionId,
          connectionEpoch: this.connectionEpoch,
        });
      } catch (error) {
        const protocolError = normalizeProtocolError(error);
        if (protocolError.code === "authorization_revoked") throw protocolError;
        // Transfer-specific rejections fail only that upload. The caller polls
        // its ticket state; unrelated operations keep their connection.
        return;
      }
    } catch (error) {
      const protocolError = normalizeProtocolError(error);
      if (protocolError.code === "authorization_revoked") {
        await this.invalidateAuthorization();
      } else {
        await this.close(`binary_${protocolError.code}`);
      }
      throw protocolError;
    }
  }

  async flush(): Promise<void> {
    await this.subscriptions?.flush();
  }

  async drain(reason = "connection_drained"): Promise<void> {
    if (this.state === "closed") return;
    this.state = "draining";
    this.abortRequests("transport_unavailable", false);
    if (this.subscriptions) await this.subscriptions.closeAll(reason);
    this.state = "closed";
  }

  async close(reason = "connection_closed"): Promise<void> {
    if (this.state === "closed") return;
    this.state = "closed";
    this.abortRequests(reason, false);
    if (this.subscriptions) await this.subscriptions.closeAll(reason);
  }

  async invalidateAuthorization(): Promise<void> {
    if (this.state === "closed") return;
    this.state = "closed";
    this.abortRequests("authorization_revoked", true);
    if (this.subscriptions) await this.subscriptions.closeAll("authorization_revoked");
  }

  private async handleHello(hello: Extract<ProtocolMessage, { type: "hello" }>): Promise<void> {
    if (this.state !== "transport_authenticated") {
      await this.sendError(hello.clientRequestId, protocolErrorFor("unexpected_message"));
      await this.close("unexpected_message");
      return;
    }
    const selected = selectProtocolVersion(hello.protocolVersions);
    if (selected !== 1) {
      await this.sendError(
        hello.clientRequestId,
        protocolErrorFor("protocol_unsupported", { safeToRetrySameOperation: false }),
      );
      await this.close("protocol_unsupported");
      return;
    }
    this.resolvedCapabilities = this.registry.resolve(this.auth);
    const welcome: Welcome = {
      v: 1,
      type: "welcome",
      replyTo: hello.clientRequestId,
      protocolVersion: 1,
      connectionId: this.connectionId,
      connectionEpoch: this.connectionEpoch,
      gatewayVersion: this.options.gatewayVersion.trim(),
      protocolFeatures: this.features,
      capabilitySetDigest: this.resolvedCapabilities.digest,
      limits: this.limits,
      extensions: {
        "sovrel.cache": {
          v: 1,
          userScope: opaqueMobileUserScope(
            this.options.gatewayId ?? "gateway",
            this.auth.userId,
          ),
        },
      },
    };
    const validated = validateWelcome(welcome);
    if (!validated.ok) {
      await this.sendError(hello.clientRequestId, protocolErrorFor("internal_error"));
      await this.close("hello_construction_failed");
      return;
    }
    this.state = "hello_sent";
    const sent = await this.emit(validated.value);
    if (!sent) return;
    this.state = "ready";
    this.subscriptions = new ProtocolSubscriptionManager({
      limits: this.limits,
      randomUUID: this.uuid,
      send: async (message) => {
        await this.emit(message, true);
      },
    });
  }

  private async handleRequest(request: Request): Promise<void> {
    if (this.seenRequestIds.has(request.requestId)) {
      await this.sendError(request.requestId, protocolErrorFor("protocol_violation"));
      return;
    }
    if (this.seenRequestIds.size >= MAX_CONNECTION_REQUEST_IDS) {
      await this.sendError(request.requestId, protocolErrorFor("rate_limited"));
      await this.close("request_id_limit");
      return;
    }
    this.seenRequestIds.add(request.requestId);

    if (request.method === "capability.list") {
      await this.handleCapabilityList(request);
      return;
    }
    if (request.method === "protocol.cancel") {
      await this.handleCancel(request);
      return;
    }
    if (this.activeRequests.size >= this.limits.maxInFlightRequests) {
      await this.sendError(
        request.requestId,
        protocolErrorFor("busy", { safeToRetrySameOperation: false, retryAfterMs: 250 }),
      );
      return;
    }
    if (request.method === "operations.status") {
      await this.executeOperationStatus(request);
      return;
    }

    const resolved = this.resolvedCapabilities?.methods.get(request.method);
    if (!resolved || resolved.capability.support !== "supported") {
      await this.sendError(request.requestId, protocolErrorFor("unsupported_capability"));
      return;
    }
    const capabilityValidation = validateRequestForCapability(
      request,
      this.resolvedCapabilities?.capabilities ?? [],
    );
    if (!capabilityValidation.ok) {
      const code = capabilityValidation.issues.some((issue) => issue.code === "unsupported_capability")
        ? "unsupported_capability"
        : "invalid_params";
      await this.sendError(request.requestId, protocolErrorFor(code));
      return;
    }
    if (resolved.registration.validateParams) {
      try {
        resolved.registration.validateParams(request.params);
      } catch (error) {
        await this.sendError(request.requestId, normalizeProtocolError(error));
        return;
      }
    }

    if (resolved.registration.safety === "read") {
      await this.executeRead(request, resolved, resolved.registration);
    } else if (resolved.registration.safety === "stream") {
      await this.executeStream(request, resolved, resolved.registration);
    } else {
      await this.executeOperation(request, resolved);
    }
  }

  private async executeRead(
    request: Request,
    resolved: ResolvedMobileMethod,
    registration: MobileReadMethodRegistration,
  ): Promise<void> {
    const controller = new AbortController();
    this.activeRequests.set(request.requestId, {
      controller,
      safety: "read",
      startedAt: this.now(),
    });
    const timer = registration.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          controller.abort(new MobileProtocolError({
            code: "deadline_exceeded",
            messageKey: "mobile.error.deadline_exceeded",
            safeToRetrySameOperation: true,
          }));
        }, registration.timeoutMs);
    try {
      const result = await registration.handler(
        request.params,
        this.callContext(request, resolved.descriptor.name, controller.signal),
      );
      await this.sendSuccess(request.requestId, result);
    } catch (error) {
      const protocolError = controller.signal.aborted && controller.signal.reason instanceof MobileProtocolError
        ? controller.signal.reason.toProtocolError()
        : normalizeProtocolError(error);
      await this.sendError(request.requestId, protocolError);
    } finally {
      if (timer) clearTimeout(timer);
      this.activeRequests.delete(request.requestId);
    }
  }

  private async executeOperationStatus(request: Request): Promise<void> {
    const controller = new AbortController();
    this.activeRequests.set(request.requestId, {
      controller,
      safety: "read",
      startedAt: this.now(),
    });
    try {
      await this.handleOperationStatus(request, controller.signal);
    } finally {
      this.activeRequests.delete(request.requestId);
    }
  }

  private async executeStream(
    request: Request,
    resolved: ResolvedMobileMethod,
    registration: MobileStreamMethodRegistration,
  ): Promise<void> {
    if (!this.subscriptions) {
      await this.sendError(request.requestId, protocolErrorFor("not_ready"));
      return;
    }
    const controller = new AbortController();
    this.activeRequests.set(request.requestId, {
      controller,
      safety: "stream",
      startedAt: this.now(),
    });
    try {
      const stream = await registration.handler(
        request.params as unknown as SubscribeParams,
        this.callContext(request, resolved.descriptor.name, controller.signal),
      );
      requireReplayStream(stream);
      const prepared = this.subscriptions.open(request.params as unknown as SubscribeParams, stream);
      const sent = await this.sendSuccess(request.requestId, prepared.result as unknown as JsonValue);
      if (sent) prepared.activate();
    } catch (error) {
      await this.sendError(request.requestId, normalizeProtocolError(error));
    } finally {
      this.activeRequests.delete(request.requestId);
    }
  }

  private async executeOperation(request: Request, method: ResolvedMobileMethod): Promise<void> {
    const registration = method.registration;
    if (registration.safety !== "operation") {
      await this.sendError(request.requestId, protocolErrorFor("internal_error"));
      return;
    }
    const operationId = request.operationId;
    if (!operationId) {
      await this.sendError(request.requestId, protocolErrorFor("invalid_params"));
      return;
    }
    const fingerprint = operationFingerprint({
      capabilityId: method.capability.id,
      method: method.descriptor.name,
      methodRevision: method.descriptor.revision,
      params: request.params,
    });
    const controller = new AbortController();
    const activeRecord: MobileProtocolRequestRecord = {
      controller,
      safety: "operation",
      startedAt: this.now(),
    };
    this.activeRequests.set(request.requestId, activeRecord);
    try {
      let begun;
      try {
        begun = await this.options.operationLedger.begin({
          userId: this.auth.userId,
          deviceId: this.auth.deviceId,
          operationId,
          method: method.descriptor.name,
          capabilityId: method.capability.id,
          methodRevision: method.descriptor.revision,
          fingerprint,
          createdAt: this.now(),
        });
      } catch {
        await this.sendError(request.requestId, protocolErrorFor("internal_error"));
        return;
      }
      if (begun.kind === "expired") {
        await this.sendError(request.requestId, protocolErrorFor("operation_history_expired"));
        return;
      }
      if (begun.kind === "existing") {
        if (!begun.receipt.fingerprintMatched) {
          await this.sendError(request.requestId, protocolErrorFor("operation_id_reused"));
          return;
        }
        await this.sendSuccess(request.requestId, begun.receipt as unknown as JsonValue);
        return;
      }

      const context: MobileOperationCallContext = {
        ...this.callContext(request, method.descriptor.name, controller.signal),
        operationId,
        fingerprint,
      };
      let terminal: {
        state: "accepted" | "completed" | "rejected" | "outcome_unknown";
        resultRef?: { kind: string; id: string };
        error?: ProtocolError;
      };
      try {
        const result = await registration.handler(request.params, context);
        validateOperationResult(result);
        terminal = {
          state: result.state,
          ...(result.resultRef ? { resultRef: result.resultRef } : {}),
          ...(result.state === "rejected" || result.state === "outcome_unknown"
            ? { error: cloneSanitizedError(result.error) }
            : {}),
        };
      } catch (error) {
        if (error instanceof MobileProtocolError && error.safeToRetrySameOperation) {
          terminal = { state: "rejected", error: normalizeProtocolError(error) };
        } else {
          terminal = {
            state: "outcome_unknown",
            error: error instanceof MobileProtocolError
              ? normalizeProtocolError(error)
              : protocolErrorFor("operation_outcome_unknown", {
                  safeToRetrySameOperation: false,
                }),
          };
        }
      }
      let receipt: OperationReceipt;
      try {
        receipt = await this.options.operationLedger.finish({
          userId: this.auth.userId,
          deviceId: this.auth.deviceId,
          operationId,
          ...terminal,
          settledAt: this.now(),
        });
      } catch {
        await this.sendError(request.requestId, protocolErrorFor("internal_error"));
        return;
      }
      await this.sendSuccess(request.requestId, receipt as unknown as JsonValue);
    } finally {
      this.activeRequests.delete(request.requestId);
    }
  }

  private async handleCapabilityList(request: Request): Promise<void> {
    try {
      const params = request.params;
      rejectUnknownKeys(params, ["pageSize", "pageToken"]);
      const pageSize = params.pageSize === undefined ? 8 : params.pageSize;
      if (!Number.isSafeInteger(pageSize) || Number(pageSize) < 1 || Number(pageSize) > 32) {
        throw new MobileProtocolError({ code: "invalid_params", safeToRetrySameOperation: true });
      }
      if (params.pageToken !== undefined && typeof params.pageToken !== "string") {
        throw new MobileProtocolError({ code: "invalid_params", safeToRetrySameOperation: true });
      }
      const resolved = this.resolvedCapabilities!;
      const offset = decodePageToken(params.pageToken as string | undefined, resolved.digest);
      const capabilities = resolved.capabilities.slice(offset, offset + Number(pageSize));
      const next = offset + capabilities.length;
      const page: CapabilityListPage = {
        capabilities,
        capabilitySetDigest: resolved.digest,
        ...(next < resolved.capabilities.length
          ? { nextPageToken: encodePageToken(next, resolved.digest) }
          : {}),
      };
      await this.sendSuccess(request.requestId, page as unknown as JsonValue);
    } catch (error) {
      await this.sendError(request.requestId, normalizeProtocolError(error));
    }
  }

  private async handleOperationStatus(
    request: Request,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      rejectUnknownKeys(request.params, ["operationId"]);
      if (!isUuid(request.params.operationId)) {
        throw new MobileProtocolError({ code: "invalid_params", safeToRetrySameOperation: true });
      }
      const lookup = await this.options.operationLedger.get({
        userId: this.auth.userId,
        deviceId: this.auth.deviceId,
        operationId: request.params.operationId,
      }, this.now());
      if (signal.aborted) {
        throw signal.reason instanceof MobileProtocolError
          ? signal.reason
          : new MobileProtocolError({ code: "conflict", safeToRetrySameOperation: true });
      }
      if (lookup.state === "expired") {
        throw new MobileProtocolError({
          code: "operation_history_expired",
          operationId: request.params.operationId,
          safeToRetrySameOperation: false,
        });
      }
      await this.sendSuccess(request.requestId, lookup as unknown as JsonValue);
    } catch (error) {
      await this.sendError(request.requestId, normalizeProtocolError(error));
    }
  }

  private async handleCancel(request: Request): Promise<void> {
    try {
      rejectUnknownKeys(request.params, ["targetRequestId", "subscriptionId"]);
      const targetRequestId = request.params.targetRequestId;
      const subscriptionId = request.params.subscriptionId;
      if ((targetRequestId === undefined) === (subscriptionId === undefined)) {
        throw new MobileProtocolError({ code: "invalid_params", safeToRetrySameOperation: true });
      }
      if (targetRequestId !== undefined) {
        if (!isUuid(targetRequestId)) throw new MobileProtocolError({ code: "invalid_params", safeToRetrySameOperation: true });
        const target = this.activeRequests.get(targetRequestId);
        if (!target) throw new MobileProtocolError({ code: "not_found", safeToRetrySameOperation: true });
        if (target.safety === "operation") {
          throw new MobileProtocolError({
            code: "conflict",
            messageKey: "mobile.error.operation_not_cancellable",
            safeToRetrySameOperation: false,
          });
        }
        target.controller.abort(new MobileProtocolError({
          code: "conflict",
          messageKey: "mobile.error.read_cancelled",
          safeToRetrySameOperation: true,
        }));
      } else {
        if (!isUuid(subscriptionId)) throw new MobileProtocolError({ code: "invalid_params", safeToRetrySameOperation: true });
        const cancelled = await this.subscriptions?.cancel(subscriptionId);
        if (!cancelled) throw new MobileProtocolError({ code: "not_found", safeToRetrySameOperation: true });
      }
      await this.sendSuccess(request.requestId, { cancelled: true });
    } catch (error) {
      await this.sendError(request.requestId, normalizeProtocolError(error));
    }
  }

  private callContext(
    request: Request,
    method: string,
    signal: AbortSignal,
  ): MobileMethodCallContext {
    return {
      auth: this.auth,
      requestId: request.requestId,
      method,
      signal,
      now: this.now(),
      connectionId: this.connectionId,
      connectionEpoch: this.connectionEpoch,
    };
  }

  private parseInbound(input: unknown): ProtocolMessage {
    let value: unknown = input;
    if (typeof input === "string" || input instanceof Uint8Array) {
      const bytes = typeof input === "string"
        ? Buffer.byteLength(input, "utf8")
        : input.byteLength;
      if (bytes > this.limits.maxControlBytes) {
        throw new MobileProtocolError({ code: "message_too_large", safeToRetrySameOperation: false });
      }
      try {
        const text = typeof input === "string"
          ? input
          : new TextDecoder("utf-8", { fatal: true }).decode(input);
        value = parseStrictJson(text, { maxChars: this.limits.maxControlBytes });
      } catch {
        throw new MobileProtocolError({ code: "protocol_violation", safeToRetrySameOperation: false });
      }
    }
    try {
      return parseProtocolMessage(value);
    } catch {
      throw new MobileProtocolError({ code: "protocol_violation", safeToRetrySameOperation: false });
    }
  }

  private async handleInboundFailure(input: unknown, error: unknown): Promise<void> {
    const protocolError = normalizeProtocolError(error);
    const replyTo = protocolError.code === "message_too_large" ? undefined : extractReplyTo(input);
    if (replyTo) await this.sendError(replyTo, protocolError);
    await this.close(protocolError.code);
  }

  private async sendSuccess(replyTo: string, result: JsonValue): Promise<boolean> {
    const response: Response = { v: 1, type: "response", replyTo, ok: true, result };
    if (!validateResponse(response).ok) {
      return this.emit({
        v: 1,
        type: "response",
        replyTo,
        ok: false,
        error: protocolErrorFor("internal_error"),
      });
    }
    return this.emit(response);
  }

  private async sendError(replyTo: string, error: ProtocolError): Promise<boolean> {
    return this.emit({ v: 1, type: "response", replyTo, ok: false, error });
  }

  private async emit(message: ProtocolMessage, allowClosed = false): Promise<boolean> {
    if (this.transportBroken || (this.state === "closed" && !allowClosed)) return false;
    try {
      await this.options.send(message);
      return true;
    } catch {
      this.transportBroken = true;
      this.state = "closed";
      this.abortRequests("transport_unavailable", false);
      void this.subscriptions?.closeAll("transport_unavailable");
      return false;
    }
  }

  private abortRequests(reason: string, authorizationRevoked: boolean): void {
    for (const record of this.activeRequests.values()) {
      if (record.safety === "operation") continue;
      record.controller.abort(new MobileProtocolError({
        code: authorizationRevoked ? "authorization_revoked" : "transport_unavailable",
        messageKey: authorizationRevoked ? "mobile.error.authorization_revoked" : `mobile.error.${reason}`,
        safeToRetrySameOperation: record.safety === "read",
      }));
    }
  }
}

export function createMobileProtocolConnection(
  options: MobileProtocolRuntimeOptions,
): MobileProtocolConnection {
  return MobileProtocolConnection.create(options);
}

export function opaqueMobileUserScope(gatewayId: string, userId: string): string {
  const digest = createHash("sha256")
    .update("sovrel-mobile-user-scope-v1\\u0000")
    .update(gatewayId, "utf8")
    .update("\\u0000")
    .update(userId, "utf8")
    .digest("hex");
  return `usr:v1:${digest}`;
}
