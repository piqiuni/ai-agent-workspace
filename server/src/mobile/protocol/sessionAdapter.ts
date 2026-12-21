import {
  MAX_ID_LENGTH,
  validateSubscribeParams,
  type JsonObject,
  type JsonValue,
  type SubscribeParams,
} from "@sovrel/mobile-contracts";
import type { MobileProtocolRegistry } from "./capabilities.js";
import { MobileProtocolError } from "./errors.js";
import type {
  MobileAuthContext,
  MobileMethodCallContext,
  PersistentReplayStream,
} from "./types.js";

export interface MobileSessionSummary {
  readonly id: string;
  readonly title: string;
  readonly provider: "codex" | "claude-code" | "agy";
  readonly status: "idle" | "running" | "waiting" | "failed";
  readonly workspaceLabel: string;
  readonly updatedAt: number;
}

export interface MobileSessionListInput {
  readonly cursor?: string;
  readonly limit: number;
  readonly query?: string;
}

export interface MobileSessionListResult {
  readonly sessions: readonly MobileSessionSummary[];
  readonly nextPageToken?: string;
}

/**
 * Read-only port implemented by the Gateway application layer. The mobile
 * protocol owns transport and subscription mechanics; the adapter remains the
 * single owner of session lookup, authorization and projection.
 */
export interface MobileSessionReadModel {
  listSessions(
    input: MobileSessionListInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileSessionListResult>;
  openTranscriptStream(
    params: SubscribeParams,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<PersistentReplayStream>;
}

export function registerMobileSessionReadModel(
  registry: MobileProtocolRegistry,
  model: MobileSessionReadModel,
): void {
  registry
    .declareCapability({ id: "core.sessions", revision: 1, support: "supported" })
    .registerMethod({
      capabilityId: "core.sessions",
      name: "sessions.list",
      revision: 1,
      safety: "read",
      requiredGrant: "sessions.read",
      timeoutMs: 10_000,
      validateParams: validateSessionListParams,
      handler: async (params, context) => {
        const result = await model.listSessions(
          sessionListInput(params),
          context.auth,
          context.signal,
        );
        return {
          sessions: result.sessions.map((session) => ({ ...session })),
          ...(result.nextPageToken ? { nextPageToken: result.nextPageToken } : {}),
        } as unknown as JsonValue;
      },
    })
    .registerMethod({
      capabilityId: "core.sessions",
      name: "sessions.follow",
      revision: 1,
      safety: "stream",
      requiredGrant: "transcripts.read",
      validateParams: validateFollowParams,
      handler: async (params, context) => {
        context.signal.throwIfAborted();
        const stream = await model.openTranscriptStream(params, context.auth, context.signal);
        if (stream.topic !== params.topic) {
          throw new MobileProtocolError({
            code: "conflict",
            messageKey: "mobile.error.stream_topic_mismatch",
            safeToRetrySameOperation: false,
          });
        }
        return stream;
      },
    });
}

function validateSessionListParams(params: JsonObject): void {
  rejectUnknownKeys(params, ["cursor", "limit", "query"]);
  if (params.cursor !== undefined && !isSafeString(params.cursor, 512, true)) {
    throw invalidParams("mobile.error.invalid_cursor");
  }
  if (
    params.limit !== undefined &&
    (!Number.isSafeInteger(params.limit) || Number(params.limit) < 1 || Number(params.limit) > 100)
  ) {
    throw invalidParams("mobile.error.invalid_limit");
  }
  if (params.query !== undefined && !isSafeString(params.query, 200, false)) {
    throw invalidParams("mobile.error.invalid_query");
  }
}

function validateFollowParams(params: JsonObject): void {
  const result = validateSubscribeParams(params);
  if (!result.ok) throw invalidParams("mobile.error.invalid_subscribe_params");
  if (params.topic !== "session.transcript") {
    throw invalidParams("mobile.error.unsupported_stream_topic");
  }
  if (
    !params.target ||
    typeof params.target !== "object" ||
    Array.isArray(params.target) ||
    params.target.kind !== "session" ||
    !isSafeString(params.target.id, MAX_ID_LENGTH, false)
  ) {
    throw invalidParams("mobile.error.session_target_required");
  }
}

function sessionListInput(params: JsonObject): MobileSessionListInput {
  return {
    ...(typeof params.cursor === "string" ? { cursor: params.cursor } : {}),
    limit: typeof params.limit === "number" ? params.limit : 50,
    ...(typeof params.query === "string" ? { query: params.query } : {}),
  };
}

export function invalidParams(messageKey: string): MobileProtocolError {
  return new MobileProtocolError({
    code: "invalid_params",
    messageKey,
    safeToRetrySameOperation: true,
  });
}

function rejectUnknownKeys(params: JsonObject, allowed: readonly string[]): void {
  const accepted = new Set(allowed);
  if (Object.keys(params).some((key) => !accepted.has(key))) {
    throw invalidParams("mobile.error.unexpected_params");
  }
}

function isSafeString(value: unknown, maxLength: number, nonEmpty: boolean): value is string {
  if (typeof value !== "string" || value.length > maxLength) return false;
  if (nonEmpty && value.length === 0) return false;
  return !/[\u0000-\u001f\u007f]/.test(value);
}

export function methodCallSignal(context: MobileMethodCallContext): AbortSignal {
  return context.signal;
}
