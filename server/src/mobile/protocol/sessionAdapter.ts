import {
  MAX_ID_LENGTH,
  validateSubscribeParams,
  type JsonObject,
  type JsonValue,
  type SubscribeParams,
  type StreamCursor,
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

export const MOBILE_WORK_OVERVIEW_TOPIC = "work.overview" as const;
export const MOBILE_SESSION_TRANSCRIPT_TOPIC = "session.transcript" as const;

export type MobileWorkWireProvider = "codex" | "claude-code" | "agy";

export interface MobileWorkSessionSummary {
  readonly id: string;
  readonly title: string;
  readonly provider: MobileWorkWireProvider;
  readonly providerLabel: string;
  readonly modelLabel: string;
  readonly status:
    | "running"
    | "waiting"
    | "completed"
    | "failed"
    | "idle"
    | "outcome-unknown";
  readonly updatedLabel: string;
  readonly unread: boolean;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly hostName: string;
  readonly attentionId?: string;
}

export interface MobileWorkWorkspaceSummary {
  readonly id: string;
  readonly name: string;
  readonly kind: "workspace" | "worktree";
  readonly branchLabel?: string;
  readonly runningCount: number;
  readonly pendingCount: number;
  readonly sessions: readonly MobileWorkSessionSummary[];
}

export interface MobileWorkHostGroup {
  readonly id: string;
  readonly name: string;
  readonly health: "online" | "offline" | "degraded";
  readonly workspaces: readonly MobileWorkWorkspaceSummary[];
}

export interface MobileWorkAttentionItem {
  readonly id: string;
  readonly kind: "approval" | "user-input" | "failure" | "completion" | "unknown";
  readonly sessionId?: string;
  readonly title: string;
  readonly summary: string;
  readonly workspaceLabel: string;
  readonly hostLabel: string;
  readonly createdLabel: string;
  readonly severity: "normal" | "warning" | "danger";
  readonly allowedActions: readonly string[];
}

export interface MobileWorkSnapshot {
  readonly streamId: string;
  readonly epoch: string;
  readonly seq: number;
  readonly hosts: readonly MobileWorkHostGroup[];
  readonly attention: readonly MobileWorkAttentionItem[];
}

export type MobileSessionRichBlock =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "code"; readonly language: string; readonly code: string }
  | {
      readonly kind: "diff";
      readonly label: string;
      readonly lines: readonly {
        readonly kind: "context" | "added" | "removed";
        readonly text: string;
      }[];
    }
  | {
      readonly kind: "media";
      readonly mediaId: string;
      readonly mediaKind: "image" | "file" | "audio" | "video";
      readonly label: string;
      readonly detail: string;
    };

export type MobileSessionTranscriptItem =
  | {
      readonly id: string;
      readonly kind: "message";
      readonly role: "user" | "assistant" | "system";
      readonly authorLabel: string;
      readonly timeLabel: string;
      readonly blocks: readonly MobileSessionRichBlock[];
    }
  | {
      readonly id: string;
      readonly kind: "reasoning";
      readonly authorLabel: string;
      readonly timeLabel: string;
      readonly title: string;
      readonly blocks: readonly MobileSessionRichBlock[];
    }
  | {
      readonly id: string;
      readonly kind: "tool";
      readonly authorLabel: string;
      readonly timeLabel: string;
      readonly toolName: string;
      readonly summary: string;
      readonly status: "running" | "completed" | "failed";
      readonly output: readonly MobileSessionRichBlock[];
    }
  | {
      readonly id: string;
      readonly kind: "notice";
      readonly text: string;
      readonly tone: "info" | "warning" | "danger" | "success";
    };

export interface MobileSessionTranscriptSnapshot {
  readonly sessionId: string;
  readonly cursor: StreamCursor;
  readonly items: readonly MobileSessionTranscriptItem[];
  readonly olderPageToken: string | null;
}

export interface MobileSessionTranscriptHistoryPage {
  readonly sessionId: string;
  readonly items: readonly MobileSessionTranscriptItem[];
  readonly olderPageToken: string | null;
}

export interface MobileSessionSnapshotInput {
  readonly sessionId: string;
}

export interface MobileSessionHistoryInput {
  readonly sessionId: string;
  readonly pageToken: string;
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
  readTranscriptSnapshot?(
    input: MobileSessionSnapshotInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileSessionTranscriptSnapshot>;
  readTranscriptHistory?(
    input: MobileSessionHistoryInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileSessionTranscriptHistoryPage>;
  readWorkSnapshot?(
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileWorkSnapshot>;
  openWorkStream?(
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

  if (model.readTranscriptSnapshot) {
    registry.registerMethod({
      capabilityId: "core.sessions",
      name: "sessions.snapshot",
      revision: 1,
      safety: "read",
      requiredGrant: "transcripts.read",
      timeoutMs: 15_000,
      validateParams: validateSessionSnapshotParams,
      handler: async (params, context) => {
        const input = sessionSnapshotInput(params);
        const snapshot = await model.readTranscriptSnapshot!(input, context.auth, context.signal);
        if (snapshot.sessionId !== input.sessionId) {
          throw conflictError("mobile.error.session_snapshot_mismatch");
        }
        return snapshot as unknown as JsonValue;
      },
    });
  }

  if (model.readTranscriptHistory) {
    registry.registerMethod({
      capabilityId: "core.sessions",
      name: "sessions.history",
      revision: 1,
      safety: "read",
      requiredGrant: "transcripts.read",
      timeoutMs: 15_000,
      validateParams: validateSessionHistoryParams,
      handler: async (params, context) => {
        const input = sessionHistoryInput(params);
        const page = await model.readTranscriptHistory!(input, context.auth, context.signal);
        if (page.sessionId !== input.sessionId) {
          throw conflictError("mobile.error.session_history_mismatch");
        }
        return page as unknown as JsonValue;
      },
    });
  }

  if (model.readWorkSnapshot) {
    registry.registerMethod({
      capabilityId: "core.sessions",
      name: "sessions.work.snapshot",
      revision: 1,
      safety: "read",
      requiredGrant: "sessions.read",
      timeoutMs: 15_000,
      validateParams: validateWorkSnapshotParams,
      handler: async (_params, context) => {
        const snapshot = await model.readWorkSnapshot!(context.auth, context.signal);
        return snapshot as unknown as JsonValue;
      },
    });
  }

  if (model.openWorkStream) {
    registry.registerMethod({
      capabilityId: "core.sessions",
      name: "sessions.work.follow",
      revision: 1,
      safety: "stream",
      requiredGrant: "sessions.read",
      validateParams: validateWorkFollowParams,
      handler: async (params, context) => {
        context.signal.throwIfAborted();
        const stream = await model.openWorkStream!(params, context.auth, context.signal);
        if (stream.topic !== params.topic) {
          throw conflictError("mobile.error.stream_topic_mismatch");
        }
        return stream;
      },
    });
  }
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
  if (params.topic !== MOBILE_SESSION_TRANSCRIPT_TOPIC) {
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

function validateWorkFollowParams(params: JsonObject): void {
  const result = validateSubscribeParams(params);
  if (!result.ok) throw invalidParams("mobile.error.invalid_subscribe_params");
  if (params.topic !== MOBILE_WORK_OVERVIEW_TOPIC) {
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

function validateWorkSnapshotParams(params: JsonObject): void {
  rejectUnknownKeys(params, []);
}

function validateSessionSnapshotParams(params: JsonObject): void {
  rejectUnknownKeys(params, ["sessionId"]);
  if (!isSafeString(params.sessionId, MAX_ID_LENGTH, false)) {
    throw invalidParams("mobile.error.invalid_session_id");
  }
}

function validateSessionHistoryParams(params: JsonObject): void {
  rejectUnknownKeys(params, ["sessionId", "pageToken"]);
  if (!isSafeString(params.sessionId, MAX_ID_LENGTH, false)) {
    throw invalidParams("mobile.error.invalid_session_id");
  }
  if (!isSafeString(params.pageToken, 512, false)) {
    throw invalidParams("mobile.error.invalid_page_token");
  }
}

function sessionListInput(params: JsonObject): MobileSessionListInput {
  return {
    ...(typeof params.cursor === "string" ? { cursor: params.cursor } : {}),
    limit: typeof params.limit === "number" ? params.limit : 50,
    ...(typeof params.query === "string" ? { query: params.query } : {}),
  };
}

function sessionSnapshotInput(params: JsonObject): MobileSessionSnapshotInput {
  return { sessionId: String(params.sessionId) };
}

function sessionHistoryInput(params: JsonObject): MobileSessionHistoryInput {
  return {
    sessionId: String(params.sessionId),
    pageToken: String(params.pageToken),
  };
}

export function invalidParams(messageKey: string): MobileProtocolError {
  return new MobileProtocolError({
    code: "invalid_params",
    messageKey,
    safeToRetrySameOperation: true,
  });
}

function conflictError(messageKey: string): MobileProtocolError {
  return new MobileProtocolError({
    code: "conflict",
    messageKey,
    safeToRetrySameOperation: false,
  });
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

export function methodCallSignal(context: MobileMethodCallContext): AbortSignal {
  return context.signal;
}
