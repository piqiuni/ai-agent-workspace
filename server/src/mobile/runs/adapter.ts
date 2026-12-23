import {
  MAX_ID_LENGTH,
  validateSubscribeParams,
  type JsonObject,
  type JsonValue,
} from "@sovrel/mobile-contracts";
import { MobileProtocolError } from "../protocol/errors.js";
import type { MobileProtocolRegistry } from "../protocol/capabilities.js";
import type { MobileRunsReadModel } from "./readModel.js";
import { MOBILE_RUNS_OVERVIEW_TOPIC } from "./readModel.js";

const MAX_RUN_SCOPE_LENGTH = 2_048;

export function registerMobileRunsReadModel(
  registry: MobileProtocolRegistry,
  model: MobileRunsReadModel,
): void {
  registry
    .declareCapability({ id: "core.runs", revision: 1, support: "supported" })
    .registerMethod({
      capabilityId: "core.runs",
      name: "runs.snapshot",
      revision: 1,
      safety: "read",
      requiredGrant: "tasks.read",
      timeoutMs: 15_000,
      validateParams: validateEmptyParams,
      handler: async (_params, context) => {
        const snapshot = await model.readRunsSnapshot(context.auth, context.signal);
        return snapshot as unknown as JsonValue;
      },
    })
    .registerMethod({
      capabilityId: "core.runs",
      name: "runs.follow",
      revision: 1,
      safety: "stream",
      requiredGrant: "tasks.read",
      validateParams: validateRunsFollowParams,
      handler: async (params, context) => {
        context.signal.throwIfAborted();
        const stream = await model.openRunsStream(params, context.auth, context.signal);
        if (stream.topic !== params.topic) {
          throw conflict("mobile.error.stream_topic_mismatch");
        }
        return stream;
      },
    })
    .registerMethod({
      capabilityId: "core.runs",
      name: "runs.artifacts",
      revision: 1,
      safety: "read",
      requiredGrant: "transcripts.read",
      timeoutMs: 15_000,
      validateParams: validateArtifactsParams,
      handler: async (params, context) => {
        const snapshot = await model.readRunArtifacts(
          {
            taskId: String(params.taskId),
            sessionId: String(params.sessionId),
          },
          context.auth,
          context.signal,
        );
        return snapshot as unknown as JsonValue;
      },
    });
}

function validateEmptyParams(params: JsonObject): void {
  rejectUnknownKeys(params, []);
}

function validateRunsFollowParams(params: JsonObject): void {
  const result = validateSubscribeParams(params);
  if (!result.ok) throw invalidParams("mobile.error.invalid_subscribe_params");
  if (params.topic !== MOBILE_RUNS_OVERVIEW_TOPIC) {
    throw invalidParams("mobile.error.unsupported_stream_topic");
  }
  if (
    params.target !== undefined &&
    (!isRecord(params.target) ||
      params.target.kind !== "gateway" ||
      !isSafeString(params.target.id, MAX_ID_LENGTH, false))
  ) {
    throw invalidParams("mobile.error.unexpected_target");
  }
}

function validateArtifactsParams(params: JsonObject): void {
  rejectUnknownKeys(params, ["taskId", "sessionId"]);
  if (!isSafeString(params.taskId, MAX_RUN_SCOPE_LENGTH, false)) {
    throw invalidParams("mobile.error.invalid_task_id");
  }
  if (!isSafeString(params.sessionId, MAX_RUN_SCOPE_LENGTH, false)) {
    throw invalidParams("mobile.error.invalid_session_id");
  }
}

function rejectUnknownKeys(params: JsonObject, allowed: readonly string[]): void {
  const accepted = new Set(allowed);
  if (Object.keys(params).some((key) => !accepted.has(key))) {
    throw invalidParams("mobile.error.unexpected_params");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeString(value: unknown, maxLength: number, nonEmpty: boolean): value is string {
  if (typeof value !== "string" || value.length > maxLength) return false;
  if (nonEmpty && value.length === 0) return false;
  return !hasLoneSurrogate(value) && !/[\u0000-\u001f\u007f]/.test(value);
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function invalidParams(messageKey: string): MobileProtocolError {
  return new MobileProtocolError({
    code: "invalid_params",
    messageKey,
    safeToRetrySameOperation: true,
  });
}

function conflict(messageKey: string): MobileProtocolError {
  return new MobileProtocolError({
    code: "conflict",
    messageKey,
    safeToRetrySameOperation: false,
  });
}
