import type { JsonObject } from "@sovrel/mobile-contracts";

import {
  GatewayMobileComposerModel,
  type MobileComposerBeginUploadInput,
  type MobileComposerCancelUploadInput,
  type MobileComposerCompleteUploadInput,
  type MobileComposerInterruptInput,
  type MobileComposerSendInput,
  type MobileComposerUploadStatusInput,
} from "../composer/gatewayComposerModel.js";
import { isMediaRefToken } from "../composer/mediaToken.js";
import { invalidParams } from "./sessionAdapter.js";
import type { MobileProtocolRegistry } from "./capabilities.js";

const MAX_TEXT_LENGTH = 12_000;
const MAX_ID_LENGTH = 160;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const MIME = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,63}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,63}$/;

export function registerMobileComposerProtocol(
  registry: MobileProtocolRegistry,
  model: GatewayMobileComposerModel,
): void {
  registry
    .declareCapability({ id: "core.sessions", revision: 1, support: "supported" })
    .registerMethod({
      capabilityId: "core.sessions",
      name: "sessions.input.snapshot",
      revision: 1,
      safety: "read",
      requiredGrant: "sessions.read",
      timeoutMs: 15_000,
      validateParams: validateSessionSnapshot,
      handler: async (params, context) => {
        const input = { sessionId: String(params.sessionId) };
        return (await model.describe(input, context.auth, context.signal)) as unknown as JsonObject;
      },
    })
    .registerMethod({
      capabilityId: "core.sessions",
      name: "sessions.send",
      revision: 1,
      safety: "operation",
      requiredGrant: "sessions.send",
      validateParams: validateSend,
      handler: (params, context) =>
        model.send(sendInput(params), context),
    })
    .registerMethod({
      capabilityId: "core.sessions",
      name: "sessions.interrupt",
      revision: 1,
      safety: "operation",
      requiredGrant: "sessions.interrupt",
      validateParams: validateInterrupt,
      handler: (params, context) =>
        model.interrupt(interruptInput(params), context),
    });

  registry
    .declareCapability({ id: "core.attachments", revision: 1, support: "supported" })
    .registerMethod({
      capabilityId: "core.attachments",
      name: "attachments.upload.begin",
      revision: 1,
      safety: "operation",
      requiredGrant: "files.upload",
      validateParams: validateBeginUpload,
      handler: (params, context) =>
        model.beginUpload(beginUploadInput(params), context),
    })
    .registerMethod({
      capabilityId: "core.attachments",
      name: "attachments.upload.status",
      revision: 1,
      safety: "read",
      requiredGrant: "files.upload",
      timeoutMs: 10_000,
      validateParams: validateUploadId,
      handler: (params, context) =>
        model.uploadStatus(uploadStatusInput(params), context),
    })
    .registerMethod({
      capabilityId: "core.attachments",
      name: "attachments.upload.complete",
      revision: 1,
      safety: "operation",
      requiredGrant: "files.upload",
      validateParams: validateCompleteUpload,
      handler: (params, context) =>
        model.completeUpload(completeUploadInput(params), context),
    })
    .registerMethod({
      capabilityId: "core.attachments",
      name: "attachments.upload.cancel",
      revision: 1,
      safety: "operation",
      requiredGrant: "files.upload",
      validateParams: validateUploadId,
      handler: (params, context) =>
        model.cancelUpload(cancelUploadInput(params), context),
    })
    .registerBinaryTransferHandler((input) => model.receiveBinaryChunk(input));
}

function validateSessionSnapshot(params: JsonObject): void {
  rejectUnknownKeys(params, ["sessionId"]);
  assertSessionId(params.sessionId);
}

function validateSend(params: JsonObject): void {
  rejectUnknownKeys(params, [
    "sessionId",
    "text",
    "attachmentIds",
    "modelId",
    "permissionId",
  ]);
  assertSessionId(params.sessionId);
  if (!isText(params.text)) throw invalidParams("mobile.error.invalid_text");
  if (!Array.isArray(params.attachmentIds) || params.attachmentIds.length > 6) {
    throw invalidParams("mobile.error.invalid_attachments");
  }
  if (params.attachmentIds.some((id) => !isMediaRefToken(id))) {
    throw invalidParams("mobile.error.invalid_attachments");
  }
  if (
    params.modelId !== undefined &&
    params.modelId !== null &&
    !isSafeId(params.modelId, 200)
  ) {
    throw invalidParams("mobile.error.invalid_model");
  }
  if (
    params.permissionId !== undefined &&
    params.permissionId !== null &&
    params.permissionId !== "readonly" &&
    params.permissionId !== "workspace" &&
    params.permissionId !== "full"
  ) {
    throw invalidParams("mobile.error.invalid_permission");
  }
}

function validateInterrupt(params: JsonObject): void {
  rejectUnknownKeys(params, ["sessionId"]);
  assertSessionId(params.sessionId);
}

function validateBeginUpload(params: JsonObject): void {
  rejectUnknownKeys(params, [
    "sessionId",
    "kind",
    "name",
    "mimeType",
    "sizeBytes",
  ]);
  assertSessionId(params.sessionId);
  if (params.kind !== "image") {
    throw invalidParams("mobile.error.unsupported_attachment_kind");
  }
  if (
    typeof params.name !== "string" ||
    params.name.trim().length === 0 ||
    params.name.length > 200 ||
    params.name !== params.name.trim() ||
    /[\\/]/.test(params.name) ||
    /[\u0000-\u001f\u007f]/.test(params.name)
  ) {
    throw invalidParams("mobile.error.invalid_attachment_name");
  }
  if (typeof params.mimeType !== "string" || !MIME.test(params.mimeType)) {
    throw invalidParams("mobile.error.invalid_attachment_mime");
  }
  if (
    typeof params.sizeBytes !== "number" ||
    !Number.isSafeInteger(params.sizeBytes) ||
    params.sizeBytes < 1 ||
    params.sizeBytes > 64 * 1024 * 1024
  ) {
    throw invalidParams("mobile.error.invalid_attachment_size");
  }
}

function validateUploadId(params: JsonObject): void {
  rejectUnknownKeys(params, ["uploadId"]);
  if (!isSafeId(params.uploadId)) {
    throw invalidParams("mobile.error.invalid_upload_id");
  }
}

function validateCompleteUpload(params: JsonObject): void {
  rejectUnknownKeys(params, ["uploadId", "totalBytes", "sha256"]);
  if (!isSafeId(params.uploadId)) {
    throw invalidParams("mobile.error.invalid_upload_id");
  }
  if (
    typeof params.totalBytes !== "number" ||
    !Number.isSafeInteger(params.totalBytes) ||
    params.totalBytes < 1 ||
    params.totalBytes > 64 * 1024 * 1024
  ) {
    throw invalidParams("mobile.error.invalid_attachment_size");
  }
  if (typeof params.sha256 !== "string" || !SHA256_HEX.test(params.sha256)) {
    throw invalidParams("mobile.error.invalid_attachment_digest");
  }
}

function assertSessionId(value: unknown): void {
  if (!isSafeId(value, MAX_ID_LENGTH)) {
    throw invalidParams("mobile.error.invalid_session_id");
  }
}

function isSafeId(value: unknown, maxLength = MAX_ID_LENGTH): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxLength &&
    SAFE_ID.test(value)
  );
}

function isText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_TEXT_LENGTH &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) &&
    !hasLoneSurrogate(value)
  );
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function rejectUnknownKeys(params: JsonObject, allowed: readonly string[]): void {
  const accepted = new Set(allowed);
  if (Object.keys(params).some((key) => !accepted.has(key))) {
    throw invalidParams("mobile.error.unexpected_params");
  }
}

function sendInput(params: JsonObject): MobileComposerSendInput {
  return {
    sessionId: String(params.sessionId),
    text: String(params.text),
    attachmentIds: Object.freeze([...(params.attachmentIds as string[])]),
    modelId:
      typeof params.modelId === "string" ? params.modelId : null,
    permissionId:
      typeof params.permissionId === "string" ? params.permissionId : null,
  };
}

function interruptInput(params: JsonObject): MobileComposerInterruptInput {
  return { sessionId: String(params.sessionId) };
}

function beginUploadInput(params: JsonObject): MobileComposerBeginUploadInput {
  return {
    sessionId: String(params.sessionId),
    kind: "image",
    name: String(params.name),
    mimeType: String(params.mimeType),
    sizeBytes: Number(params.sizeBytes),
  };
}

function uploadStatusInput(params: JsonObject): MobileComposerUploadStatusInput {
  return { uploadId: String(params.uploadId) };
}

function completeUploadInput(params: JsonObject): MobileComposerCompleteUploadInput {
  return {
    uploadId: String(params.uploadId),
    totalBytes: Number(params.totalBytes),
    sha256: String(params.sha256),
  };
}

function cancelUploadInput(params: JsonObject): MobileComposerCancelUploadInput {
  return { uploadId: String(params.uploadId) };
}
