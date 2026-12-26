import type { HostStatus } from "./rpc/host-connection.js";
import type { TelemetryStatus } from "./telemetry.js";
import type { DelegationRuntimeState } from "./delegationRuntime.js";
import type { DelegationReviewRoundsProjection } from "./delegationReviewRoundsContract.js";
import type { DelegationRoundControllerSnapshot, DelegationRoundControllerState } from "./delegation/roundControllerContract.js";

export type { WorkspaceVerificationContext, WorkspaceVerificationContextState } from "./workspaceVerificationContract.js";

export const PROVIDER_IDS = ["codex", "agy", "claude-code"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const PROVIDER_CAPABILITIES = [
  "discover",
  "read",
  "stream",
  "send",
  "interrupt",
  "imageInput",
  "approval",
  "fork",
  "slash",
  "mention",
  "terminal",
] as const;
export type ProviderCapability = (typeof PROVIDER_CAPABILITIES)[number];

export type CapabilitySupport = "supported" | "unsupported" | "unknown";
export type ProviderAvailability = "available" | "missing" | "unsupported" | "unknown";
export type ProviderRuntimeStatus = "unknown" | "online" | "offline" | "auth-required";

/**
 * Where a Provider's own `/` and `@` syntax actually lives. This is additive
 * to `capabilities.slash` / `capabilities.mention`, which only describe the
 * workbench's structured input path. A Provider may accept native slash or
 * mention input in its PTY while the Composer can only send plain prompts.
 */
export const NATIVE_INPUT_CHANNELS = [
  "native-pty",
  "native-transcript",
  "unsupported",
  "unknown",
] as const;
export type NativeInputChannel = (typeof NATIVE_INPUT_CHANNELS)[number];

export interface NativeInputChannels {
  slash: NativeInputChannel;
  mention: NativeInputChannel;
}

/**
 * Result of a bounded, read-only CLI presence check on a local or SSH Host.
 * This is separate from `ProviderAvailability`, which describes whether the
 * configured adapter can target the Provider at all.
 */
export type ProviderProbeAvailability = "available" | "missing" | "unsupported" | "unknown";

/** CLI login state reported by a bounded `<cli> login status`; never a model
 * or network reachability claim. */
export type ProviderLoginStatus = "authenticated" | "unauthenticated" | "unknown";

/**
 * Stable reason a bounded CLI probe could not report availability. Raw stderr,
 * executable paths, and credential fragments stay inside the probe module.
 */
export type ProviderProbeErrorKind =
  | "cli-missing"
  | "cli-not-executable"
  | "not-configured"
  | "unsupported-host"
  | "timeout"
  | "transport"
  | "unreachable"
  | "auth-required"
  | "host-key"
  | "internal"
  | "failed";

export interface ProviderProbe {
  provider: ProviderId;
  availability: ProviderProbeAvailability;
  version: string | null;
  /** Additive Codex CLI login state; `null` for other Providers and skipped probes. */
  loginStatus?: ProviderLoginStatus | null;
  /** Additive failure vocabulary; `null` when the CLI answered. */
  errorKind?: ProviderProbeErrorKind | null;
  probedAt: number;
  expiresAt: number;
  error: string | null;
}

export interface ProviderCapabilityDescriptor {
  provider: ProviderId;
  availability: ProviderAvailability;
  runtimeStatus?: ProviderRuntimeStatus;
  version: string | null;
  /** How the workbench reaches this Provider. Additive for older callers. */
  adapterMode?: "native-structured" | "acp" | "pty-opaque";
  /** Capabilities exercised by the workbench's structured input/read paths.
   * Use `nativeInput` to describe the Provider's own terminal syntax. */
  capabilities: Record<ProviderCapability, CapabilitySupport>;
  /** Provenance for the Provider's own input syntax; absent on older
   * descriptors and treated as `unknown` by consumers. */
  nativeInput?: NativeInputChannels;
  /** Additive cached CLI probe; absent for older callers and always `null`
   * until an explicit provider probe has run. It does not change capability
   * grants. */
  probe?: ProviderProbe | null;
}

export type ProjectId = string;
export type WorkspaceId = string;
export type ConversationId = string;
export type ConversationForkId = string;

/**
 * Host-reported path semantics. Never infer these from the Gateway OS:
 * a Windows Gateway can manage a POSIX SSH Host and vice versa.
 */
export const HOST_PLATFORMS = ["win32", "posix", "unknown"] as const;
export type HostPlatform = (typeof HOST_PLATFORMS)[number];

export const HOST_CASE_SENSITIVITIES = ["sensitive", "insensitive", "unknown"] as const;
export type HostCaseSensitivity = (typeof HOST_CASE_SENSITIVITIES)[number];

export interface HostPathSemantics {
  platform: HostPlatform;
  caseSensitivity: HostCaseSensitivity;
  /** Host-reported home directory, or `null` when the Host has not reported one. */
  homePath: string | null;
}

export const HOST_KINDS = ["local", "ssh", "ws", "agent"] as const;
export type HostKind = (typeof HOST_KINDS)[number];

export type HostRecommendationStatus = HostStatus | "disabled";

/**
 * Read-only scheduling advice for human Host selection.
 *
 * This vocabulary answers "which healthy Host has the most headroom right now".
 * It never authorizes routing, task migration, or execution; a client still
 * picks a Host explicitly.
 */
export const HOST_RECOMMENDATION_EXCLUSION_CODES = [
  "disabled",
  "unsupported",
  "stale",
  "offline",
  "error",
] as const;
export type HostRecommendationExclusionCode =
  (typeof HOST_RECOMMENDATION_EXCLUSION_CODES)[number];

export type HostRecommendationReason =
  | "fresh_telemetry"
  | "best_headroom"
  | "cpu_unknown"
  | "cpu_pressure"
  | "memory_pressure"
  | "disk_pressure";

export interface HostRecommendationTelemetry {
  status: TelemetryStatus;
  fresh: boolean;
  sampledAt: number | null;
  expiresAt: number | null;
  /** Age of the sample at recommendation time; null when never sampled. */
  ageMs: number | null;
}

export interface HostRecommendationSignals {
  cpuPercent: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
}

export interface HostRecommendation {
  hostId: string;
  name: string;
  kind: HostKind;
  status: HostRecommendationStatus;
  rank: number;
  /** Headroom score in 0..100; higher is better. Null when no metric exists. */
  score: number | null;
  reasons: HostRecommendationReason[];
  signals: HostRecommendationSignals;
  telemetry: HostRecommendationTelemetry;
}

export interface HostRecommendationExclusion {
  hostId: string;
  name: string;
  kind: HostKind;
  status: HostRecommendationStatus;
  code: HostRecommendationExclusionCode;
  detail: string;
  /** Null when the Host kind was excluded before sampling. */
  telemetry: HostRecommendationTelemetry | null;
}

export interface HostRecommendations {
  generatedAt: number;
  recommendations: HostRecommendation[];
  excluded: HostRecommendationExclusion[];
}

export const HOST_PATH_ERROR_CODES = [
  "invalid_path",
  "path_mapping_missing",
  "path_unverified",
  "path_outside_scope",
  "permission_denied",
  "host_auth_required",
  "platform_unknown",
  "platform_unsupported",
  "host_offline",
] as const;
export type HostPathErrorCode = (typeof HOST_PATH_ERROR_CODES)[number];

export const PATH_MAPPING_STATES = ["unverified", "verified", "failed"] as const;
export type PathMappingState = (typeof PATH_MAPPING_STATES)[number];

/**
 * Persisted binding between a Workspace and a Host-verified root.
 *
 * `localRoot` is read-only Gateway-local metadata for a verified mapping on a
 * `local` Host. It is never used for path resolution or authorization. For
 * every remote Host it stays null: binding a remote root to a Gateway-local
 * path requires a separate contract. `hostRoot` is the canonical path reported
 * by the Host adapter at verification time and remains the authorized root.
 */
export interface PathMapping {
  id: string;
  hostId: string;
  workspaceId: string | null;
  localRoot: string | null;
  hostRoot: string | null;
  state: PathMappingState;
  platform: HostPlatform;
  caseSensitivity: HostCaseSensitivity;
  homePath: string | null;
  verifiedAt: number | null;
  errorCode: HostPathErrorCode | null;
  error: string | null;
}

export interface Project {
  id: ProjectId;
  name: string;
}

export type WorkspaceKind = "checkout" | "worktree";

export interface Workspace {
  id: WorkspaceId; projectId: ProjectId | null; hostId: string; cwd: string;
  branch: string | null; kind: WorkspaceKind; parentWorkspaceId: WorkspaceId | null;
  pinned?: boolean; archived?: boolean; archivedAt?: number | null;
  verification?: PathMapping | null;
  verificationContext?: import("./workspaceVerificationContract.js").WorkspaceVerificationContext | null;
}

export interface ProjectImportWorkspaceInput {
  hostId: string;
  cwd: string;
  nativeProjectId?: string | null;
}

export interface ProjectImportConflict {
  hostId: string;
  cwd: string;
  projectId: ProjectId | null;
  reason: string;
}

export interface ProjectImportResult {
  project: Project;
  workspaces: Workspace[];
  reusedWorkspaceIds: WorkspaceId[];
  conflicts: ProjectImportConflict[];
}

export interface ConversationIdentity {
  providerId: ProviderId;
  providerInstanceId?: string | null;
  hostId: string;
  nativeId: string;
}

export interface Conversation {
  id: ConversationId;
  identity: ConversationIdentity;
  workspaceId: WorkspaceId | null;
  nativeProjectId: string | null;
}

export function conversationIdentityKey(identity: ConversationIdentity): ConversationId {
  const instanceId = identity.providerInstanceId;
  const providerInstanceId =
    instanceId == null || instanceId.trim() === "" ? "default" : instanceId;
  return `conversation:v1:${JSON.stringify([
    identity.providerId,
    providerInstanceId,
    identity.hostId,
    identity.nativeId,
  ])}`;
}

/**
 * Parse a versioned conversation identity key. Returns `null` for malformed
 * tuples so callers never trust a database string blindly.
 */
export function parseConversationIdentityKey(
  key: string,
): ConversationIdentity | null {
  const prefix = "conversation:v1:";
  if (typeof key !== "string" || !key.startsWith(prefix)) return null;
  let tuple: unknown;
  try {
    tuple = JSON.parse(key.slice(prefix.length));
  } catch {
    return null;
  }
  if (!Array.isArray(tuple) || tuple.length !== 4) return null;
  const [providerId, providerInstanceId, hostId, nativeId] = tuple;
  if (
    typeof providerId !== "string" ||
    !PROVIDER_IDS.includes(providerId as ProviderId) ||
    typeof providerInstanceId !== "string" ||
    typeof hostId !== "string" ||
    typeof nativeId !== "string" ||
    !hostId ||
    !nativeId ||
    hostId.length > 500 ||
    nativeId.length > 500 ||
    /[\u0000-\u001f]/.test(hostId) ||
    /[\u0000-\u001f]/.test(nativeId)
  ) {
    return null;
  }
  return {
    providerId: providerId as ProviderId,
    providerInstanceId,
    hostId,
    nativeId,
  };
}

/**
 * An ancestor conversation whose archive cascades to this session. Archive is
 * Hub metadata, so this provenance is known even while the Host is offline.
 */
export interface ConversationArchiveAncestor {
  identityKey: ConversationId;
  providerId: ProviderId;
  hostId: string;
  nativeId: string;
}

export type ConversationForkKind = "native" | "context";
export type ConversationForkState = "creating" | "ready" | "failed";

export interface ConversationForkOrigin {
  id: ConversationForkId;
  sourceConversationId: ConversationId;
  sourceProviderId: ProviderId;
  sourceHostId: string;
  sourceNativeId: string;
  sourceTitle: string;
  kind: ConversationForkKind;
  state: ConversationForkState;
}

export interface ConversationFork {
  id: ConversationForkId;
  sourceConversationId: ConversationId;
  sourceProviderId: ProviderId;
  sourceProviderInstanceId: string | null;
  sourceHostId: string;
  sourceNativeId: string;
  sourceTitle: string;
  targetProviderId: ProviderId;
  targetProviderInstanceId: string | null;
  targetHostId: string;
  targetWorkspaceId: WorkspaceId | null;
  kind: ConversationForkKind;
  state: ConversationForkState;
  targetConversationId: ConversationId | null;
  targetNativeId: string | null;
  transferredContent: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export const DELEGATION_PERMISSIONS = ["readonly", "workspace", "full"] as const;
export type DelegationPermission = (typeof DELEGATION_PERMISSIONS)[number];

/** Bounded task metadata accepted by plan creation and runtime start. */
export const MAX_DELEGATION_TASK_PROMPT_LENGTH = 32_000;

/**
 * Controlled acceptance profile registry. A profile ID is reviewable metadata;
 * it never authorizes a process. Execution stays blocked until a separately
 * approved sandbox runner exists. See docs/adr/0010-acceptance-execution-boundary.md.
 */
export const DELEGATION_ACCEPTANCE_PROFILE_REGISTRY = [
  { id: "lint", version: "1" },
  { id: "unit", version: "1" },
] as const;
export type DelegationAcceptanceProfileId =
  (typeof DELEGATION_ACCEPTANCE_PROFILE_REGISTRY)[number]["id"];

export const MAX_DELEGATION_ACCEPTANCE_PROFILES = 4;

export type DelegationAcceptanceProfileStatus = "recorded" | "unsupported";

/**
 * Public projection of a stored profile ID. `recorded` means the plan carries
 * this metadata; it does not mean the profile ran or passed.
 */
export interface DelegationAcceptanceProfile {
  id: string;
  version: string | null;
  status: DelegationAcceptanceProfileStatus;
}

export function describeDelegationAcceptanceProfile(id: string): DelegationAcceptanceProfile {
  const profile = DELEGATION_ACCEPTANCE_PROFILE_REGISTRY.find((entry) => entry.id === id);
  return {
    id,
    version: profile?.version ?? null,
    status: profile ? "recorded" : "unsupported",
  };
}

export const DELEGATION_STATES = ["planned", "canceled", "expired"] as const;
export type DelegationState = (typeof DELEGATION_STATES)[number];

export const DELEGATION_EXECUTION_STATES = [
  "queued",
  "running",
  "failed",
  "canceled",
  "completed_with_diff",
] as const;
export type DelegationExecutionState = (typeof DELEGATION_EXECUTION_STATES)[number];
export type DelegationQueueExecutionStatus =
  | DelegationExecutionState
  | DelegationRuntimeState;

export const DELEGATION_CLEANUP_STATES = [
  "not_requested",
  "cleaned",
  "partial",
  "failed",
] as const;
export type DelegationCleanupState = (typeof DELEGATION_CLEANUP_STATES)[number];

/**
 * Last explicit cleanup attempt for one execution record.
 *
 * `not_requested` means no POST has authorized cleanup. Once a terminal
 * attempt is recorded, repeating the request returns this stored outcome
 * instead of deleting or retrying anything.
 */
export interface DelegationCleanup {
  status: DelegationCleanupState;
  requestedAt: number | null;
  completedAt: number | null;
  worktreeRemoved: boolean;
  branchRemoved: boolean;
  error: string | null;
}

export interface DelegationDiffReceipt {
  baseBranch: string;
  baseCommit: string;
  branch: string;
  worktreePath: string;
  patch: string;
  patchTruncated: boolean;
  stat: string;
  changedFiles: string[];
  createdAt: number;
}

export interface DelegationExecution {
  delegationId: string;
  executor: "fixture";
  status: DelegationExecutionState;
  permission: DelegationPermission;
  operationTokenExpiresAt: number;
  receipt: DelegationDiffReceipt | null;
  errorCode: string | null;
  error: string | null;
  cleanup: DelegationCleanup;
  startedAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * A persisted request to delegate work, not an execution receipt.
 *
 * Creation only proves the source Agent, target Host, Provider and verified
 * Workspace are known. It never starts a Provider, writes a file, or creates a
 * Worktree.
 */
export interface DelegationPlan {
  id: string;
  sourceAgentId: string;
  sourceAgentName: string;
  /** Optional main conversation binding captured when the plan was created. */
  sourceHostId: string | null;
  sourceSessionId: string | null;
  targetProviderId: ProviderId;
  targetHostId: string;
  targetWorkspaceId: WorkspaceId;
  /** Verified Host root at plan creation time. */
  targetWorkspaceRoot: string;
  /** Recorded task intent only; runtime start must submit its own taskPrompt. */
  taskPrompt: string;
  permission: DelegationPermission;
  /** Public profile descriptors. Metadata only, never execution permission. */
  acceptanceProfiles: DelegationAcceptanceProfile[];
  /** Acceptance execution is blocked until a separate sandbox runner exists. */
  acceptanceExecution: "blocked";
  /** Legacy free-form preview metadata; retained for compatibility only. */
  acceptanceCommands: string[];
  /** Same-user delegation plans that must reach a terminal state first. */
  dependsOn: string[];
  status: DelegationState;
  timeoutSeconds: number;
  expiresAt: number;
  canceledAt: number | null;
  createdAt: number;
  updatedAt: number;
  executionMode: "preview_only";
  worktreeCreation: false;
}

/**
 * Read-only scheduling posture derived from persisted plans and execution rows.
 * It is a projection, not a stored state and not an execution trigger.
 */
export const DELEGATION_QUEUE_STATES = [
  "blocked_by_dependencies",
  "ready",
  "active",
  "unknown",
  "terminal",
] as const;
export type DelegationQueueState = (typeof DELEGATION_QUEUE_STATES)[number];

export interface DelegationQueueEntry {
  delegationId: string;
  dependsOn: string[];
  /** Dependencies that have not reached a terminal plan or execution state. */
  blockedByDependencies: string[];
  queueState: DelegationQueueState;
  planStatus: DelegationState;
  executionStatus: DelegationQueueExecutionStatus | null;
  expiresAt: number;
}

export interface DelegationQueueProjection {
  computedAt: number;
  entries: DelegationQueueEntry[];
  counts: Record<DelegationQueueState, number>;
}

/**
 * A bounded multi-Agent plan review is a declarative record over existing
 * delegation plans. It never starts a Provider turn, never accepts free-form
 * chat turns, and cannot advance without an explicit authenticated user action.
 */
export const DELEGATION_REVIEW_STATES = [
  "pending_confirmation",
  "confirmed",
  "canceled",
] as const;
export type DelegationReviewState = (typeof DELEGATION_REVIEW_STATES)[number];

export interface DelegationReviewNode {
  delegationId: string;
  sourceAgentId: string;
  sourceAgentName: string;
  planStatus: DelegationState;
  queueState: DelegationQueueState;
  dependsOn: string[];
  blockedByDependencies: string[];
  expiresAt: number;
}

/**
 * Current dependency graph for the reviewed plans. It is derived on read from
 * stored plans and execution rows, so it is a projection and not a snapshot
 * that could drift away from the actual plans.
 */
export interface DelegationReviewGraph {
  computedAt: number;
  nodes: DelegationReviewNode[];
  /** `from` depends on `to`. Declared edges are kept even if a node vanished. */
  edges: Array<{ from: string; to: string }>;
  unresolvedPlanIds: string[];
  counts: Record<DelegationQueueState, number>;
}

export interface DelegationReview {
  id: string;
  status: DelegationReviewState;
  planIds: string[];
  /** Requested round bound. Defaults to blocked until a controller runs. */
  rounds: {
    limit: number;
    completed: number;
    execution: "blocked" | DelegationRoundControllerState;
  };
  /** The main Agent owns aggregation; defaults to not_generated until aggregated. */
  aggregation: {
    mode: "main-agent";
    agentId: string | null;
    agentName: string | null;
    summaryStatus: "not_generated" | "available" | "unavailable" | "blocked";
  };
  confirmation: {
    required: true;
    state: "pending" | "confirmed" | "canceled";
    confirmedAt: number | null;
    canceledAt: number | null;
  };
  graph: DelegationReviewGraph;
  /** Read-only bounded frontier projection; it never advances review state. */
  roundProjection: DelegationReviewRoundsProjection;
  /** Optional persisted finite-round controller snapshot when initialized. */
  controller?: DelegationRoundControllerSnapshot;
  createdAt: number;
  updatedAt: number;
}

/**
 * A persisted human decision to dispatch one delegation plan later.
 *
 * This is an intent, not an execution. `confirmed` records that the current
 * user authorized a future dispatcher attempt; it never starts a Provider,
 * PTY, acceptance profile, or Worktree. A blocked intent is re-evaluated only
 * by an explicit POST, never by a background loop.
 */
export const DELEGATION_DISPATCH_STATES = [
  "queued_for_confirmation",
  "confirmed",
  "canceled",
  "blocked",
] as const;
export type DelegationDispatchState = (typeof DELEGATION_DISPATCH_STATES)[number];

export type DelegationDispatchCheckState = "pass" | "fail" | "unknown";

export interface DelegationDispatchCheck {
  /** Stable check ID; failed and unknown IDs also appear in `blockers`. */
  id: string;
  state: DelegationDispatchCheckState;
  detail: string | null;
}

export interface DelegationDispatchIntent {
  delegationId: string;
  revision: "delegation-dispatch-intent-v1";
  /** Persisted decision. GET never advances this value. */
  status: DelegationDispatchState;
  /** Fresh posture computed on read; blocked wins over pending confirmation. */
  currentState: DelegationDispatchState;
  requiresHumanConfirmation: true;
  /** Literal: no Gateway route dispatches from this intent. */
  dispatchAuthority: "none";
  automaticDispatch: false;
  /** Unknown outcomes are blocked and must not be replayed automatically. */
  automaticReplay: false;
  /** IDs of every check that is not `pass`, including `unknown` checks. */
  blockers: string[];
  /** Blockers stored by the last explicit transition or evaluation. */
  recordedBlockers: string[];
  unknownChecks: string[];
  checks: DelegationDispatchCheck[];
  confirmedAt: number | null;
  canceledAt: number | null;
  evaluatedAt: number;
  createdAt: number;
  updatedAt: number;
}

export const SESSION_OWNERSHIPS = [
  "hub-owned",
  "native-external",
  "linked-readonly",
  "unknown",
] as const;
export type SessionOwnership = (typeof SESSION_OWNERSHIPS)[number];

export const SESSION_LIVE_OWNERS = ["hub", "external"] as const;
export type SessionLiveOwner = (typeof SESSION_LIVE_OWNERS)[number] | null;

export const API_ERROR_CODES = [
  "unauthenticated",
  "forbidden",
  "validation_failed",
  "not_found",
  "conflict",
  "payload_too_large",
  "unsupported_media_type",
  "rate_limited",
  "upstream_failed",
  "internal_error",
  "invalid_operation_id",
  "idempotency_key_reused",
  "operation_in_progress",
  "operation_outcome_unknown",
  "acceptance_execution_blocked",
  "session_busy_external",
  "image_input_unsupported",
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiErrorResponse {
  error: string;
  code: ApiErrorCode;
  operationId?: string;
}

export type OperationState = "in_progress" | "completed" | "outcome_unknown";

export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function supportsIdempotency(method: string, pathname: string): boolean {
  const normalizedMethod = method.toUpperCase();
  const apiPath = pathname.replace(/^\/api(?=\/)/, "");
  if (
    !MUTATING_METHODS.has(normalizedMethod) ||
    !/^\/(?:users|agents|hosts|projects|workspaces|sessions|delegations)(?:\/|$)/.test(apiPath)
  ) {
    return false;
  }
  if (
    normalizedMethod === "POST" &&
    (
      apiPath === "/agents" ||
      /^\/hosts\/[^/]+\/services\/?$/.test(apiPath) ||
      /^\/hosts\/[^/]+\/probe\/?$/.test(apiPath) ||
      /^\/hosts\/[^/]+\/providers\/[^/]+\/probe\/?$/.test(apiPath) ||
      /^\/workspaces\/[^/]+\/verify\/?$/.test(apiPath) ||
      /^\/hosts\/[^/]+\/sessions\/[^/]+\/exec\/?$/.test(apiPath)
    )
  ) {
    return false;
  }
  return true;
}

export function apiErrorCodeForStatus(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return "validation_failed";
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 413:
      return "payload_too_large";
    case 415:
      return "unsupported_media_type";
    case 429:
      return "rate_limited";
    case 502:
    case 503:
    case 504:
      return "upstream_failed";
    default:
      return status >= 500 ? "internal_error" : "validation_failed";
  }
}
export type {
  AgySwarmBoardMessage,
  AgySwarmMember,
  AgySwarmMemberState,
  AgySwarmPlan,
  AgySwarmPlanStep,
  AgySwarmPlanStepStatus,
  AgySwarmSnapshot,
  AgySwarmSummary,
  AgySwarmUpdateEvent,
} from "./agySwarm/contracts.js";
