import type { MobileAuthContext, MobileOperationCallContext, MobileOperationHandlerResult } from "../protocol/types.js";

export const MOBILE_COMPOSE_CAPABILITY = "core.compose" as const;
export const MOBILE_COMPOSE_TARGETS_METHOD = "compose.targets" as const;
export const MOBILE_COMPOSE_CREATE_METHOD = "sessions.create" as const;
export const MOBILE_COMPOSE_READ_GRANT = "sessions.read" as const;
export const MOBILE_COMPOSE_CREATE_GRANT = "sessions.create" as const;

export const MOBILE_COMPOSE_MAX_CONTROL_BYTES = 64 * 1024;
export const MOBILE_COMPOSE_MAX_PROMPT_LENGTH = 12_000;
export const MOBILE_COMPOSE_MAX_MODEL_ID_LENGTH = 200;
export const MOBILE_COMPOSE_MAX_ID_LENGTH = 160;
export const MOBILE_COMPOSE_MAX_HOSTS = 100;
export const MOBILE_COMPOSE_MAX_WORKSPACES = 300;
export const MOBILE_COMPOSE_MAX_ASSISTANTS = 100;

export const MOBILE_COMPOSE_PROVIDERS = ["codex", "claude", "agy"] as const;
export type MobileComposeProviderId = (typeof MOBILE_COMPOSE_PROVIDERS)[number];

export type MobileComposeCreateSupport = "supported" | "unsupported" | "unknown";
export type MobileComposeHostStatus = "online" | "offline" | "degraded" | "unknown";
export type MobileComposeWorkspaceVerificationState =
  | "verified"
  | "unverified"
  | "missing"
  | "host_offline"
  | "conflict";
export type MobileComposeWorkspaceReason =
  | "workspace_unverified"
  | "missing_path"
  | "host_offline"
  | "mapping_conflict";

export interface MobileComposeProviderCapability {
  readonly id: MobileComposeProviderId;
  readonly createSupport: MobileComposeCreateSupport;
  readonly imageInput: boolean;
}

export interface MobileComposeHostTarget {
  readonly id: string;
  readonly label: string;
  readonly status: MobileComposeHostStatus;
  readonly providers: readonly MobileComposeProviderCapability[];
}

export interface MobileComposeWorkspaceTarget {
  readonly id: string;
  readonly hostId: string;
  readonly label: string;
  readonly branchLabel?: string;
  readonly verificationState: MobileComposeWorkspaceVerificationState;
  readonly creatable: boolean;
  readonly reason?: MobileComposeWorkspaceReason;
}

export interface MobileComposeAssistantTarget {
  readonly id: string;
  readonly name: string;
  readonly capability: "chat-only" | "tool-capable";
  readonly modelLabel: string;
  readonly endpointId: string | null;
  readonly modelId: string | null;
  readonly available: boolean;
}

export interface MobileComposeTargetsResult {
  readonly hosts: readonly MobileComposeHostTarget[];
  readonly workspaces: readonly MobileComposeWorkspaceTarget[];
  readonly assistants: readonly MobileComposeAssistantTarget[];
  readonly truncated: boolean;
}

export interface MobileComposeCreateCliInput {
  readonly mode: "cli";
  readonly hostId: string;
  readonly workspaceId: string;
  readonly provider: MobileComposeProviderId;
  readonly modelId?: string;
  readonly initialPrompt?: string;
}

export interface MobileComposeCreateAssistantInput {
  readonly mode: "assistant";
  readonly assistantId: string;
  readonly endpointId?: string;
  readonly modelId?: string;
  readonly initialPrompt?: string;
}

export type MobileComposeCreateInput =
  | MobileComposeCreateCliInput
  | MobileComposeCreateAssistantInput;

export interface MobileComposeModel {
  listTargets(
    auth: MobileAuthContext,
    signal: AbortSignal,
    requestId?: string,
  ): Promise<MobileComposeTargetsResult>;
  createSession(
    input: MobileComposeCreateInput,
    context: MobileOperationCallContext,
  ): Promise<MobileOperationHandlerResult>;
}
