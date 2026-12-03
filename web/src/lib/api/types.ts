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
  ProjectImportConflict,
  ProjectImportResult,
  ProjectImportWorkspaceInput,
  SessionLiveOwner,
  SessionOwnership,
  Workspace,
  WorkspaceKind,
} from '../../../../server/src/contracts.js';
import { supportsIdempotency } from '../../../../server/src/contracts.js';
import type { RemoteEntryDescriptor } from '../../../../server/src/remoteEntry.js';
import type { DevicePairingDescriptor } from '../../../../server/src/devicePairing.js';
import type { PairingScopeEntry } from '../../../../server/src/deviceTranscript.js';
import type { DelegationRuntimeState } from '../../../../server/src/delegationRuntime.js';
import type { DelegationApplyPreflight } from '../../../../server/src/delegationApply.js';
export type { DelegationApplyPreflight } from '../../../../server/src/delegationApply.js';
import type {
  DelegationReview as ServerDelegationReview,
} from '../../../../server/src/contracts.js';
import type {
  DelegationReviewPlanRound,
  DelegationReviewRoundBlockedBy,
  DelegationReviewRoundState,
  DelegationReviewRoundsProjection,
  DelegationReviewSummaryStatus,
} from '../../../../server/src/delegationReviewRoundsContract.js';
export type {
  DelegationReviewPlanRound,
  DelegationReviewRoundBlockedBy,
  DelegationReviewRoundsProjection,
  DelegationReviewSummaryStatus,
};
import type {
  HostConfigFieldClass,
  HostConfigInventory,
  HostConfigInventoryField,
  HostConfigInventoryProviderProbe,
  HostConfigPathReference,
  HostConfigUnknownField,
} from '../../../../server/src/hostConfigInventory.js';
import type {
  HostProviderAuthGroup,
  HostProviderAuthMatrix,
  HostProviderAuthProvider,
  ProviderAuthRefreshResult,
  ProviderAuthRefreshSummary,
  ProviderAuthRefreshTarget,
} from '../../../../server/src/providerAuthMatrix.js';
import type { SessionUsage, ToolCallInfo } from '../../../../server/src/sessions.js';
export type { ToolCallInfo } from '../../../../server/src/sessions.js';
export type { SessionUsage } from '../../../../server/src/sessions.js';
export type {
  AcpAvailableCommand,
  AcpConfigOption,
  AcpUsage,
} from '../../../../server/src/providers/acp.js';
import type {
  SshConfigCandidate,
  SshConfigImportResult,
  SshConfigSkipped,
} from '../../../../server/src/sshConfigImport.js';
export type { Workspace, WorkspaceKind } from '../../../../server/src/contracts.js';
export type {
  ProjectImportConflict,
  ProjectImportResult,
  ProjectImportWorkspaceInput,
} from '../../../../server/src/contracts.js';
export type { PathMapping } from '../../../../server/src/contracts.js';
export type { ProviderId } from '../../../../server/src/contracts.js';
export type {
  ProviderLoginStatus,
  ProviderProbe,
  ProviderProbeErrorKind,
} from '../../../../server/src/contracts.js';
export type { RemoteEntryDescriptor } from '../../../../server/src/remoteEntry.js';
export type { DevicePairingDescriptor } from '../../../../server/src/devicePairing.js';
export type { PairingScopeEntry } from '../../../../server/src/deviceTranscript.js';
export type {
  HostConfigFieldClass,
  HostConfigInventory,
  HostConfigInventoryField,
  HostConfigInventoryProviderProbe,
  HostConfigPathReference,
  HostConfigUnknownField,
} from '../../../../server/src/hostConfigInventory.js';
export type {
  HostProviderAuthGroup,
  HostProviderAuthMatrix,
  HostProviderAuthProvider,
  ProviderAuthRefreshResult,
  ProviderAuthRefreshSummary,
  ProviderAuthRefreshTarget,
} from '../../../../server/src/providerAuthMatrix.js';
export type {
  SshConfigCandidate,
  SshConfigImportResult,
  SshConfigSkipped,
} from '../../../../server/src/sshConfigImport.js';
export type {
  ConversationArchiveAncestor,
  CapabilitySupport,
  NativeInputChannel,
  ProviderAvailability,
  ProviderCapability,
  ProviderCapabilityDescriptor,
} from '../../../../server/src/contracts.js';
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
} from '../../../../server/src/contracts.js';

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

export interface DevicePairingRequest {
  id: string; deviceId: string; displayLabel: string; keyFingerprint: string;
  requestedScope: PairingScopeEntry[]; submittedAt: number; expiresAt: number; status: string;
}
export interface DevicePairingRequestsResponse { requests: DevicePairingRequest[] }
export interface DeviceGrant {
  id: string; scopeType?: 'profile' | 'provider' | 'host'; scopeId?: string;
  scope?: PairingScopeEntry; createdAt?: number; revokedAt?: number | null;
}
export interface DeviceRecord {
  id: string; keyFingerprint: string; displayLabel?: string | null; status: string;
  createdAt?: number; revokedAt?: number | null; grants?: DeviceGrant[];
  key?: { alg: string; keyEpoch: number; createdAt: number; revokedAt: number | null };
}
export interface DeviceAuditEntry {
  id: string; action: string; result: string; at: number;
  deviceId?: string | null; requestId?: string | null; scope?: PairingScopeEntry[];
}
export interface DeviceRegistryResponse {
  devices: DeviceRecord[]; audit?: DeviceAuditEntry[]; auditLimit?: number;
}
export interface DeviceMutationResult {
  requestId?: string; deviceId?: string; status?: string; decidedAt?: number;
  revokedAt?: number; grantsRevoked?: number;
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
  /** AGY CLI used by the native `agy acp` adapter. `null` clears it. */
  agyBin?: string | null;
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
  lastErrorAt?: number | null;
  kind?:
    | 'disabled'
    | 'auth-required'
    | 'host-key'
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
  /** Bounded count of delegation plans bound to this session, when indexed. */
  delegationCount?: number;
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

export interface UserMemoryIndexEntryReference {
  id: string;
  workspaceId: string;
  projectId: string | null;
  projectName: string | null;
  hostId: string;
  hostName: string;
  workspaceCwd: string;
  branch: string | null;
  title: string;
  source: string;
  date: string;
  appliesTo: string;
  status: 'active' | 'stale';
  staleReason: string | null;
  line: number;
  reference: string;
}

export interface UserMemoryIndexWorkspaceReference {
  workspaceId: string;
  projectId: string | null;
  projectName: string | null;
  hostId: string;
  hostName: string;
  hostKind: HostKind | null;
  workspaceCwd: string;
  branch: string | null;
  status: 'ok' | 'empty' | 'error' | 'skipped';
  entryCount: number;
}

export interface UserMemoryIndexExcludedWorkspace {
  workspaceId: string;
  hostId: string;
  status: 'skipped';
  skipReason: string | null;
}

export interface UserMemoryIndexPreview {
  version: 'user-memory-index-v1';
  generatedFrom: {
    source: 'memory-cross-project-index-v1';
    computedAt: number;
    query: MemoryIndexQuery;
    workspaces: UserMemoryIndexWorkspaceReference[];
    excluded: UserMemoryIndexExcludedWorkspace[];
    totals: MemoryIndexResponse['totals'];
  };
  entries: UserMemoryIndexEntryReference[];
  markdown: string;
  hash: string;
  stats: {
    bytes: number;
    lines: number;
    entries: number;
    totalEntries: number;
    omittedEntries: number;
    workspaces: number;
    totalWorkspaces: number;
    truncated: boolean;
  };
  limits: { maxBytes: number; maxLines: number };
  boundaries: {
    userOnly: true;
    enabledHostsOnly: true;
    verifiedWorkspacesOnly: true;
    userHomeReads: false;
    arbitraryDirectoryTraversal: false;
    projectCheckoutWrites: false;
    documentBodyCopied: false;
    providerCalls: false;
  };
}

export interface UserMemoryIndexFileState {
  relativePath: string;
  present: boolean;
  state:
    | 'missing'
    | 'present'
    | 'symlink'
    | 'not_file'
    | 'too_large'
    | 'unreadable'
    | 'unsafe';
  hash: string;
  bytes: number | null;
}

export interface UserMemoryIndexResponse extends UserMemoryIndexPreview {
  readOnly: true;
  writeAuthority: 'none';
  automaticWrite: false;
  current: UserMemoryIndexFileState;
}

export interface UserMemoryIndexDiffIntent extends UserMemoryIndexPreview {
  document: {
    kind: 'user_memory_index';
    relativePath: 'MEMORY.md';
    scope: 'user';
    authority: 'index';
  };
  baseline: {
    state: UserMemoryIndexFileState['state'];
    hash: string;
    bytes: number | null;
  };
  baselineHash: string;
  apply: 'blocked';
  writeAuthority: 'none';
  automaticWrite: false;
  requiresHumanConfirmation: true;
  reason: 'memory_writes_require_human_confirmation';
  applyEndpoint: {
    method: 'POST';
    path: string;
    requiresConfirm: true;
    requiresBaselineHash: true;
  };
}

export interface UserMemoryIndexApplyInput {
  confirm: true;
  baselineHash: string;
  indexHash?: string;
}

export interface UserMemoryIndexApplyReceipt {
  version: 'user-memory-index-apply-v1';
  document: {
    kind: 'user_memory_index';
    relativePath: 'MEMORY.md';
    scope: 'user';
    authority: 'index';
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
    lineCount: number;
    replacedAt: number;
    archivedSnapshotId: string | null;
    historyCount: number;
  };
}

export interface UserMemoryIndexHistorySnapshot {
  id: string;
  hash: string;
  bytes: number;
  replacedAt: number;
  current: boolean;
}

export interface UserMemoryIndexHistoryResponse {
  version: 'user-memory-index-history-v1';
  readOnly: true;
  writeAuthority: 'none';
  automaticWrite: false;
  current: {
    present: boolean;
    state: UserMemoryIndexFileState['state'];
    hash: string;
    bytes: number | null;
  };
  snapshots: UserMemoryIndexHistorySnapshot[];
  limit: number;
  boundaries: {
    userOnly: true;
    bodiesExposed: false;
    absolutePathsExposed: false;
    arbitraryDirectoryTraversal: false;
  };
}

export interface UserMemoryIndexRollbackInput {
  confirm: true;
  snapshotId: string;
  baselineHash: string;
}

export interface UserMemoryIndexRollbackReceipt {
  version: 'user-memory-index-rollback-v1';
  document: {
    kind: 'user_memory_index';
    relativePath: string;
    scope: 'user';
    authority: 'index';
  };
  applied: true;
  confirmation: 'explicit_user_confirmation';
  writeAuthority: 'confirmed_user';
  automaticWrite: false;
  audit: {
    beforeHash: string;
    restoredHash: string;
    snapshotId: string;
    beforeBytes: number | null;
    restoredBytes: number;
    replacedAt: number;
    archivedSnapshotId: string | null;
    historyCount: number;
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

export interface MemoryEntryStaleIntent {
  revision: 'memory-entry-stale-intent-v1';
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: {
    kind: 'project_memory';
    relativePath: 'PROJECT_MEMORY.md';
    scope: 'workspace';
  };
  entry: {
    id: string;
    title: string;
    line: number;
    status: 'active' | 'stale';
    staleReason: string | null;
  };
  targetEntryId: string;
  patch: {
    entryId: string;
    title: string;
    line: number;
    operation: 'mark_stale';
    previousStatus: 'active' | 'stale';
    status: 'stale';
    previousStaleReason: string | null;
    staleReason: string | null;
    changed: boolean;
    changes: Array<{
      kind: 'added' | 'removed' | 'replaced';
      line: number | null;
      before: string | null;
      after: string | null;
    }>;
  };
  baseline: {
    state: 'present';
    hash: string;
    bytes: number;
  };
  baselineHash: string;
  baselineBytes: number;
  intentHash: string;
  proposedHash: string;
  proposedBytes: number;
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
    requiresConfirm: true;
    requiresBaselineHash: true;
    intentHashOptional: true;
  };
}

export interface MemoryEntryStaleApplyInput {
  confirm: true;
  baselineHash: string;
  intentHash?: string;
  reason?: string;
  line?: number;
}

export interface MemoryEntryStaleApplyReceipt {
  revision: 'memory-entry-stale-apply-v1';
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: {
    kind: 'project_memory';
    relativePath: 'PROJECT_MEMORY.md';
    scope: 'workspace';
  };
  entry: {
    id: string;
    title: string;
    line: number;
    status: 'stale';
    staleReason: string | null;
  };
  applied: boolean;
  unchanged: boolean;
  confirmation: 'explicit_user_confirmation';
  writeAuthority: 'confirmed_user';
  automaticWrite: false;
  reason: 'entry_marked_stale' | 'entry_already_stale';
  audit: {
    previouslyPresent: true;
    oldHash: string;
    newHash: string;
    oldBytes: number;
    newBytes: number;
    entryCount: number;
    diagnosticCount: number;
    changedLines: number;
    otherLinesPreserved: true;
    replacedAt: number | null;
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
  tool?: ToolCallInfo;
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

export interface CodexWorkerMeta {
  adapter: 'codex-exec-worker-v1';
  mode: 'semi-auto' | 'continuous';
  pid: number | null;
  exitCode: number | null;
  signal: string | null;
  tokensUsed: number | null;
  summaryTruncated: boolean;
  logBytes: { stdout: number; stderr: number; result: number };
  worktree?: {
    branch: string;
    baseBranch: string;
    baseCommit: string;
    changedFiles: string[];
    diffStat: string;
  } | null;
  writePolicy?: {
    permission: 'readonly' | 'workspace' | 'full';
    sandbox: 'workspace-write' | 'read-only';
    worktreeRequired: boolean;
    writable: boolean;
  } | null;
  readonlyFallback?: boolean;
  startedAt: number;
  endedAt: number | null;
}

export interface CodexWorkerWorktreeCleanup {
  cleanedAt: number;
  branch: string;
  removed: boolean;
}

export interface CodexWorkerCheckReceipt {
  check: 'typecheck' | 'unit';
  status:
    | 'passed'
    | 'failed'
    | 'timed_out'
    | 'dependencies_missing'
    | 'unsupported'
    | 'error';
  command: string;
  transport: 'local' | 'ssh';
  dependencySource: 'worktree' | 'source' | null;
  timeoutMs: number;
  exitCode: number | null;
  durationMs: number;
  executedAt: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  summary: string;
}

export type CodexWorkerChecks = Partial<
  Record<'typecheck' | 'unit', CodexWorkerCheckReceipt>
>;

export interface CodexWorkerRun {
  executionId: string;
  delegationId: string;
  state: string;
  revision: number;
  errorCode: string | null;
  error: string | null;
  startedAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
  worktreeCleanup: CodexWorkerWorktreeCleanup | null;
  checks: CodexWorkerChecks | null;
  result: {
    summary: string | null;
    changedFiles: string[];
    artifactRefs: string[];
    errorCode: string | null;
    error: string | null;
    collectedAt: number;
  } | null;
}

export interface CodexWorkerSnapshot {
  execution: CodexWorkerRun;
  worker: CodexWorkerMeta | null;
}

export interface CodexWorkerLog {
  stream: 'stdout' | 'stderr' | 'result';
  offset: number;
  bytes: number;
  size: number;
  truncated: boolean;
  text: string;
}

export interface CodexWorkerDiff {
  version: 'worker-diff-v1';
  transport: 'local' | 'ssh';
  branch: string;
  baseBranch: string;
  baseCommit: string;
  patch: string;
  stat: string;
  changedFiles: string[];
  bytes: number;
  truncated: boolean;
}

export interface CodexWorkerReview {
  revision: 'worker-review-snapshot-v1';
  id: string;
  delegationId: string;
  executionId: string;
  state: 'draft' | 'confirmed' | 'abandoned' | 'candidate_created';
  snapshotHash: string;
  treeHash: string;
  sourceBranch: string;
  sourceHead: string;
  workerBranch: string;
  workerBaseCommit: string;
  workerHead: string;
  candidateBranch: string | null;
  candidateCommit: string | null;
  createdAt: number;
  confirmedAt: number | null;
  abandonedAt: number | null;
  candidateAt: number | null;
  error: string | null;
}

export interface WorkerSupervisorStatus {
  enabled: boolean;
  paused: boolean;
  startedAt: number | null;
  maxWorkers: number | null;
  maxRuns: number | null;
  runsStarted: number;
  maxTokens: number | null;
  maxWallMs: number | null;
  spentTokens: number;
  activeWorkers: number;
  lastError: string | null;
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
  usage?: SessionUsage | null;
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

export type DelegationRoundStatus = DelegationReviewRoundState;

export interface DelegationReviewRoundItem {
  index: number;
  status: DelegationRoundStatus;
  planIds: string[];
  blockedBy: Array<string | DelegationReviewRoundBlockedBy>;
}

/**
 * Read-only round frontier for a bounded plan review. The older contract only
 * exposes `limit`, `completed` and `execution`; newer servers may add `current`
 * and the per-frontier `items` list.
 */
export interface DelegationReviewRounds {
  limit: number;
  completed: number;
  current?: number | null;
  items?: DelegationReviewRoundItem[];
  execution?: string;
}

/** Main-Agent aggregation summary returned with the review projection. */
export interface DelegationReviewSummary {
  status: DelegationReviewSummaryStatus;
  text?: string | null;
  changedFiles?: string[] | string | null;
  tests?: string | string[] | null;
  failureReason?: string | null;
}

export type DelegationReview = Omit<ServerDelegationReview, 'rounds' | 'roundProjection'> & {
  rounds: DelegationReviewRounds;
  summary?: DelegationReviewSummary;
  roundProjection?: DelegationReviewRoundsProjection;
};

export interface DelegationReviewsResponse {
  reviews: DelegationReview[];
}

/**
 * Records a review-only delegation plan. The target Workspace must already
 * have a verified root mapping on the target Host.
 */
export interface CreateDelegationInput {
  sourceAgentId: string;
  /** Optional main conversation binding for summary reinjection and cost attribution. */
  sourceHostId?: string;
  sourceSessionId?: string;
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

export interface DelegationApplyPreflightResponse {
  preflight: DelegationApplyPreflight;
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
