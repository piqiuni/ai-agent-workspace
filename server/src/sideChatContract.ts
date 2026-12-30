import type { ConversationForkKind, ProviderId } from "./contracts.js";

export const SIDE_CHAT_STORAGES = ["ephemeral", "persistent"] as const;
export type SideChatStorage = (typeof SIDE_CHAT_STORAGES)[number];
export type SideChatStatus = "creating" | "ready" | "failed" | "closed";
export type SideChatPermission = "readonly" | "workspace-write";

export const SIDE_CHAT_EXECUTION_MODES = [
  "native",
  "context_direct_model",
  "context_cli",
] as const;
export type SideChatExecutionMode = (typeof SIDE_CHAT_EXECUTION_MODES)[number];
export type SideChatModeRequest = "native" | "auto";

export interface SideChatDirectModelSelection {
  endpointId: string;
  modelId: string;
}

export interface SideChatStreamMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  status: "streaming" | "done" | "error" | "interrupted";
}

export interface ConversationSideChatBoundary {
  at: number;
  sourceTurnId: string | null;
  sourceItems: number;
  digest: string;
  executionMode?: SideChatExecutionMode;
  fallbackReason?: string | null;
  parentProvider?: string | null;
  directModel?: SideChatDirectModelSelection | null;
  contextTurns?: number;
  effectivePermission?: SideChatPermission;
}

export type SideChatErrorCode =
  | "validation_failed"
  | "not_found"
  | "conflict"
  | "host_offline"
  | "host_disabled"
  | "platform_unsupported"
  | "platform_unknown"
  | "invalid_path"
  | "path_unverified"
  | "path_mapping_missing"
  | "path_outside_scope"
  | "permission_denied"
  | "host_auth_required"
  | "upstream_failed"
  | "initial_message_required"
  | "session_busy_external"
  | "storage_unsupported";

export class SideChatError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: SideChatErrorCode,
  ) {
    super(message);
    this.name = "SideChatError";
  }
}

export interface ConversationSideChat {
  id: string;
  parentConversationId: string;
  childConversationId: string | null;
  providerId: ProviderId;
  hostId: string;
  workspaceId: string | null;
  forkKind: ConversationForkKind;
  executionMode?: SideChatExecutionMode;
  fallbackReason?: string | null;
  canKeepPersistent?: boolean;
  storage: SideChatStorage;
  requestedStorage: SideChatStorage;
  storageDowngraded: boolean;
  boundary: ConversationSideChatBoundary;
  status: SideChatStatus;
  model: string | null;
  reasoningEffort: string | null;
  permission: SideChatPermission;
  parentStatus: string | null;
  childStatus: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}
