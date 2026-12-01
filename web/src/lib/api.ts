import type {
  ApiErrorCode,
  ConversationArchiveAncestor,
  ConversationForkKind,
  ConversationForkOrigin,
  DelegationCleanup,
  DelegationDiffReceipt,
  DelegationDispatchCheck,
  DelegationDispatchIntent,
  DelegationExecution,
  DelegationExecutionState,
  DelegationPermission,
  DelegationPlan,
  DelegationQueueEntry,
  DelegationQueueProjection,
  DelegationQueueState,
  DelegationState,
  Project,
  ProviderCapabilityDescriptor,
  PathMapping,
  ProviderId,
  ProviderLoginStatus,
  ProviderProbe,
  SessionLiveOwner,
  SessionOwnership,
  Workspace,
  WorkspaceKind,
} from '../../../server/src/contracts.js';
import { supportsIdempotency } from '../../../server/src/contracts.js';
import type { RemoteEntryDescriptor } from '../../../server/src/remoteEntry.js';
import type { DevicePairingDescriptor } from '../../../server/src/devicePairing.js';
import type { DelegationRuntimeState } from '../../../server/src/delegationRuntime.js';
import type {
  HostConfigFieldClass,
  HostConfigInventory,
  HostConfigInventoryField,
  HostConfigInventoryProviderProbe,
  HostConfigPathReference,
  HostConfigUnknownField,
} from '../../../server/src/hostConfigInventory.js';
export type { Workspace, WorkspaceKind } from '../../../server/src/contracts.js';
export type { PathMapping } from '../../../server/src/contracts.js';
export type { ProviderId } from '../../../server/src/contracts.js';
export type { ProviderLoginStatus, ProviderProbe } from '../../../server/src/contracts.js';
export type { RemoteEntryDescriptor } from '../../../server/src/remoteEntry.js';
export type { DevicePairingDescriptor } from '../../../server/src/devicePairing.js';
export type {
  HostConfigFieldClass,
  HostConfigInventory,
  HostConfigInventoryField,
  HostConfigInventoryProviderProbe,
  HostConfigPathReference,
  HostConfigUnknownField,
} from '../../../server/src/hostConfigInventory.js';
export type {
  ConversationArchiveAncestor,
  CapabilitySupport,
  NativeInputChannel,
  ProviderAvailability,
  ProviderCapability,
  ProviderCapabilityDescriptor,
} from '../../../server/src/contracts.js';
export type {
  DelegationCleanup,
  DelegationDiffReceipt,
  DelegationDispatchCheck,
  DelegationDispatchIntent,
  DelegationExecution,
  DelegationExecutionState,
  DelegationPermission,
  DelegationPlan,
  DelegationQueueEntry,
  DelegationQueueProjection,
  DelegationQueueState,
  DelegationState,
} from '../../../server/src/contracts.js';

export interface HostProviderCapability extends ProviderCapabilityDescriptor {
  hostId: string;
}

export interface ProviderCapabilitiesResponse {
  providers: HostProviderCapability[];
}

export type UserRole = 'admin' | 'user' | string;

export interface User {
  id: string;
  username: string;
  role: UserRole;
  createdAt?: number;
}

export interface MeResponse {
  user: User;
}

export interface SetupStatus {
  required: boolean;
}

export interface UsersResponse {
  users: User[];
}

export type HostKind = 'local' | 'ssh' | 'ws' | 'agent';

/**
 * How Gateway reaches a Codex app-server on an SSH Host. This is a Host
 * startup setting only; it does not grant browser WebSocket/HMR access.
 */
export type CodexSshTransport = 'proxy' | 'managed-websocket';

export interface HostInput {
  name: string;
  kind: HostKind;
  sshTarget?: string;
  /** `null` clears a stored value on update instead of leaving it untouched. */
  sshPort?: number | null;
  sshKeyPath?: string | null;
  sshKnownHostsPath?: string | null;
  codexSshTransport?: CodexSshTransport | null;
  wsUrl?: string;
  codexHome?: string;
  codexBin?: string;
  /** Local Claude CLI used by the Claude terminal and metadata scan. `null` clears it. */
  claudeBin?: string | null;
  claudeHome?: string;
  proxySocket?: string;
  enabled?: boolean;
}

export type HostStatus = 'unknown' | 'online' | 'offline' | 'auth-required' | 'disabled';

export interface Host extends HostInput {
  id: string;
  /** Monotonic Hosts.updated_at: changes whenever the stored config changes. */
  configRevision?: number;
  status: HostStatus;
  lastSeenAt: number | null;
  lastAttemptAt?: number | null;
  lastErrorAt?: number | null;
  errorKind?: string | null;
  error: string | null;
  serverVersion: string | null;
  providers?: ProviderId[];
}

export interface HostsResponse {
  hosts: Host[];
}

export interface HostHistoryEvent {
  id: string;
  hostId: string;
  hostName: string;
  hostKind: HostKind | 'unknown';
  status: 'online' | 'offline' | 'auth-required';
  previousStatus: HostStatus | 'unknown' | null;
  errorKind: string | null;
  error: string | null;
  at: number;
}

export interface HostEventsResponse {
  events: HostHistoryEvent[];
  generatedAt: number;
}

export interface SessionFailure {
  id: string;
  hostId: string;
  hostName: string;
  hostKind: HostKind | 'unknown';
  threadId: string;
  threadTitle: string | null;
  turnId: string;
  status: 'failed';
  errorCode: string | null;
  error: string | null;
  at: number;
}

export interface SessionFailuresResponse {
  failures: SessionFailure[];
  generatedAt: number;
}

export interface SessionActivity {
  id: string;
  hostId: string;
  hostName: string;
  hostKind: HostKind | 'unknown';
  threadId: string;
  threadTitle: string | null;
  turnId: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted' | 'canceled' | 'outcome_unknown';
  startedAt: number | null;
  endedAt: number | null;
  at: number;
}

export interface SessionActivityResponse {
  running: SessionActivity[];
  runningCount: number;
  completions: SessionActivity[];
  generatedAt: number;
}

export interface RequestsResponse {
  requests: PendingRequest[];
  connected: boolean;
  hostStatus: HostStatus;
  inventory?: RequestInventory;
}

export interface RequestInventoryItem {
  id: string;
  method: string;
  category: string;
  threadId: string | null;
  at: number | null;
}

export interface RequestInventory {
  total: number;
  byCategory: Record<string, number>;
  byMethod: Record<string, number>;
  items: RequestInventoryItem[];
}

export interface HostResponse {
  host: Host;
}

export interface ProbeResult {
  ok: boolean;
  detail: string;
  codexVersion?: string;
  latencyMs?: number;
  disabled?: boolean;
  code?: string;
  kind?:
    | 'disabled'
    | 'auth-required'
    | 'unreachable'
    | 'timeout'
    | 'cli-missing'
    | 'protocol-error'
    | 'internal';
}

export interface HostTelemetry {
  status: 'fresh' | 'stale' | 'unsupported' | 'offline' | 'error';
  sampledAt: number | null;
  expiresAt: number | null;
  cpuPercent: number | null;
  load1: number | null;
  cpuCount: number | null;
  memory: {
    usedBytes: number;
    totalBytes: number;
    percent: number;
  } | null;
  disk: {
    mount: string;
    usedBytes: number;
    totalBytes: number;
    percent: number;
  } | null;
  gpu: null;
  error: string | null;
}

export interface HostTelemetryResponse {
  telemetry: HostTelemetry;
}

export interface HostRecommendation {
  hostId: string;
  name: string;
  kind: 'local' | 'ssh' | 'agent';
  status: HostStatus;
  rank: number;
  score: number | null;
  reasons: string[];
  signals: {
    cpuPercent: number | null;
    memoryPercent: number | null;
    diskPercent: number | null;
  };
  telemetry: {
    status: HostTelemetry['status'];
    fresh: boolean;
    sampledAt: number | null;
    expiresAt: number | null;
    ageMs: number | null;
  };
}

export interface HostRecommendationExclusion {
  hostId: string;
  name: string;
  kind: HostKind;
  status: HostStatus;
  code: 'disabled' | 'unsupported' | 'stale' | 'offline' | 'error';
  detail: string;
  telemetry: HostRecommendation['telemetry'] | null;
}

export interface HostRecommendationsResponse {
  generatedAt: number;
  recommendations: HostRecommendation[];
  excluded: HostRecommendationExclusion[];
}

export type SessionStatus = 'running' | 'waiting' | 'idle' | 'error' | 'unknown';

export interface SessionSummary {
  id: string;
  title: string;
  cwd: string | null;
  nativeProjectId: string | null;
  /** @deprecated Provider-native project ID; use nativeProjectId. */
  projectId: string | null;
  source: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  status: SessionStatus;
  model: string | null;
  reasoningEffort: string | null;
  preview: string | null;
  liveOwner: SessionLiveOwner;
  ownership: SessionOwnership;
  rolloutPath?: string | null;
  lastTurnStatus?: string | null;
  provider?: ProviderId;
  nativeId?: string;
  hostId?: string;
  hostName?: string;
  identityKey?: string;
  workspaceId?: string | null;
  logicalProjectId?: string | null;
  unread?: boolean;
  archived?: boolean;
  /**
   * Ancestor conversations whose archive cascades to this session. A non-empty
   * list means this session cannot be restored on its own.
   */
  archivedBy?: ConversationArchiveAncestor[];
  /** A stored archive link exists but could not be parsed into an identity. */
  archivedByUnresolved?: boolean;
  internal?: boolean;
  conversationId?: string;
  forkOrigin?: ConversationForkOrigin | null;
}

export interface ConversationForkRecord {
  id: string;
  sourceConversationId: string;
  sourceProviderId: ProviderId;
  sourceProviderInstanceId: string | null;
  sourceHostId: string;
  sourceNativeId: string;
  sourceTitle: string;
  targetProviderId: ProviderId;
  targetProviderInstanceId: string | null;
  targetHostId: string;
  targetWorkspaceId: string | null;
  kind: ConversationForkKind;
  state: 'creating' | 'ready' | 'failed';
  targetConversationId: string | null;
  targetNativeId: string | null;
  transferredContent: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ForkPreview {
  kind: ConversationForkKind;
  sourceConversationId: string;
  sourceProviderId: ProviderId;
  sourceHostId: string;
  sourceNativeId: string;
  sourceTitle: string;
  targetProviderId: ProviderId;
  targetHostId: string;
  targetWorkspaceId: string | null;
  targetWorkspaceRoot: string | null;
  content: string | null;
  contextHash: string | null;
  includedMessages: number;
  omittedItems: number;
  omittedMessages: number;
}

export interface ForkRequestInput {
  source: {
    providerId: ProviderId;
    hostId: string;
    nativeId: string;
  };
  target: {
    providerId: ProviderId;
    hostId: string;
    workspaceId?: string | null;
  };
  turns?: number;
}

export interface AgyConversation extends SessionSummary {
  provider: 'agy';
  conversationId: string;
  workspace: string | null;
  numSteps: number;
  internal: boolean;
  archived: boolean;
  dbBytes: number;
}

export interface ProjectInfo {
  id: string;
  name: string;
  roots: string[];
}

export interface LogicalProject extends Project {
  workspaces: Workspace[];
}

export interface WorkspaceInput {
  projectId?: string | null;
  hostId: string;
  cwd: string;
  branch?: string | null;
  kind?: WorkspaceKind;
  parentWorkspaceId?: string | null;
}

export interface MemoryDocumentSummary {
  kind: 'rules' | 'project_memory';
  relativePath: string;
  status: 'present' | 'missing' | 'unsupported' | 'error';
  bytes: number | null;
  truncated: boolean;
  entryCount: number | null;
  error: string | null;
}

export interface MemoryScopeResponse {
  revision: 'memory-scope-v1';
  readOnly: true;
  writeAuthority: 'none';
  automaticWrite: false;
  scope: {
    workspaceId: string;
    projectId: string | null;
    hostId: string;
    root: string;
    pathAuthority: 'verified_workspace';
  };
  index: {
    revision: 'memory-index-v1';
    documents: MemoryDocumentSummary[];
    entries: Array<{
      id: string;
      title: string;
      source: string;
      date: string;
      appliesTo: string;
      status: 'active' | 'stale';
      staleReason: string | null;
      line: number;
    }>;
    diagnostics: Array<{ line: number; message: string }>;
    boundaries: {
      crossProjectReads: false;
      crossHostReads: false;
      userHomeReads: false;
      fileWrites: false;
      providerCalls: false;
    };
  };
}

export interface MemoryDiffLine {
  kind: 'context' | 'added' | 'removed';
  text: string;
}

export interface MemoryIndexQuery {
  projectId: string | null;
  hostId: string | null;
  provider: string | null;
  q: string | null;
  limit: number;
}

export interface MemoryIndexEntry {
  id: string;
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  hostName: string;
  workspaceCwd: string;
  title: string;
  source: string;
  date: string;
  appliesTo: string;
  status: 'active' | 'stale';
  staleReason: string | null;
  summary: string;
  line: number;
}

export interface MemoryIndexSource {
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  hostName: string;
  hostKind: HostKind | null;
  hostProviders: string[];
  workspaceCwd: string;
  branch: string | null;
  status: 'ok' | 'empty' | 'error' | 'skipped';
  skipReason: string | null;
  skipDetail: string | null;
  errorCode: string | null;
  error: string | null;
  document: {
    status: 'present' | 'missing' | 'error';
    bytes: number | null;
    truncated: boolean;
    entryCount: number;
    diagnosticCount: number;
  } | null;
  entryCount: number;
  truncated: boolean;
}

export interface MemoryIndexResponse {
  revision: 'memory-cross-project-index-v1';
  readOnly: true;
  writeAuthority: 'none';
  automaticWrite: false;
  computedAt: number;
  query: MemoryIndexQuery;
  limits: {
    maxWorkspaces: number;
    maxEntriesPerWorkspace: number;
    maxEntries: number;
    maxSummaryChars: number;
    maxKeywordChars: number;
    maxIdChars: number;
    maxProviderChars: number;
    maxDocumentBytes: number;
  };
  boundaries: {
    userOnly: true;
    enabledHostsOnly: true;
    verifiedWorkspacesOnly: true;
    userHomeReads: false;
    arbitraryDirectoryTraversal: false;
    documentFullText: false;
    fileWrites: false;
    providerCalls: false;
  };
  sources: MemoryIndexSource[];
  entries: MemoryIndexEntry[];
  totals: {
    workspacesPlanned: number;
    workspacesScanned: number;
    skipped: number;
    errors: number;
    entriesMatched: number;
    entriesReturned: number;
    truncated: boolean;
  };
}

export interface MemoryDiffIntent {
  revision: 'memory-diff-intent-v1';
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: {
    kind: 'rules' | 'project_memory';
    relativePath: string;
    scope: 'workspace';
  };
  currentReadable: boolean;
  currentBytes: number | null;
  proposedBytes: number;
  baseline: {
    state: 'present' | 'missing' | 'truncated' | 'unreadable';
    hash: string | null;
  };
  proposedHash: string;
  diff: {
    revision: 'memory-diff-v1';
    changed: boolean;
    beforeBytes: number;
    afterBytes: number;
    truncated: boolean;
    lines: MemoryDiffLine[];
  };
  apply: 'blocked';
  writeAuthority: 'none';
  automaticWrite: false;
  requiresHumanConfirmation: true;
  reason: 'memory_writes_require_human_confirmation';
  applyEndpoint: {
    method: 'POST';
    path: string;
    requiresBaselineHash: true;
  };
}

export interface MemoryApplyInput {
  document: 'PROJECT_MEMORY.md';
  content: string;
  baselineHash: string;
}

export interface MemoryApplyReceipt {
  revision: 'memory-apply-v1';
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: {
    kind: 'project_memory';
    relativePath: 'PROJECT_MEMORY.md';
    scope: 'workspace';
  };
  applied: true;
  confirmation: 'explicit_user_confirmation';
  writeAuthority: 'confirmed_user';
  automaticWrite: false;
  audit: {
    previouslyPresent: boolean;
    oldHash: string | null;
    newHash: string;
    oldBytes: number | null;
    newBytes: number;
    entryCount: number;
    diagnosticCount: number;
    replacedAt: number;
  };
}

export interface ModelInfo {
  id: string;
  displayName: string;
  description: string | null;
  isDefault: boolean;
  defaultReasoningEffort: string | null;
  supportedReasoningEfforts: string[];
}

export type NewSessionPermission = 'default' | 'readonly' | 'workspace' | 'full';

export interface NewSessionInput {
  provider: ProviderId;
  workspaceId?: string | null;
  model?: string | null;
  permission?: NewSessionPermission;
}

export interface NewSessionResult {
  provider: 'codex' | 'agy';
  sessionId: string;
  session: SessionSummary;
}

export interface MediaRef {
  kind: 'image' | 'video' | 'file' | 'audio';
  url: string;
  media?: string;
  /** Verified Workspace that authorized a scoped Host path reference. */
  workspaceId?: string | null;
  path?: string;
  mime?: string;
  name?: string;
  bytes?: number;
}

export interface Item {
  id: string;
  type: string;
  text?: string;
  images?: MediaRef[];
  videos?: MediaRef[];
  media?: MediaRef[];
  raw?: unknown;
}

export interface Turn {
  id: string;
  status: string;
  startedAt: number | null;
  completedAt: number | null;
  items: Item[];
}

export interface SessionsResponse {
  sessions: SessionSummary[];
  nextCursor: string | null;
}

export interface SessionIndexResponse extends SessionsResponse {
  warnings: Array<{ hostId: string; provider: ProviderId; message: string }>;
}

export interface MentionHit {
  id: string;
  title: string;
  provider: ProviderId;
  hostId: string;
  hostName: string | null;
  nativeId: string;
  identityKey: string;
  workspaceId: string | null;
  logicalProjectId: string | null;
  cwd: string | null;
  status: SessionStatus;
  updatedAt: number | null;
  archived: boolean;
}

export interface MentionIndexResponse {
  mentions: MentionHit[];
  warnings: Array<{ hostId: string; provider: ProviderId; message: string }>;
}

export interface MentionTextItem {
  turnId: string;
  itemId: string;
  type: 'userMessage' | 'agentMessage';
  text: string;
}

export interface MentionCitation {
  snapshotId: string;
  readOnly: true;
  snapshotState: 'live' | 'frozen';
  capturedAt: number;
  frozenAt: number | null;
  identity: {
    providerId: ProviderId;
    hostId: string;
    nativeId: string;
  };
  identityKey: string;
  source: {
    providerId: ProviderId;
    hostId: string;
    nativeId: string;
    href: string;
  };
  summary: {
    title: string;
    preview: string | null;
    workspaceId: string | null;
    updatedAt: number | null;
    status: string;
  };
  turns: Array<{
    id: string;
    status: string;
    startedAt: number | null;
    completedAt: number | null;
  }>;
  items: MentionTextItem[];
  text: string;
  truncated: boolean;
  omittedItemIds: string[];
}

export interface MentionResolveInput {
  provider: ProviderId;
  hostId: string;
  nativeId: string;
  identityKey?: string;
  turns?: number;
  itemIds?: string[];
}

export interface SessionStateInput {
  provider: ProviderId;
  hostId: string;
  nativeId: string;
  identityKey?: string;
  archived?: boolean;
  readThroughAt?: number;
}

export interface SessionResponse {
  session: SessionSummary;
  turns: Turn[];
  nextCursor: string | null;
  warning?: string | null;
}

export interface SendMessageInput {
  text: string;
  images?: MediaRef[];
  mode?: 'auto' | 'queue' | 'steer';
  model?: string;
  effort?: string;
  permission?: 'default' | 'readonly' | 'workspace' | 'full';
  context?: {
    citationSnapshotIds: string[];
  };
}

export interface SendMessageResult {
  ok: boolean;
  mode: string;
  turnId?: string;
  queued?: boolean;
}

export interface FileHit {
  path: string;
  root: string;
  name: string;
}

export interface AgentInfo {
  id: string;
  name: string;
  online: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  hosts: number;
}

/**
 * A persisted delegation plan plus its single optional execution record.
 *
 * The execution payload is the same read-only object returned by
 * GET /api/delegations/:id/execution; it never includes the operation token.
 */
export interface DelegationPlanRecord extends DelegationPlan {
  execution: DelegationExecution | null;
}

export interface DelegationsResponse {
  delegations: DelegationPlanRecord[];
}

export interface DelegationResponse {
  delegation: DelegationPlanRecord;
}

/**
 * Records a review-only delegation plan. The target Workspace must already
 * have a verified root mapping on the target Host.
 */
export interface CreateDelegationInput {
  sourceAgentId: string;
  target: {
    providerId: ProviderId;
    hostId: string;
    workspaceId: string;
  };
  taskPrompt: string;
  permission: DelegationPermission;
  acceptanceProfiles?: string[];
  acceptanceCommands?: string[];
  timeoutSeconds?: number;
  dependsOn?: string[];
}

export interface DelegationExecutionResponse {
  execution: DelegationExecution;
}

export interface DelegationRuntimeExecution {
  executionId: string;
  delegationId: string;
  providerId: ProviderId;
  hostId: string;
  workspaceId: string;
  state: DelegationRuntimeState;
  revision: number;
  cancelEpoch: number;
  nativeRunId: string | null;
  adapterVersion: string | null;
  result: {
    summary: string | null;
    changedFiles: string[];
    artifactRefs: string[];
    errorCode: string | null;
    error: string | null;
    collectedAt: number;
  } | null;
  errorCode: string | null;
  error: string | null;
  startedAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DelegationRuntimeResponse {
  execution: DelegationRuntimeExecution | null;
}

export interface DelegationQueueResponse {
  queue: DelegationQueueProjection;
}

export interface DelegationScheduleEntry {
  delegationId: string;
  decision: 'admitted' | 'deferred';
  reason: string;
  ownerAgentId: string;
  ownerAgentName: string;
  targetHostId: string;
  targetWorkspaceId: string;
  conflictGroup: string | null;
  owner: string | null;
  timeoutSeconds: number;
  createdAt: number;
  expiresAt: number;
  acceptanceProfiles: Array<{ id: string; version: string | null; status: 'recorded' | 'unsupported' }>;
  acceptanceExecution: 'blocked';
  execution: 'not_started';
}

export interface DelegationScheduleResponse {
  revision: string;
  computedAt: number;
  policy: {
    model: string;
    reasoning: string;
    deepseek: 'forbidden';
    execution: 'projection_only';
  };
  admission: {
    limits: {
      maxParallel: number;
      maxPerHost: number;
      maxPerWorkspace: number;
    };
  };
  tasks: DelegationScheduleEntry[];
}

export interface DelegationScheduleIntentPreparationResponse {
  revision: 'subagent-scheduler-v1';
  selected: string[];
  admitted: string[];
  created: Array<{
    delegationId: string;
    status: DelegationDispatchIntent['status'];
    blockers: string[];
    confirmedAt: number | null;
    canceledAt: number | null;
    createdAt: number;
    updatedAt: number;
  }>;
  deferred: Array<{ delegationId: string; reason: string }>;
}

/**
 * Read-only posture for one persisted dispatch intent. `currentState` is
 * recomputed by the server on every read; it is not a dispatch command.
 */
export interface DelegationDispatchIntentResponse {
  intent: DelegationDispatchIntent;
}

export interface DelegationScheduleIntentConfirmationResponse {
  revision: 'subagent-scheduler-v1';
  dispatchAuthority: 'none';
  intents: Array<{
    delegationId: string;
    status: DelegationDispatchIntent['status'];
    confirmedAt: number | null;
    canceledAt: number | null;
  }>;
}

export interface ExecResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  cwd: string;
  durationMs: number;
}

export interface ServiceInfo {
  id: string;
  hostLabel?: string;
  token?: string;
  hostId: string;
  port: number;
  label: string;
  url: string;
  publicUrl?: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface ApprovalEvent {
  approvalId: string;
  kind: string;
  params: unknown;
}

export interface PendingRequest {
  id: number | string;
  method: string;
  params: unknown;
  at?: number;
}

export type ApprovalDecision =
  | 'approved'
  | 'approved_for_session'
  | 'denied'
  | 'abort';

export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode | null;
  readonly operationId: string | null;
  readonly payload: Record<string, unknown> | null;

  constructor(
    status: number,
    message: string,
    code: ApiErrorCode | null = null,
    operationId: string | null = null,
    payload: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.operationId = operationId;
    this.payload = payload;
  }
}

export interface HubClientOptions {
  baseUrl?: string;
  fetcher?: typeof fetch;
  credentials?: RequestCredentials;
}

export interface HubClient {
  readonly baseUrl: string;
  url(path: string): string;
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

export function createHubClient(options: HubClientOptions = {}): HubClient {
  const baseUrl = (options.baseUrl ?? '/api').replace(/\/+$/, '');
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const credentials = options.credentials ?? 'same-origin';
  const url = (path: string) => `${baseUrl}/${path.replace(/^\/+/, '')}`;

  return {
    baseUrl,
    url,
    fetch(path, init) {
      return fetcher(url(path), {
        credentials,
        ...init,
      });
    },
  };
}

let activeHubClient = createHubClient();
let csrfToken: string | null = null;

export function configureHubClient(client: HubClient): void {
  activeHubClient = client;
  csrfToken = null;
}

export function fetchHubStream(path: string, init?: RequestInit): Promise<Response> {
  return activeHubClient.fetch(path, init);
}

async function request<T>(path: string, init?: RequestInit, retried = false): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  headers.set('Accept', 'application/json');
  if (csrfToken && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    headers.set('X-CSRF-Token', csrfToken);
  }
  if (
    supportsIdempotency(method, path) &&
    !headers.has('Idempotency-Key')
  ) {
    headers.set('Idempotency-Key', globalThis.crypto.randomUUID());
  }
  const response = await activeHubClient.fetch(path, {
    ...init,
    headers,
  });

  if (!response.ok) {
    const error = await parseApiError(response);
    if (
      method !== 'GET' &&
      method !== 'HEAD' &&
      method !== 'OPTIONS' &&
      response.status === 403 &&
      error.code === ('csrf_token_invalid' as ApiErrorCode) &&
      !retried
    ) {
      await fetchCsrfToken();
      return request<T>(path, init, true);
    }
    throw error;
  }

  const text = await response.text();
  if (!text) {
    return {} as T;
  }
  return JSON.parse(text) as T;
}

async function parseApiError(response: Response): Promise<ApiError> {
  let detail = response.statusText || `HTTP ${response.status}`;
  let code: ApiErrorCode | null = null;
  let operationId: string | null = null;
  let payload: Record<string, unknown> | null = null;
  try {
    const body = await response.json() as {
      code?: ApiErrorCode;
      error?: unknown;
      message?: unknown;
      operationId?: unknown;
    };
    payload = body as Record<string, unknown>;
    const candidate = body.error ?? body.message;
    if (typeof candidate === 'string' && candidate.trim()) detail = candidate;
    code = body.code ?? null;
    operationId = typeof body.operationId === 'string' ? body.operationId : null;
  } catch {
    // Non-JSON error bodies keep the status text.
  }
  return new ApiError(response.status, detail, code, operationId, payload);
}

async function fetchCsrfToken(): Promise<void> {
  const response = await activeHubClient.fetch('/auth/csrf');
  if (!response.ok) throw await parseApiError(response);
  const body = await response.json() as { token?: unknown; csrfToken?: unknown };
  const token = typeof body.token === 'string'
    ? body.token
    : typeof body.csrfToken === 'string' ? body.csrfToken : null;
  if (!token) throw new ApiError(response.status, 'CSRF token response was invalid');
  csrfToken = token;
}

function jsonBody(value: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  };
}

export function streamPath(hostId: string, sessionId: string): string {
  return `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/stream`;
}

export function codexTerminalSocketUrl(
  hostId: string,
  sessionId: string,
  terminalId: string,
): string {
  const path =
    `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/terminal/socket` +
    `?terminalId=${encodeURIComponent(terminalId)}`;
  const url = new URL(activeHubClient.url(path), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

export function agyStreamPath(hostId: string, conversationId: string): string {
  return `/hosts/${encodeURIComponent(hostId)}/agy/conversations/${encodeURIComponent(conversationId)}/stream`;
}

export function mediaUrlOf(hostId: string, media: string): string {
  return activeHubClient.url(
    `/hosts/${encodeURIComponent(hostId)}/media?${new URLSearchParams({ media })}`,
  );
}

function messageAttachments(images: MediaRef[] | undefined): unknown[] {
  if (!images) return [];
  return images.map((image) =>
    image.media
      ? { type: 'localImage', media: image.media }
      : image.path
      ? {
          type: 'localImage',
          path: image.path,
          workspaceId: image.workspaceId ?? undefined,
        }
      : { type: 'image', url: image.url },
  );
}

export const api = {
  async me(): Promise<MeResponse> {
    return request<MeResponse>('/me');
  },

  async remoteEntry(): Promise<RemoteEntryDescriptor> {
    return request<RemoteEntryDescriptor>('/auth/remote-entry');
  },

  async devicePairing(): Promise<DevicePairingDescriptor> {
    return request<DevicePairingDescriptor>('/auth/device-pairing');
  },

  async createDevicePairingIntent(): Promise<DevicePairingDescriptor> {
    return request<DevicePairingDescriptor>('/auth/device-pairing', { method: 'POST' });
  },

  async setupStatus(): Promise<SetupStatus> {
    return request<SetupStatus>('/auth/setup-status');
  },

  async setup(username: string, password: string): Promise<MeResponse> {
    return request<MeResponse>('/auth/setup', jsonBody({ username, password }));
  },

  async login(username: string, password: string): Promise<MeResponse> {
    return request<MeResponse>('/auth/login', jsonBody({ username, password }));
  },

  async logout(): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>('/auth/logout', { method: 'POST' });
  },

  async users(): Promise<UsersResponse> {
    return request<UsersResponse>('/users');
  },

  async agents(): Promise<{ agents: AgentInfo[] }> {
    return request<{ agents: AgentInfo[] }>('/agents');
  },

  async delegations(): Promise<DelegationsResponse> {
    return request<DelegationsResponse>('/delegations');
  },

  async createDelegation(input: CreateDelegationInput): Promise<DelegationResponse> {
    return request<DelegationResponse>('/delegations', jsonBody(input));
  },

  async delegation(id: string): Promise<DelegationResponse> {
    return request<DelegationResponse>(`/delegations/${encodeURIComponent(id)}`);
  },

  async delegationExecution(id: string): Promise<DelegationExecutionResponse> {
    return request<DelegationExecutionResponse>(
      `/delegations/${encodeURIComponent(id)}/execution`,
    );
  },

  async delegationRuntime(id: string): Promise<DelegationRuntimeResponse> {
    return request<DelegationRuntimeResponse>(
      `/delegations/${encodeURIComponent(id)}/runtime`,
    );
  },

  async delegationQueue(): Promise<DelegationQueueResponse> {
    return request<DelegationQueueResponse>('/delegations/queue');
  },

  async delegationSchedule(options: {
    maxParallel?: number;
    maxPerHost?: number;
    maxPerWorkspace?: number;
  } = {}): Promise<DelegationScheduleResponse> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined) params.set(key, String(value));
    }
    const suffix = params.toString() ? `?${params.toString()}` : '';
    return request<DelegationScheduleResponse>(`/delegations/schedule${suffix}`);
  },

  async prepareDelegationScheduleIntents(
    delegationIds: string[],
    limits: { maxParallel?: number; maxPerHost?: number; maxPerWorkspace?: number } = {},
  ): Promise<DelegationScheduleIntentPreparationResponse> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(limits)) {
      if (value !== undefined) params.set(key, String(value));
    }
    const suffix = params.toString() ? `?${params.toString()}` : '';
    return request<DelegationScheduleIntentPreparationResponse>(
      `/delegations/schedule/dispatch-intents${suffix}`,
      jsonBody({ delegationIds }),
    );
  },

  async confirmDelegationScheduleIntents(
    delegationIds: string[],
  ): Promise<DelegationScheduleIntentConfirmationResponse> {
    return request<DelegationScheduleIntentConfirmationResponse>(
      '/delegations/schedule/dispatch-intents/confirm',
      jsonBody({ delegationIds }),
    );
  },

  async delegationDispatchIntent(id: string): Promise<DelegationDispatchIntentResponse> {
    return request<DelegationDispatchIntentResponse>(
      `/delegations/${encodeURIComponent(id)}/dispatch-intent`,
    );
  },

  /** Records a pending intent; it never starts a delegation or contacts a Provider. */
  async createDelegationDispatchIntent(
    id: string,
  ): Promise<DelegationDispatchIntentResponse> {
    return request<DelegationDispatchIntentResponse>(
      `/delegations/${encodeURIComponent(id)}/dispatch-intent`,
      jsonBody({}),
    );
  },

  /** Records the human decision; it still never starts a delegation. */
  async confirmDelegationDispatchIntent(
    id: string,
  ): Promise<DelegationDispatchIntentResponse> {
    return request<DelegationDispatchIntentResponse>(
      `/delegations/${encodeURIComponent(id)}/dispatch-intent/confirm`,
      jsonBody({}),
    );
  },

  async cancelDelegationDispatchIntent(
    id: string,
  ): Promise<DelegationDispatchIntentResponse> {
    return request<DelegationDispatchIntentResponse>(
      `/delegations/${encodeURIComponent(id)}/dispatch-intent/cancel`,
      jsonBody({}),
    );
  },

  async createAgent(name: string): Promise<{ agent: { id: string; name: string }; token: string }> {
    return request<{ agent: { id: string; name: string }; token: string }>(
      '/agents',
      jsonBody({ name }),
    );
  },

  async deleteAgent(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async createUser(username: string, password: string, role?: string): Promise<{ user: User }> {
    return request<{ user: User }>('/users', jsonBody({ username, password, role }));
  },

  async deleteUser(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async setUserPassword(id: string, password: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/users/${encodeURIComponent(id)}/password`,
      jsonBody({ password }),
    );
  },

  async hosts(): Promise<HostsResponse> {
    return request<HostsResponse>('/hosts');
  },

  async ensureLocalHost(): Promise<{ host: Host; created: boolean; restored: boolean }> {
    return request<{ host: Host; created: boolean; restored: boolean }>('/hosts/local-default', {
      method: 'POST',
    });
  },

  async hostEvents(limit = 50): Promise<HostEventsResponse> {
    return request<HostEventsResponse>(`/hosts/events?limit=${limit}`);
  },

  async sessionFailures(limit = 50): Promise<SessionFailuresResponse> {
    return request<SessionFailuresResponse>(`/sessions/failures?limit=${limit}`);
  },

  async sessionActivity(limit = 50): Promise<SessionActivityResponse> {
    return request<SessionActivityResponse>(`/sessions/activity?limit=${limit}`);
  },

  async providerCapabilities(hostId?: string): Promise<ProviderCapabilitiesResponse> {
    const query = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    return request<ProviderCapabilitiesResponse>(`/providers${query}`);
  },

  async createHost(input: HostInput): Promise<HostResponse> {
    return request<HostResponse>('/hosts', jsonBody(input));
  },

  async updateHost(id: string, input: Partial<HostInput>): Promise<HostResponse> {
    return request<HostResponse>(`/hosts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  },

  async deleteHost(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/hosts/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async probeHost(id: string): Promise<ProbeResult> {
    return request<ProbeResult>(
      `/hosts/${encodeURIComponent(id)}/probe`,
      { method: 'POST' },
    );
  },

  async probeProvider(
    hostId: string,
    provider: ProviderId,
    options: { force?: boolean } = {},
  ): Promise<ProviderProbe> {
    return request<ProviderProbe>(
      `/hosts/${encodeURIComponent(hostId)}/providers/${encodeURIComponent(provider)}/probe`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: options.force ?? true }),
      },
    );
  },

  async hostTelemetry(id: string): Promise<HostTelemetryResponse> {
    return request<HostTelemetryResponse>(
      `/hosts/${encodeURIComponent(id)}/telemetry`,
    );
  },

  async hostConfigInventory(
    id: string,
    options: { validate?: boolean } = {},
  ): Promise<HostConfigInventory> {
    const query = options.validate ? '?validate=1' : '';
    return request<HostConfigInventory>(
      `/hosts/${encodeURIComponent(id)}/config/inventory${query}`,
    );
  },

  async hostRecommendations(): Promise<HostRecommendationsResponse> {
    return request<HostRecommendationsResponse>('/hosts/recommendation');
  },

  async services(hostId: string): Promise<{ services: ServiceInfo[] }> {
    return request<{ services: ServiceInfo[] }>(
      `/hosts/${encodeURIComponent(hostId)}/services`,
    );
  },

  async createService(hostId: string, port: number, label?: string): Promise<{ service: ServiceInfo }> {
    return request<{ service: ServiceInfo }>(
      `/hosts/${encodeURIComponent(hostId)}/services`,
      jsonBody({ port, label }),
    );
  },

  async deleteService(hostId: string, serviceId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/services/${encodeURIComponent(serviceId)}`,
      { method: 'DELETE' },
    );
  },

  async sessions(
    hostId: string,
    options: { limit?: number; cursor?: string | null; search?: string; live?: boolean },
  ): Promise<SessionsResponse> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    if (options.cursor) query.set('cursor', options.cursor);
    if (options.search?.trim()) query.set('search', options.search.trim());
    if (options.live) query.set('live', '1');
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return request<SessionsResponse>(
      `/hosts/${encodeURIComponent(hostId)}/sessions${suffix}`,
    );
  },

  async indexedSessions(options: {
    host?: string;
    project?: string;
    provider?: ProviderId;
    status?: SessionStatus;
    search?: string;
    archived?: '0' | '1' | 'all';
    limit?: number;
  } = {}): Promise<SessionIndexResponse> {
    const query = new URLSearchParams();
    if (options.host) query.set('host', options.host);
    if (options.project) query.set('project', options.project);
    if (options.provider) query.set('provider', options.provider);
    if (options.status) query.set('status', options.status);
    if (options.search?.trim()) query.set('q', options.search.trim());
    if (options.archived) query.set('archived', options.archived);
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return request<SessionIndexResponse>(`/sessions${suffix}`);
  },

  async mentionIndex(options: {
    host?: string;
    project?: string;
    provider?: ProviderId;
    status?: SessionStatus;
    search?: string;
    archived?: '0' | '1' | 'all';
    limit?: number;
  } = {}): Promise<MentionIndexResponse> {
    const query = new URLSearchParams();
    if (options.host) query.set('host', options.host);
    if (options.project) query.set('project', options.project);
    if (options.provider) query.set('provider', options.provider);
    if (options.status) query.set('status', options.status);
    if (options.search?.trim()) query.set('q', options.search.trim());
    if (options.archived) query.set('archived', options.archived);
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return request<MentionIndexResponse>(`/sessions/mentions${suffix}`);
  },

  async resolveMention(input: MentionResolveInput): Promise<{ citation: MentionCitation }> {
    return request('/sessions/mentions/resolve', {
      method: 'POST',
      ...jsonBody(input),
    });
  },

  async updateSessionState(input: SessionStateInput): Promise<{
    archived: boolean;
    archivedBy: ConversationArchiveAncestor[];
    archivedByUnresolved: boolean;
    lastReadAt: number;
    identityKey: string;
  }> {
    return request('/sessions/state', {
      method: 'PATCH',
      ...jsonBody(input),
    });
  },

  async agyConversations(
    hostId: string,
    options: { search?: string; refresh?: boolean } = {},
  ): Promise<{ conversations: AgyConversation[]; warning?: string | null }> {
    const query = new URLSearchParams();
    if (options.search?.trim()) query.set('search', options.search.trim());
    if (options.refresh) query.set('refresh', '1');
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return request<{ conversations: AgyConversation[]; warning?: string | null }>(
      `/hosts/${encodeURIComponent(hostId)}/agy/conversations${suffix}`,
    );
  },

  async agySession(
    hostId: string,
    sessionId: string,
  ): Promise<{ session: SessionSummary; turns: Turn[]; provider: 'agy' }> {
    return request<{ session: SessionSummary; turns: Turn[]; provider: 'agy' }>(
      `/hosts/${encodeURIComponent(hostId)}/agy/conversations/${encodeURIComponent(sessionId)}`,
    );
  },

  async agySend(
    hostId: string,
    sessionId: string,
    text: string,
  ): Promise<{ ok: boolean; mode: string }> {
    return request<{ ok: boolean; mode: string }>(
      `/hosts/${encodeURIComponent(hostId)}/agy/conversations/${encodeURIComponent(sessionId)}/messages`,
      jsonBody({ text }),
    );
  },

  async agyInterrupt(hostId: string, sessionId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/agy/conversations/${encodeURIComponent(sessionId)}/interrupt`,
      { method: 'POST' },
    );
  },

  async session(
    hostId: string,
    sessionId: string,
    options: { turns?: number } = {},
  ): Promise<SessionResponse> {
    const query = new URLSearchParams();
    if (options.turns !== undefined) query.set('turns', String(options.turns));
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return request<SessionResponse>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}${suffix}`,
    );
  },

  async projects(hostId: string): Promise<{ projects: ProjectInfo[] }> {
    return request<{ projects: ProjectInfo[] }>(
      `/hosts/${encodeURIComponent(hostId)}/projects`,
    );
  },

  async logicalProjects(): Promise<{ projects: LogicalProject[] }> {
    return request<{ projects: LogicalProject[] }>('/projects');
  },

  async workspaces(): Promise<{ workspaces: Workspace[] }> {
    return request<{ workspaces: Workspace[] }>('/workspaces');
  },

  async workspaceMemory(id: string): Promise<MemoryScopeResponse> {
    return request<MemoryScopeResponse>(`/workspaces/${encodeURIComponent(id)}/memory`);
  },

  async memoryIndex(
    query: { projectId?: string; hostId?: string; provider?: string; q?: string; limit?: number },
  ): Promise<MemoryIndexResponse> {
    const params: string[] = [];
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      params.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    const suffix = params.length > 0 ? `?${params.join('&')}` : '';
    return request<MemoryIndexResponse>(`/memory/index${suffix}`);
  },

  async workspaceMemoryDiffIntent(
    id: string,
    document: 'PROJECT_MEMORY.md',
    content: string,
  ): Promise<MemoryDiffIntent> {
    try {
      return await request<MemoryDiffIntent>(
        `/workspaces/${encodeURIComponent(id)}/memory/diff-intent`,
        jsonBody({ document, content }),
      );
    } catch (cause) {
      if (
        cause instanceof ApiError &&
        cause.status === 409 &&
        String(cause.code) === 'memory_write_blocked'
      ) {
        const intent = cause.payload?.intent as MemoryDiffIntent | undefined;
        if (intent) return intent;
      }
      throw cause;
    }
  },

  async workspaceMemoryApply(id: string, input: MemoryApplyInput): Promise<MemoryApplyReceipt> {
    return request<MemoryApplyReceipt>(
      `/workspaces/${encodeURIComponent(id)}/memory/apply`,
      jsonBody(input),
    );
  },

  async createProject(name: string): Promise<{ project: Project }> {
    return request<{ project: Project }>('/projects', jsonBody({ name }));
  },

  async updateProject(id: string, name: string): Promise<{ project: Project }> {
    return request<{ project: Project }>(`/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  },

  async deleteProject(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async createWorkspace(input: WorkspaceInput): Promise<{ workspace: Workspace }> {
    return request<{ workspace: Workspace }>('/workspaces', jsonBody(input));
  },

  async updateWorkspace(
    id: string,
    input: Partial<Pick<Workspace, 'projectId' | 'branch' | 'kind' | 'parentWorkspaceId'>>,
  ): Promise<{ workspace: Workspace }> {
    return request<{ workspace: Workspace }>(`/workspaces/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  },

  async verifyWorkspace(id: string): Promise<{
    workspace: Workspace;
    verification: PathMapping;
  }> {
    return request<{ workspace: Workspace; verification: PathMapping }>(
      `/workspaces/${encodeURIComponent(id)}/verify`,
      { method: 'POST' },
    );
  },

  async deleteWorkspace(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/workspaces/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async files(hostId: string, sessionId: string, query: string): Promise<{ files: FileHit[] }> {
    const suffix = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
    return request<{ files: FileHit[] }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/files${suffix}`,
    );
  },

  async fileText(
    hostId: string,
    media: string,
  ): Promise<{ text: string; bytes: number; name?: string; mime?: string }> {
    return request<{ text: string; bytes: number; name?: string; mime?: string }>(
      `/hosts/${encodeURIComponent(hostId)}/file?${new URLSearchParams({ media })}`,
    );
  },

  async mountMedia(
    hostId: string,
    path: string,
    cwd?: string | null,
    workspaceId?: string | null,
  ): Promise<MediaRef> {
    return request<MediaRef>(`/hosts/${encodeURIComponent(hostId)}/media/ref`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, cwd, workspaceId }),
    });
  },

  async legacyFileText(
    hostId: string,
    path: string,
    cwd?: string | null,
  ): Promise<{ text: string; bytes: number }> {
    const query = new URLSearchParams({ path, legacy: '1' });
    if (cwd) query.set('cwd', cwd);
    return request<{ text: string; bytes: number }>(
      `/hosts/${encodeURIComponent(hostId)}/file?${query.toString()}`,
    );
  },

  async exec(
    hostId: string,
    sessionId: string,
    command: string,
    cwd?: string | null,
  ): Promise<ExecResult> {
    return request<ExecResult>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/exec`,
      jsonBody({ command, cwd }),
    );
  },

  async startCodexTerminal(
    hostId: string,
    sessionId: string,
  ): Promise<{ terminalId: string; cwd: string; running: boolean }> {
    return request<{ terminalId: string; cwd: string; running: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/terminal`,
      jsonBody({}),
    );
  },

  async stopCodexTerminal(hostId: string, sessionId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/terminal`,
      { method: 'DELETE' },
    );
  },

  async startClaudeTerminal(
    hostId: string,
    sessionId: string,
  ): Promise<{ terminalId: string; cwd: string; running: boolean }> {
    return request<{ terminalId: string; cwd: string; running: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/terminal`,
      jsonBody({}),
    );
  },

  async stopClaudeTerminal(hostId: string, sessionId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/terminal`,
      { method: 'DELETE' },
    );
  },

  async reconcileCodexInput(
    hostId: string,
    sessionId: string,
    operationId: string,
  ): Promise<{ ok: boolean; state: 'ready' }> {
    return request<{ ok: boolean; state: 'ready' }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/input-control/reconcile`,
      jsonBody({ operationId, confirmPossibleDelivery: true }),
    );
  },

  async models(hostId: string): Promise<{ models: ModelInfo[]; warning?: string | null }> {
    return request<{ models: ModelInfo[]; warning?: string | null }>(
      `/hosts/${encodeURIComponent(hostId)}/models`,
    );
  },

  async createSession(hostId: string, input: NewSessionInput): Promise<NewSessionResult> {
    return request<NewSessionResult>(
      `/hosts/${encodeURIComponent(hostId)}/sessions`,
      jsonBody(input),
    );
  },

  async forkPreview(input: ForkRequestInput): Promise<{ preview: ForkPreview }> {
    const query = new URLSearchParams({
      sourceProviderId: input.source.providerId,
      sourceHostId: input.source.hostId,
      sourceNativeId: input.source.nativeId,
      targetProviderId: input.target.providerId,
      targetHostId: input.target.hostId,
      turns: String(input.turns ?? 6),
    });
    if (input.target.workspaceId) query.set('targetWorkspaceId', input.target.workspaceId);
    return request<{ preview: ForkPreview }>(`/sessions/forks/preview?${query.toString()}`);
  },

  async createConversationFork(
    input: ForkRequestInput & { previewHash?: string | null },
  ): Promise<{ fork: ConversationForkRecord; session: SessionSummary }> {
    return request<{ fork: ConversationForkRecord; session: SessionSummary }>(
      '/sessions/forks',
      jsonBody({
        source: input.source,
        target: input.target,
        turns: input.turns ?? 6,
        previewHash: input.previewHash ?? null,
      }),
    );
  },

  async conversationFork(id: string): Promise<{ fork: ConversationForkRecord }> {
    return request<{ fork: ConversationForkRecord }>(
      `/sessions/forks/${encodeURIComponent(id)}`,
    );
  },

  async sendMessage(
    hostId: string,
    sessionId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult> {
    return request<SendMessageResult>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/messages`,
      jsonBody({
        text: input.text,
        mode: input.mode ?? 'auto',
        attachments: messageAttachments(input.images),
        model: input.model,
        effort: input.effort,
        permission: input.permission,
      }),
    );
  },

  async interrupt(
    hostId: string,
    sessionId: string,
    turnId?: string,
  ): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/interrupt`,
      jsonBody({ turnId }),
    );
  },

  async decideApproval(
    hostId: string,
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
      jsonBody({ decision }),
    );
  },

  async requests(hostId: string): Promise<RequestsResponse> {
    return request<RequestsResponse>(
      `/hosts/${encodeURIComponent(hostId)}/requests`,
    );
  },

  async uploadMedia(hostId: string, file: File, retried = false): Promise<MediaRef> {
    const body = new FormData();
    body.set('file', file);
    const response = await activeHubClient.fetch(
      `/hosts/${encodeURIComponent(hostId)}/media`,
      {
        method: 'POST',
        body,
        headers: csrfToken ? { 'X-CSRF-Token': csrfToken } : undefined,
      },
    );
    if (!response.ok) {
      const error = await parseApiError(response);
      if (
        !retried &&
        response.status === 403 &&
        error.code === ('csrf_token_invalid' as ApiErrorCode)
      ) {
        await fetchCsrfToken();
        return this.uploadMedia(hostId, file, true);
      }
      throw error;
    }
    return await response.json() as MediaRef;
  },
};
