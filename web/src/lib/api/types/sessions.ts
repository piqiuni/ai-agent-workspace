import type {
  ConversationArchiveAncestor,
  ConversationForkOrigin,
  ProviderId,
  SessionLiveOwner,
  SessionOwnership,
} from '../../../../../server/src/contracts.js';
import type { SessionUsage } from '../../../../../server/src/sessions.js';
import type { SessionExternalActivityEvidence } from '../../../../../server/src/sessions/ownershipEvidence.js';
import type { ToolCallInfo } from '../../../../../server/src/sessions.js';
import type { AgySwarmSummary } from './contracts';
import type { HostKind } from './hosts';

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
  customTitle?: string | null;
  originalTitle?: string | null;
  markedUnread?: boolean;
  pinned?: boolean;
  tags?: string[];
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
  /** Delegations currently queued, dispatching, running, or cancel requested. */
  activeDelegationCount?: number;
  internal?: boolean;
  conversationId?: string;
  originSource?: 'paseo' | null;
  paseoAgentId?: string | null;
  paseoProvider?: string | null;
  externalBusy?: boolean;
  externalActivity?: SessionExternalActivityEvidence | null;
  canDirectResume?: boolean;
  waitingCount?: number;
  heartbeatAt?: number | null;
  heartbeatActive?: boolean;
  staleSubagentsCleared?: number;
  turnCount?: number;
  forkOrigin?: ConversationForkOrigin | null;
  swarmSummary?: AgySwarmSummary | null;
  turnLinkGroupId?: string | null;
  linkedProviders?: ProviderId[];
  ephemeral?: boolean;
  promotedWorkspaceId?: string | null;
  promotedProjectId?: string | null;
  sideChat?: {
    id: string;
    parentConversationId: string;
    forkKind: 'native' | 'context';
    storage: 'ephemeral' | 'persistent';
    requestedStorage: 'ephemeral' | 'persistent';
    storageDowngraded: boolean;
    status: 'creating' | 'ready' | 'failed' | 'closed';
    permission: 'readonly' | 'workspace-write';
  } | null;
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
  durationMs?: number | null;
  outputDurationMs?: number | null;
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheHitRate?: number | null;
  outputTokens?: number | null;
  tokensPerSecond?: number | null;
  items: Item[];
}

export interface SessionsResponse {
  sessions: SessionSummary[];
  nextCursor: string | null;
}

export interface SessionIndexResponse extends SessionsResponse {
  total?: number;
  warnings: Array<{ hostId: string; provider: ProviderId; message: string }>;
}

export type NamingPresetId =
  | 'concise-intent'
  | 'category-topic'
  | 'workspace-topic'
  | 'date-topic'
  | 'custom';

export interface NamingPresetMeta {
  id: NamingPresetId;
  template: string;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}

export interface ConversationNamingRule {
  enabled: boolean;
  preset: NamingPresetId;
  template: string;
  customPrompt: string;
  referenceActiveSessions: boolean;
  preserveManualTitle: boolean;
  maxLength: number;
  modelEndpointId?: string | null;
  modelId?: string | null;
}

export interface ConversationNamingSettings {
  app: ConversationNamingRule;
  projects: Record<string, ConversationNamingRule>;
}

export interface AutoNamePreviewResponse {
  title: string;
  ruleSource: 'app' | 'project';
  preset: NamingPresetId;
  matchedType: string;
  referencedActiveTitles: string[];
  deduplicated: boolean;
}

export interface AutoNameApplyResponse {
  applied: boolean;
  title: string | null;
  reason: string;
  ruleSource: 'app' | 'project';
  preset: NamingPresetId;
  matchedType: string | null;
  referencedActiveTitles: string[];
  deduplicated: boolean;
}

export interface SessionDeepSearchResult {
  session: SessionSummary;
  score: number;
  matchedFields: string[];
  snippet: string | null;
}

export interface SessionDeepSearchResponse {
  results: SessionDeepSearchResult[];
  total: number;
  scannedContent: number;
  warnings: Array<{ hostId: string; provider: ProviderId; message: string }>;
}

export interface SessionStateInput {
  provider: ProviderId;
  hostId: string;
  nativeId: string;
  identityKey?: string;
  archived?: boolean;
  readThroughAt?: number;
  customTitle?: string | null;
  originalTitle?: string | null;
  markedUnread?: boolean;
  pinned?: boolean;
  tags?: string[];
}

export interface SessionResponse {
  session: SessionSummary;
  turns: Turn[];
  nextCursor: string | null;
  hasOlder?: boolean;
  warning?: string | null;
  usage?: SessionUsage | null;
}

export interface WorkspaceMentionInput {
  path: string;
  kind: 'file' | 'dir';
}

export interface SendMessageInput {
  text: string;
  images?: MediaRef[];
  mode?: 'auto' | 'queue' | 'steer';
  model?: string;
  effort?: string;
  permission?: 'default' | 'readonly' | 'workspace' | 'full';
  context?: {
    citationSnapshotIds?: string[];
    workspaceMentions?: WorkspaceMentionInput[];
    projectSelection?: { projectId: string; selectionId: string };
  };
}

export interface SendMessageResult {
  ok: boolean;
  mode: string;
  turnId?: string;
  queued?: boolean;
}

export type NewSessionPermission = 'default' | 'readonly' | 'workspace' | 'full';
export type AgyMode = 'accept-edits' | 'auto' | 'plan';

export interface AgySendOptions {
  model?: string;
  effort?: string;
  mode?: AgyMode;
  cwd?: string | null;
  images?: MediaRef[];
  context?: SendMessageInput['context'];
}

export interface NewSessionInput {
  provider: ProviderId;
  profileId?: string | null;
  workspaceId?: string | null;
  cwd?: string | null;
  model?: string | null;
  effort?: string | null;
  mode?: AgyMode | null;
  permission?: NewSessionPermission;
}

export interface NewSessionResult {
  provider: ProviderId;
  sessionId: string;
  session: SessionSummary;
}

export interface FileHit {
  path: string;
  root: string;
  name: string;
  kind?: 'file' | 'dir';
}

export interface HostFileEntry {
  name: string;
  path: string;
  kind: 'dir' | 'file' | 'symlink';
  size: number | null;
  mtimeMs: number | null;
}

export interface HostDirectoryListing {
  path: string;
  parentPath: string | null;
  homePath: string | null;
  entries: HostFileEntry[];
  truncated: boolean;
}
