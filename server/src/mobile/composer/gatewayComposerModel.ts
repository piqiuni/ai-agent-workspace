import crypto from "node:crypto";
import type {
  JsonObject,
  JsonValue,
  ProtocolError,
} from "@sovrel/mobile-contracts";

import type { ProviderId } from "../../contracts.js";
import { getMediaRef } from "../../db.js";
import { providerCapabilityDescriptor } from "../../providers.js";
import { sessionRuntimeDefaults } from "../../sessionRuntimeDefaults.js";
import { MobileProtocolError } from "../protocol/errors.js";
import { sanitizeProjectionText } from "../protocol/projectionSanitizer.js";
import type {
  MobileAuthContext,
  MobileBinaryTransferContext,
  MobileMethodCallContext,
  MobileOperationCallContext,
  MobileOperationHandlerResult,
} from "../protocol/types.js";
import {
  AttachmentUploadError,
  MOBILE_UPLOAD_DEFAULT_MAX_BYTES,
  MOBILE_UPLOAD_HARD_MAX_BYTES,
  MOBILE_UPLOAD_MAX_FILES,
  MobileAttachmentUploadStore,
  type AttachmentUploadBinding,
  type AttachmentUploadCompleteResult,
  type AttachmentUploadStatus,
} from "./attachmentUploads.js";
import {
  createGatewayMobileComposerSessionResolver,
  ComposerSessionResolutionError,
  type GatewayMobileComposerSessionResolver,
  type ResolvedComposerSession,
} from "./gatewayComposerSource.js";
import type {
  GatewayMobileComposerModelOptions,
  MobileComposerBeginUploadInput,
  MobileComposerCancelUploadInput,
  MobileComposerCompleteUploadInput,
  MobileComposerInterruptInput,
  MobileComposerSendInput,
  MobileComposerSnapshot,
  MobileComposerUploadStatusInput,
} from "./composerModelTypes.js";
import {
  executeSessionInterruptInput,
  executeSessionMessageInput,
  type SessionInputExecutionResult,
  type SessionMessageInput,
  type SessionInterruptInput,
} from "./sessionInputApplication.js";

export type {
  GatewayMobileComposerModelOptions,
  MobileComposerBeginUploadInput,
  MobileComposerCancelUploadInput,
  MobileComposerCompleteUploadInput,
  MobileComposerInterruptInput,
  MobileComposerSendInput,
  MobileComposerSnapshot,
  MobileComposerUploadStatusInput,
} from "./composerModelTypes.js";

const MAX_TEXT_LENGTH = 12_000;
const MAX_ATTACHMENT_NAME_LENGTH = 80;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/;
const SESSION_STATES = new Set([
  "running",
  "waiting",
  "completed",
  "failed",
  "idle",
  "outcome-unknown",
]);
const PROVIDER_LABELS: Readonly<Record<ProviderId, string>> = {
  codex: "Codex",
  "claude-code": "Claude Code",
  agy: "AGY",
};

export class GatewayMobileComposerModel {
  private readonly resolver: GatewayMobileComposerSessionResolver;
  private readonly executeMessage: (
    input: SessionMessageInput,
  ) => Promise<SessionInputExecutionResult>;
  private readonly executeInterrupt: (
    input: SessionInterruptInput,
  ) => Promise<SessionInputExecutionResult>;
  private readonly identityRepository?: GatewayMobileComposerModelOptions["identityRepository"];
  private readonly getMediaRef: typeof getMediaRef;
  private readonly now: () => number;
  private readonly uploads: MobileAttachmentUploadStore;

  constructor(options: GatewayMobileComposerModelOptions = {}) {
    this.resolver =
      options.resolver ?? createGatewayMobileComposerSessionResolver();
    this.executeMessage = options.executeMessage ?? executeSessionMessageInput;
    this.executeInterrupt = options.executeInterrupt ?? executeSessionInterruptInput;
    this.identityRepository = options.identityRepository;
    this.getMediaRef = options.getMediaRef ?? getMediaRef;
    this.now = options.now ?? Date.now;
    this.uploads =
      options.uploads ??
      new MobileAttachmentUploadStore({
        authorize: (auth) => this.hasActiveGrant(auth, "files.upload"),
      });
  }

  dispose(): void {
    this.uploads.dispose();
  }

  async describe(
    input: { readonly sessionId: string },
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileComposerSnapshot> {
    const resolved = await this.resolve(input.sessionId, auth.userId, signal);
    return this.snapshotFor(resolved, input.sessionId, auth);
  }

  async send(
    input: MobileComposerSendInput,
    context: MobileOperationCallContext,
  ): Promise<MobileOperationHandlerResult> {
    try {
      const resolved = await this.resolve(
        input.sessionId,
        context.auth.userId,
        context.signal,
      );
      if (!this.hasActiveGrant(context.auth, "sessions.send")) {
        return rejected("forbidden", "mobile.error.forbidden");
      }
      const descriptor = providerDescriptor(resolved);
      if (descriptor.capabilities.send !== "supported") {
        return rejected(
          descriptor.capabilities.send === "unknown"
            ? "unsupported_capability"
            : "provider_unsupported",
          "mobile.error.provider_unsupported",
        );
      }
      const sessionState = normalizeSessionState(resolved.session.status);
      if (
        sessionState === "running" ||
        sessionState === "waiting" ||
        sessionState === "outcome-unknown"
      ) {
        return rejected("conflict", "mobile.error.session_busy");
      }
      if (input.modelId !== null || input.permissionId !== null) {
        return rejected("forbidden", "mobile.error.forbidden");
      }
      const attachmentFailure = this.validateAttachments(
        input.attachmentIds,
        context.auth,
        resolved,
      );
      if (attachmentFailure) return attachmentFailure;
      const body: Record<string, unknown> = {
        text: input.text,
        ...(input.attachmentIds.length > 0
          ? {
              attachments: input.attachmentIds.map((attachmentId) => ({
                type: "localImage",
                media: attachmentId,
              })),
            }
          : {}),
      };
      const result = await this.executeMessage({
        userId: context.auth.userId,
        host: resolved.host,
        threadId: resolved.session.nativeId,
        body,
        signal: context.signal,
      });
      if (!result.ok) return operationResultFromFailure(result);
      return {
        state: "accepted",
        resultRef: { kind: "session", id: input.sessionId },
      };
    } catch (error) {
      return operationResultFromError(error);
    }
  }

  async interrupt(
    input: MobileComposerInterruptInput,
    context: MobileOperationCallContext,
  ): Promise<MobileOperationHandlerResult> {
    try {
      const resolved = await this.resolve(
        input.sessionId,
        context.auth.userId,
        context.signal,
      );
      if (!this.hasActiveGrant(context.auth, "sessions.interrupt")) {
        return rejected("forbidden", "mobile.error.forbidden");
      }
      const descriptor = providerDescriptor(resolved);
      if (descriptor.capabilities.interrupt !== "supported") {
        return rejected(
          descriptor.capabilities.interrupt === "unknown"
            ? "unsupported_capability"
            : "provider_unsupported",
          "mobile.error.provider_unsupported",
        );
      }
      if (normalizeSessionState(resolved.session.status) !== "running") {
        return rejected("conflict", "mobile.error.session_not_running");
      }
      const result = await this.executeInterrupt({
        userId: context.auth.userId,
        host: resolved.host,
        threadId: resolved.session.nativeId,
        body: {},
      });
      if (!result.ok) return operationResultFromFailure(result);
      return {
        state: "accepted",
        resultRef: { kind: "session", id: input.sessionId },
      };
    } catch (error) {
      return operationResultFromError(error);
    }
  }

  async beginUpload(
    input: MobileComposerBeginUploadInput,
    context: MobileOperationCallContext,
  ): Promise<MobileOperationHandlerResult> {
    try {
      const binding = bindingFromContext(context);
      const resolved = await this.resolve(
        input.sessionId,
        context.auth.userId,
        context.signal,
      );
      const attachmentCapability = this.attachmentCapability(
        resolved,
        context.auth,
      );
      if (attachmentCapability !== "supported") {
        return rejected(
          attachmentCapability === "unknown"
            ? "unsupported_capability"
            : "provider_unsupported",
          "mobile.error.attachments_unsupported",
        );
      }
      if (!this.hasActiveGrant(context.auth, "files.upload")) {
        return rejected("forbidden", "mobile.error.forbidden");
      }
      const ticket = this.uploads.begin({
        binding,
        operationId: context.operationId,
        sessionId: input.sessionId,
        host: resolved.host,
        workspaceId: resolved.workspaceId,
        kind: input.kind,
        name: input.name,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        maxBytes: this.uploadMaxBytes(context.auth),
      });
      return {
        state: "completed",
        resultRef: { kind: "upload", id: ticket.uploadId },
      };
    } catch (error) {
      return operationResultFromError(error);
    }
  }

  async uploadStatus(
    input: MobileComposerUploadStatusInput,
    context: MobileMethodCallContext,
  ): Promise<JsonValue> {
    try {
      const binding = bindingFromContext(context);
      const ticket = this.uploads.peekBinding(input.uploadId, binding);
      if (!this.hasActiveGrant(context.auth, "files.upload")) {
        throw new AttachmentUploadError("authorization_revoked");
      }
      await this.ensureResolvedAuthorization(
        context.auth,
        ticket.sessionId,
        ticket.hostId,
        ticket.workspaceId,
        context.signal,
      );
      return toJsonValue(await this.uploads.status(input.uploadId, binding));
    } catch (error) {
      throw protocolErrorFromUploadError(error);
    }
  }

  async completeUpload(
    input: MobileComposerCompleteUploadInput,
    context: MobileOperationCallContext,
  ): Promise<MobileOperationHandlerResult> {
    try {
      const binding = bindingFromContext(context);
      const ticket = this.uploads.peekBinding(input.uploadId, binding);
      if (!this.hasActiveGrant(context.auth, "files.upload")) {
        return rejected("authorization_revoked", "mobile.error.authorization_revoked");
      }
      await this.ensureResolvedAuthorization(
        context.auth,
        ticket.sessionId,
        ticket.hostId,
        ticket.workspaceId,
        context.signal,
      );
      const result = await this.uploads.complete({
        uploadId: input.uploadId,
        binding,
        operationId: context.operationId,
        totalBytes: input.totalBytes,
        sha256: input.sha256,
      });
      return handlerResultFromComplete(result);
    } catch (error) {
      return operationResultFromError(error);
    }
  }

  async cancelUpload(
    input: MobileComposerCancelUploadInput,
    context: MobileOperationCallContext,
  ): Promise<MobileOperationHandlerResult> {
    try {
      const binding = bindingFromContext(context);
      const ticket = this.uploads.peekBinding(input.uploadId, binding);
      if (!this.hasActiveGrant(context.auth, "files.upload")) {
        return rejected("authorization_revoked", "mobile.error.authorization_revoked");
      }
      await this.ensureResolvedAuthorization(
        context.auth,
        ticket.sessionId,
        ticket.hostId,
        ticket.workspaceId,
        context.signal,
      );
      await this.uploads.cancel(input.uploadId, binding);
      return {
        state: "completed",
        resultRef: { kind: "upload", id: input.uploadId },
      };
    } catch (error) {
      return operationResultFromError(error);
    }
  }

  async receiveBinaryChunk(input: MobileBinaryTransferContext): Promise<void> {
    try {
      const binding: AttachmentUploadBinding = {
        auth: input.auth,
        connectionId: input.connectionId,
        connectionEpoch: input.connectionEpoch,
      };
      const ticket = this.uploads.peekBinding(input.frame.transferId, binding);
      if (!this.hasActiveGrant(input.auth, "files.upload")) {
        throw new AttachmentUploadError("authorization_revoked");
      }
      await this.ensureResolvedAuthorization(
        input.auth,
        ticket.sessionId,
        ticket.hostId,
        ticket.workspaceId,
        new AbortController().signal,
      );
      await this.uploads.receiveChunk(input.frame, binding);
    } catch (error) {
      throw protocolErrorFromUploadError(error);
    }
  }

  private async resolve(
    sessionId: string,
    userId: string,
    signal: AbortSignal,
  ): Promise<ResolvedComposerSession> {
    return this.resolver.resolve(userId, sessionId, signal);
  }

  private async ensureResolvedAuthorization(
    auth: MobileAuthContext,
    sessionId: string,
    hostId: string,
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const resolved = await this.resolve(sessionId, auth.userId, signal);
    if (resolved.host.id !== hostId || resolved.workspaceId !== workspaceId) {
      throw new AttachmentUploadError("not_found", "upload_session_changed");
    }
    if (!this.hasActiveGrant(auth, "files.upload")) {
      throw new AttachmentUploadError("authorization_revoked");
    }
    if (this.attachmentCapability(resolved, auth) !== "supported") {
      throw new AttachmentUploadError("authorization_revoked");
    }
  }

  private snapshotFor(
    resolved: ResolvedComposerSession,
    sessionId: string,
    auth: MobileAuthContext,
  ): MobileComposerSnapshot {
    const descriptor = providerDescriptor(resolved);
    const runtime = sessionRuntimeDefaults(
      auth.userId,
      resolved.host.id,
      resolved.session.nativeId,
    );
    const provider = wireProvider(resolved.session.provider);
    const providerLabel = PROVIDER_LABELS[resolved.session.provider] ?? "Provider";
    const modelLabel = safeLabel(
      runtime?.model ?? resolved.session.model ?? "Provider default",
      "Provider default",
    );
    const modelId =
      typeof (runtime?.model ?? resolved.session.model) === "string" &&
      SAFE_ID_PATTERN.test((runtime?.model ?? resolved.session.model) as string)
        ? String(runtime?.model ?? resolved.session.model)
        : `model:v1:${digest(modelLabel).slice(0, 42)}`;
    const attachmentCapability = this.attachmentCapability(resolved, auth);
    const maxAttachmentBytes = this.uploadMaxBytes(auth);
    return Object.freeze({
      sessionId,
      sessionState: normalizeSessionState(resolved.session.status),
      provider,
      providerLabel,
      modelId,
      modelLabel,
      permissionId: "default",
      permissionLabel: "Default",
      models: Object.freeze([
        Object.freeze({ id: modelId, label: modelLabel, available: true }),
      ]),
      permissions: Object.freeze([
        Object.freeze({ id: "default", label: "Default", detail: null }),
      ]),
      capabilities: Object.freeze({
        send: this.hasActiveGrant(auth, "sessions.send")
          ? descriptor.capabilities.send
          : "unsupported",
        interrupt: this.hasActiveGrant(auth, "sessions.interrupt")
          ? descriptor.capabilities.interrupt
          : "unsupported",
        cancelPending: "unsupported",
        attachments: attachmentCapability,
        voice: "unsupported",
        modelSelection: "unsupported",
        permissionSelection: "unsupported",
      }),
      limits: Object.freeze({
        maxTextLength: MAX_TEXT_LENGTH,
        maxAttachments:
          attachmentCapability === "supported" ? MOBILE_UPLOAD_MAX_FILES : 0,
        maxAttachmentBytes: Math.max(1, maxAttachmentBytes),
        maxRecordingMs: 120_000,
        allowedAttachmentKinds: Object.freeze(
          attachmentCapability === "supported"
            ? (["image"] as const)
            : [],
        ),
      }),
    });
  }

  private attachmentCapability(
    resolved: ResolvedComposerSession,
    auth: MobileAuthContext,
  ): "supported" | "unsupported" | "unknown" {
    if (
      resolved.host.config.kind !== "local" &&
      resolved.host.config.kind !== "ssh"
    ) {
      return "unsupported";
    }
    if (!this.hasActiveGrant(auth, "files.upload")) return "unsupported";
    return providerDescriptor(resolved).capabilities.imageInput;
  }

  private uploadMaxBytes(auth: MobileAuthContext): number {
    if (!this.identityRepository) {
      return MOBILE_UPLOAD_DEFAULT_MAX_BYTES;
    }
    const grants = this.identityRepository.listActiveGrants(
      auth.deviceId,
      auth.userId,
    );
    const limits = grants
      .filter((grant) => grant.capability === "files.upload")
      .map(
        (grant) =>
          grant.constraints.maxAttachmentBytes ??
          MOBILE_UPLOAD_DEFAULT_MAX_BYTES,
      );
    return Math.min(
      MOBILE_UPLOAD_HARD_MAX_BYTES,
      limits.length > 0 ? Math.min(...limits) : MOBILE_UPLOAD_DEFAULT_MAX_BYTES,
    );
  }

  private hasActiveGrant(auth: MobileAuthContext, capability: string): boolean {
    if (!auth.grants.includes(capability)) return false;
    if (!this.identityRepository) return true;
    const device = this.identityRepository.findDeviceById(auth.deviceId);
    if (
      !device ||
      device.userId !== auth.userId ||
      device.status !== "active"
    ) {
      return false;
    }
    const now = this.now();
    return this.identityRepository
      .listActiveGrants(auth.deviceId, auth.userId)
      .some(
        (grant) =>
          grant.capability === capability &&
          grant.revokedAt === null &&
          (grant.constraints.expiresAt === undefined ||
            grant.constraints.expiresAt > now),
      );
  }

  private validateAttachments(
    attachmentIds: readonly string[],
    auth: MobileAuthContext,
    resolved: ResolvedComposerSession,
  ): MobileOperationHandlerResult | null {
    if (!Array.isArray(attachmentIds) || attachmentIds.length > MOBILE_UPLOAD_MAX_FILES) {
      return rejected("invalid_params", "mobile.error.invalid_params");
    }
    if (attachmentIds.length === 0) return null;
    if (this.attachmentCapability(resolved, auth) !== "supported") {
      return rejected(
        "provider_unsupported",
        "mobile.error.attachments_unsupported",
      );
    }
    const unique = new Set<string>();
    let totalBytes = 0;
    const limit = this.uploadMaxBytes(auth);
    for (const attachmentId of attachmentIds) {
      if (
        typeof attachmentId !== "string" ||
        unique.has(attachmentId) ||
        !SAFE_ID_PATTERN.test(attachmentId)
      ) {
        return rejected("invalid_params", "mobile.error.invalid_attachment");
      }
      unique.add(attachmentId);
      const ref = this.getMediaRef(attachmentId);
      if (
        !ref ||
        ref.userId !== auth.userId ||
        ref.hostId !== resolved.host.id ||
        ref.scope !== "upload" ||
        ref.kind !== "image" ||
        !ref.mime?.toLowerCase().startsWith("image/") ||
        ref.expiresAt <= this.now()
      ) {
        return rejected("not_found", "mobile.error.attachment_not_found");
      }
      if ((ref.size ?? 0) > limit) {
        return rejected("message_too_large", "mobile.error.attachment_too_large");
      }
      totalBytes += ref.size ?? 0;
      if (totalBytes > limit * MOBILE_UPLOAD_MAX_FILES) {
        return rejected("message_too_large", "mobile.error.attachment_too_large");
      }
    }
    return null;
  }
}

function bindingFromContext(context: {
  readonly auth: MobileAuthContext;
  readonly connectionId?: string;
  readonly connectionEpoch?: string;
}): AttachmentUploadBinding {
  if (!context.connectionId || !context.connectionEpoch) {
    throw new AttachmentUploadError("invalid_params", "connection_binding_missing");
  }
  return {
    auth: context.auth,
    connectionId: context.connectionId,
    connectionEpoch: context.connectionEpoch,
  };
}

function providerDescriptor(resolved: ResolvedComposerSession) {
  const nativeId =
    resolved.session.provider === "agy" &&
    resolved.session.nativeId.startsWith("agy:")
      ? resolved.session.nativeId.slice(4)
      : resolved.session.nativeId;
  return providerCapabilityDescriptor(resolved.host, resolved.session.provider, {
    sessionId: nativeId,
  });
}

function wireProvider(provider: ProviderId): "codex" | "claude" | "agy" {
  return provider === "claude-code" ? "claude" : provider === "agy" ? "agy" : "codex";
}

function normalizeSessionState(
  value: string | null | undefined,
): MobileComposerSnapshot["sessionState"] {
  const normalized = String(value ?? "idle").trim().replaceAll("_", "-");
  return SESSION_STATES.has(normalized)
    ? (normalized as MobileComposerSnapshot["sessionState"])
    : "idle";
}

function safeLabel(value: unknown, fallback: string): string {
  const raw = typeof value === "string" ? value : "";
  const cleaned = sanitizeProjectionText(raw)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ATTACHMENT_NAME_LENGTH);
  if (
    !cleaned ||
    /(?:^|[\s(:'"`=,;{}\[\]])(?:[a-z][a-z0-9+.-]*:\/\/|data:|mailto:|file:)/i.test(
      cleaned,
    ) ||
    /(?:[A-Za-z]:[\\/]|(?:^|[\s(:'"`=,;{}\[\]])\/(?:Users|home|root|var|tmp|etc|opt|private|mnt|Volumes|srv|run|proc|sys)(?:[\\/]|$))/i.test(
      cleaned,
    )
  ) {
    return fallback;
  }
  return cleaned;
}

function digest(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function rejected(
  code: ProtocolError["code"],
  messageKey: string,
): MobileOperationHandlerResult {
  return {
    state: "rejected",
    error: { code, messageKey, safeToRetrySameOperation: false },
  };
}

function unknown(
  code: ProtocolError["code"],
  messageKey: string,
): MobileOperationHandlerResult {
  return {
    state: "outcome_unknown",
    error: { code, messageKey, safeToRetrySameOperation: false },
  };
}

function operationResultFromFailure(
  failure: Extract<SessionInputExecutionResult, { readonly ok: false }>,
): MobileOperationHandlerResult {
  const code = failure.protocolCode ?? protocolCodeForStatus(failure.status);
  const messageKey =
    failure.protocolMessageKey ??
    (code === "conflict" && failure.code === "session_busy_external"
      ? "mobile.error.session_busy"
      : `mobile.error.${code}`);
  return failure.status >= 500 || code === "operation_outcome_unknown"
    ? unknown(code, messageKey)
    : rejected(code, messageKey);
}

function protocolCodeForStatus(status: number): ProtocolError["code"] {
  if (status === 400) return "invalid_params";
  if (status === 401) return "unauthenticated";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 413) return "message_too_large";
  if (status === 429) return "rate_limited";
  return status >= 500 ? "upstream_failed" : "internal_error";
}

function operationResultFromError(error: unknown): MobileOperationHandlerResult {
  if (error instanceof ComposerSessionResolutionError) {
    return rejected(
      error.code === "not_found" ? "not_found" : "upstream_failed",
      `mobile.error.${error.code}`,
    );
  }
  if (error instanceof AttachmentUploadError) {
    return rejected(error.code, `mobile.error.${error.code}`);
  }
  if (error instanceof MobileProtocolError) {
    const serialized = error.toProtocolError();
    return serialized.safeToRetrySameOperation
      ? { state: "rejected", error: serialized }
      : { state: "outcome_unknown", error: serialized };
  }
  return unknown("internal_error", "mobile.error.internal_error");
}

function handlerResultFromComplete(
  result: AttachmentUploadCompleteResult,
): MobileOperationHandlerResult {
  if (result.state === "completed" && result.attachmentId) {
    return {
      state: "completed",
      resultRef: { kind: "attachment", id: result.attachmentId },
    };
  }
  if (result.state === "rejected" && result.error) {
    return { state: "rejected", error: result.error };
  }
  return {
    state: "outcome_unknown",
    error: result.error ?? {
      code: "operation_outcome_unknown",
      messageKey: "mobile.error.operation_outcome_unknown",
      safeToRetrySameOperation: false,
    },
  };
}

function protocolErrorFromUploadError(error: unknown): MobileProtocolError {
  if (error instanceof MobileProtocolError) return error;
  if (error instanceof AttachmentUploadError) {
    const safeToRetry =
      error.code === "invalid_params" ||
      error.code === "message_too_large" ||
      error.code === "not_found";
    return new MobileProtocolError({
      code: error.code,
      messageKey: `mobile.error.${error.code}`,
      safeToRetrySameOperation: safeToRetry,
    });
  }
  return new MobileProtocolError({
    code: "internal_error",
    messageKey: "mobile.error.internal_error",
    safeToRetrySameOperation: false,
  });
}

function toJsonValue(value: AttachmentUploadStatus): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
