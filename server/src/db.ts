import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  ConversationFork,
  ConversationForkKind,
  ConversationForkState,
  DelegationAcceptanceProfileId,
  DelegationCleanupState,
  DelegationDispatchState,
  DelegationExecutionState,
  DelegationQueueExecutionStatus,
  DelegationPermission,
  DelegationPlan,
  DelegationReviewState,
  DelegationState,
  HostCaseSensitivity,
  HostPathErrorCode,
  HostPlatform,
  PathMapping,
  PathMappingState,
  ProviderId,
} from "./contracts.js";
import {
  DELEGATION_RUNTIME_STATES,
  assertUsableProviderRuntimeCapabilities,
  canTransitionRuntime,
  DelegationRuntimeError,
  type DelegationRuntimeInsert,
  type DelegationRuntimeResult,
  type DelegationRuntimeRun,
  type DelegationRuntimeState,
  type DelegationRuntimeTransition,
  type ProviderRuntimeCapabilityEvidenceV1,
  parseProviderRuntimeCapabilityEvidence,
  PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS,
} from "./delegationRuntime.js";
import {
  DEFAULT_DELEGATION_ADMISSION_LIMITS,
  DelegationAdmissionError,
} from "./delegationAdmission.js";
import { ensureDataDir, env } from "./env.js";

export type Role = "admin" | "member";

export interface User {
  id: string;
  username: string;
  role: Role;
  createdAt: number;
}

export interface HostConfig {
  name: string;
  kind: "local" | "ssh" | "ws" | "agent";
  /** Adapter-reported semantics, not browser-writable HostInput; omitted means unknown. */
  platform?: HostPlatform;
  caseSensitivity?: HostCaseSensitivity;
  homePath?: string;
  sshTarget?: string;
  sshPort?: number;
  sshKeyPath?: string;
  sshKnownHostsPath?: string;
  codexSshTransport?: "proxy" | "managed-websocket";
  wsUrl?: string;
  codexHome?: string;
  codexBin?: string;
  claudeBin?: string;
  agyBin?: string;
  claudeHome?: string;
  proxySocket?: string;
  agentId?: string;
  agentAlias?: string;
  providers?: string[];
  enabled?: boolean;
}

export interface HostRow {
  id: string;
  userId: string;
  config: HostConfig;
  createdAt: number;
  updatedAt: number;
}

ensureDataDir();

export const db = new DatabaseSync(path.join(env.dataDir, "hub.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS hosts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  config TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS provider_runtime_capabilities (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, host_id, provider_id)
);
CREATE TABLE IF NOT EXISTS host_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('online', 'offline', 'auth-required')),
  previous_status TEXT,
  error_kind TEXT,
  error TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_host_events_user_host
  ON host_events(user_id, host_id, at);
CREATE TABLE IF NOT EXISTS turn_failures (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('failed')),
  error_code TEXT,
  error TEXT,
  at INTEGER NOT NULL,
  UNIQUE (user_id, host_id, thread_id, turn_id)
);
CREATE INDEX IF NOT EXISTS idx_turn_failures_user_host
  ON turn_failures(user_id, host_id, at);
CREATE TABLE IF NOT EXISTS turn_activity (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('running', 'completed', 'failed', 'interrupted', 'canceled', 'outcome_unknown')
  ),
  started_at INTEGER,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, host_id, thread_id, turn_id)
);
CREATE INDEX IF NOT EXISTS idx_turn_activity_user_host
  ON turn_activity(user_id, host_id, updated_at);
CREATE TABLE IF NOT EXISTS login_attempts (
  username TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  port INTEGER NOT NULL,
  label TEXT NOT NULL,
  host_label TEXT NOT NULL UNIQUE,
  token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS operations (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'unknown')),
  response_status INTEGER,
  response_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, operation_id)
);
CREATE INDEX IF NOT EXISTS idx_operations_updated_at ON operations(updated_at);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id, created_at);
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  cwd TEXT NOT NULL,
  branch TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('checkout', 'worktree')),
  parent_workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (host_id, cwd)
);
CREATE INDEX IF NOT EXISTS idx_workspaces_user_project
  ON workspaces(user_id, project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_workspaces_host
  ON workspaces(user_id, host_id);
CREATE TABLE IF NOT EXISTS path_mappings (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  local_root TEXT,
  host_root TEXT,
  state TEXT NOT NULL CHECK (state IN ('unverified', 'verified', 'failed')),
  platform TEXT NOT NULL CHECK (platform IN ('win32', 'posix', 'unknown')),
  case_sensitivity TEXT NOT NULL
    CHECK (case_sensitivity IN ('sensitive', 'insensitive', 'unknown')),
  home_path TEXT,
  verified_at INTEGER,
  error_code TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_path_mappings_user_host
  ON path_mappings(user_id, host_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_path_mappings_workspace
  ON path_mappings(user_id, workspace_id)
  WHERE workspace_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS conversation_state (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  host_id TEXT NOT NULL,
  native_id TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  last_read_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, conversation_id)
);
CREATE INDEX IF NOT EXISTS idx_conversation_state_user_host
  ON conversation_state(user_id, host_id);
CREATE TABLE IF NOT EXISTS codex_input_ownership (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'structured' CHECK (channel IN ('structured', 'pty')),
  state TEXT NOT NULL DEFAULT 'ready'
    CHECK (state IN ('ready', 'reserved', 'dispatching', 'switching', 'outcome_unknown')),
  operation_id TEXT,
  owner_epoch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, host_id, thread_id)
);
CREATE TABLE IF NOT EXISTS conversation_forks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_conversation_id TEXT NOT NULL,
  source_provider TEXT NOT NULL,
  source_provider_instance_id TEXT,
  source_host_id TEXT NOT NULL,
  source_native_id TEXT NOT NULL,
  source_title TEXT NOT NULL,
  target_provider TEXT NOT NULL,
  target_provider_instance_id TEXT,
  target_host_id TEXT NOT NULL,
  target_workspace_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('native', 'context')),
  state TEXT NOT NULL CHECK (state IN ('creating', 'ready', 'failed')),
  target_conversation_id TEXT,
  target_native_id TEXT,
  transferred_content TEXT,
  context_hash TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversation_forks_source
  ON conversation_forks(user_id, source_conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_conversation_forks_target
  ON conversation_forks(user_id, target_conversation_id);
CREATE TABLE IF NOT EXISTS delegations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  target_provider TEXT NOT NULL,
  target_host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  target_workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  target_workspace_root TEXT NOT NULL,
  task_prompt TEXT NOT NULL DEFAULT '',
  permission TEXT NOT NULL CHECK (permission IN ('readonly', 'workspace', 'full')),
  acceptance_commands TEXT NOT NULL,
  acceptance_profiles TEXT NOT NULL DEFAULT '[]',
  depends_on TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('planned', 'canceled', 'expired')),
  timeout_seconds INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  canceled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delegations_user_status
  ON delegations(user_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_delegations_target
  ON delegations(user_id, target_host_id, target_workspace_id);
CREATE TABLE IF NOT EXISTS delegation_runs (
  delegation_id TEXT PRIMARY KEY REFERENCES delegations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  executor TEXT NOT NULL CHECK (executor IN ('fixture')),
  status TEXT NOT NULL
    CHECK (status IN ('queued', 'running', 'failed', 'canceled', 'completed_with_diff')),
  permission TEXT NOT NULL CHECK (permission IN ('readonly', 'workspace', 'full')),
  operation_token_hash TEXT NOT NULL,
  operation_token_expires_at INTEGER NOT NULL,
  base_branch TEXT,
  base_commit TEXT,
  branch TEXT,
  worktree_path TEXT,
  diff_patch TEXT,
  diff_patch_truncated INTEGER NOT NULL DEFAULT 0,
  diff_stat TEXT,
  changed_files TEXT,
  error_code TEXT,
  error TEXT,
  cleanup_status TEXT NOT NULL DEFAULT 'not_requested'
    CHECK (cleanup_status IN ('not_requested', 'cleaned', 'partial', 'failed')),
  cleanup_requested_at INTEGER,
  cleanup_completed_at INTEGER,
  cleanup_worktree_removed INTEGER NOT NULL DEFAULT 0,
  cleanup_branch_removed INTEGER NOT NULL DEFAULT 0,
  cleanup_error TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delegation_runs_status
  ON delegation_runs(user_id, status, created_at);
CREATE TABLE IF NOT EXISTS delegation_runtime_runs (
  execution_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delegation_id TEXT NOT NULL UNIQUE REFERENCES delegations(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  state TEXT NOT NULL
    CHECK (state IN ('queued', 'dispatching', 'running', 'cancel_requested',
                     'succeeded', 'failed', 'canceled', 'outcome_unknown')),
  revision INTEGER NOT NULL DEFAULT 0,
  cancel_epoch INTEGER NOT NULL DEFAULT 0,
  native_run_id TEXT,
  adapter_version TEXT,
  capability_evidence_json TEXT,
  result_json TEXT,
  error_code TEXT,
  error TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delegation_runtime_runs_user_state
  ON delegation_runtime_runs(user_id, state, created_at);
CREATE TABLE IF NOT EXISTS delegation_reviews (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  aggregation_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  aggregation_agent_name TEXT,
  max_rounds INTEGER NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('pending_confirmation', 'confirmed', 'canceled')),
  plan_ids TEXT NOT NULL,
  confirmed_at INTEGER,
  canceled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delegation_reviews_user_status
  ON delegation_reviews(user_id, status, created_at);
CREATE TABLE IF NOT EXISTS delegation_dispatch_intents (
  delegation_id TEXT PRIMARY KEY REFERENCES delegations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL
    CHECK (status IN ('queued_for_confirmation', 'confirmed', 'canceled', 'blocked')),
  blockers TEXT NOT NULL DEFAULT '[]',
  confirmed_at INTEGER,
  canceled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delegation_dispatch_intents_user_status
  ON delegation_dispatch_intents(user_id, status, created_at);
CREATE TABLE IF NOT EXISTS conversation_archive_links (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ancestor_conversation_id TEXT NOT NULL,
  descendant_conversation_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, ancestor_conversation_id, descendant_conversation_id),
  CHECK (ancestor_conversation_id <> descendant_conversation_id)
);
CREATE INDEX IF NOT EXISTS idx_conversation_archive_links_descendant
  ON conversation_archive_links(user_id, descendant_conversation_id);
CREATE TABLE IF NOT EXISTS media_refs (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  scope TEXT NOT NULL DEFAULT 'upload',
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  cwd TEXT,
  kind TEXT NOT NULL,
  mime TEXT,
  name TEXT,
  size INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (user_id, host_id, path)
);
CREATE INDEX IF NOT EXISTS idx_media_refs_user_host
  ON media_refs(user_id, host_id);
`);

const delegationRuntimeColumns = new Set(
  (db.prepare("PRAGMA table_info(delegation_runtime_runs)").all() as Array<{ name: string }>)
    .map((column) => column.name),
);
if (!delegationRuntimeColumns.has("capability_evidence_json")) {
  db.exec("ALTER TABLE delegation_runtime_runs ADD COLUMN capability_evidence_json TEXT");
}

const codexInputColumns = new Set(
  (db.prepare("PRAGMA table_info(codex_input_ownership)").all() as Array<{ name: string }>)
    .map((column) => column.name),
);
if (!codexInputColumns.has("state")) {
  db.exec(
    `ALTER TABLE codex_input_ownership ADD COLUMN state TEXT NOT NULL DEFAULT 'ready'
      CHECK (state IN ('ready', 'reserved', 'dispatching', 'switching', 'outcome_unknown'))`,
  );
}
if (!codexInputColumns.has("operation_id")) {
  db.exec("ALTER TABLE codex_input_ownership ADD COLUMN operation_id TEXT");
}
if (!codexInputColumns.has("owner_epoch")) {
  db.exec("ALTER TABLE codex_input_ownership ADD COLUMN owner_epoch INTEGER NOT NULL DEFAULT 0");
}
if (codexInputColumns.has("unresolved_operation")) {
  db.exec(`
    UPDATE codex_input_ownership
    SET state = 'outcome_unknown', operation_id = unresolved_operation
    WHERE unresolved_operation IS NOT NULL
  `);
}

// Legacy data directories already have `media_refs` without scope columns.
const mediaRefColumns = new Set(
  (db.prepare("PRAGMA table_info(media_refs)").all() as Array<{ name: string }>)
    .map((column) => column.name),
);
if (!mediaRefColumns.has("scope")) {
  db.exec("ALTER TABLE media_refs ADD COLUMN scope TEXT NOT NULL DEFAULT 'upload'");
  // Pre-scope tokens could point at arbitrary Host paths. They cannot be
  // classified after the fact, so revoke the handles instead of grandfathering
  // them into the trusted-upload scope. The underlying files are left alone.
  db.exec("DELETE FROM media_refs");
}
if (!mediaRefColumns.has("workspace_id")) {
  db.exec("ALTER TABLE media_refs ADD COLUMN workspace_id TEXT");
}

// Legacy data directories already have `delegation_runs` without cleanup
// columns. Cleanup remains unrequested until an explicit POST arrives.
const delegationRunColumns = new Set(
  (db.prepare("PRAGMA table_info(delegation_runs)").all() as Array<{ name: string }>)
    .map((column) => column.name),
);
if (!delegationRunColumns.has("cleanup_status")) {
  db.exec(
    `ALTER TABLE delegation_runs ADD COLUMN cleanup_status TEXT NOT NULL DEFAULT 'not_requested'
      CHECK (cleanup_status IN ('not_requested', 'cleaned', 'partial', 'failed'))`,
  );
}
if (!delegationRunColumns.has("cleanup_requested_at")) {
  db.exec("ALTER TABLE delegation_runs ADD COLUMN cleanup_requested_at INTEGER");
}
if (!delegationRunColumns.has("cleanup_completed_at")) {
  db.exec("ALTER TABLE delegation_runs ADD COLUMN cleanup_completed_at INTEGER");
}
if (!delegationRunColumns.has("cleanup_worktree_removed")) {
  db.exec(
    "ALTER TABLE delegation_runs ADD COLUMN cleanup_worktree_removed INTEGER NOT NULL DEFAULT 0",
  );
}
if (!delegationRunColumns.has("cleanup_branch_removed")) {
  db.exec(
    "ALTER TABLE delegation_runs ADD COLUMN cleanup_branch_removed INTEGER NOT NULL DEFAULT 0",
  );
}
if (!delegationRunColumns.has("cleanup_error")) {
  db.exec("ALTER TABLE delegation_runs ADD COLUMN cleanup_error TEXT");
}

// Legacy delegation tables predate dependency metadata. Existing plans keep an
// empty dependency list until a future explicit update operation exists.
const delegationColumns = new Set(
  (db.prepare("PRAGMA table_info(delegations)").all() as Array<{ name: string }>)
    .map((column) => column.name),
);
if (!delegationColumns.has("depends_on")) {
  db.exec("ALTER TABLE delegations ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]'");
}
// Controlled acceptance profile requests are metadata only. Legacy plans keep
// an empty profile list; stored commands remain readable for compatibility.
if (!delegationColumns.has("acceptance_profiles")) {
  db.exec("ALTER TABLE delegations ADD COLUMN acceptance_profiles TEXT NOT NULL DEFAULT '[]'");
}
// Task text is review metadata. Runtime start does not reuse it implicitly.
if (!delegationColumns.has("task_prompt")) {
  db.exec("ALTER TABLE delegations ADD COLUMN task_prompt TEXT NOT NULL DEFAULT ''");
}

export interface ProjectRow {
  id: string;
  userId: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

function rowToProject(row: Record<string, unknown>): ProjectRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listProjects(userId: string): ProjectRow[] {
  return (
    db
      .prepare("SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC, name ASC")
      .all(userId) as Record<string, unknown>[]
  ).map(rowToProject);
}

export function getProject(userId: string, id: string): ProjectRow | null {
  const row = db
    .prepare("SELECT * FROM projects WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToProject(row) : null;
}

export function insertProject(userId: string, id: string, name: string): ProjectRow {
  const now = Date.now();
  db.prepare(
    "INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, userId, name, now, now);
  return { id, userId, name, createdAt: now, updatedAt: now };
}

export function updateProject(userId: string, id: string, name: string): ProjectRow | null {
  db.prepare("UPDATE projects SET name = ?, updated_at = ? WHERE user_id = ? AND id = ?").run(
    name,
    Date.now(),
    userId,
    id,
  );
  return getProject(userId, id);
}

export function deleteProject(userId: string, id: string): boolean {
  const result = db.prepare("DELETE FROM projects WHERE user_id = ? AND id = ?").run(userId, id);
  return Number(result.changes) === 1;
}

export interface WorkspaceRow {
  id: string;
  userId: string;
  projectId: string | null;
  hostId: string;
  cwd: string;
  branch: string | null;
  kind: "checkout" | "worktree";
  parentWorkspaceId: string | null;
  createdAt: number;
  updatedAt: number;
}

function rowToWorkspace(row: Record<string, unknown>): WorkspaceRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    projectId: row.project_id == null ? null : String(row.project_id),
    hostId: String(row.host_id),
    cwd: String(row.cwd),
    branch: row.branch == null ? null : String(row.branch),
    kind: String(row.kind) === "worktree" ? "worktree" : "checkout",
    parentWorkspaceId: row.parent_workspace_id == null ? null : String(row.parent_workspace_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listWorkspaces(userId: string, projectId?: string): WorkspaceRow[] {
  const rows = (
    projectId
      ? db
          .prepare(
            "SELECT * FROM workspaces WHERE user_id = ? AND project_id = ? ORDER BY host_id, cwd",
          )
          .all(userId, projectId)
      : db
          .prepare("SELECT * FROM workspaces WHERE user_id = ? ORDER BY host_id, cwd")
          .all(userId)
  ) as Record<string, unknown>[];
  return rows.map(rowToWorkspace);
}

export function getWorkspace(userId: string, id: string): WorkspaceRow | null {
  const row = db
    .prepare("SELECT * FROM workspaces WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToWorkspace(row) : null;
}

export interface ConversationStateRow {
  userId: string;
  conversationId: string;
  provider: string;
  hostId: string;
  nativeId: string;
  archived: boolean;
  lastReadAt: number;
  updatedAt: number;
}

export interface ConversationForkRow extends ConversationFork {
  userId: string;
  contextHash: string | null;
}

function rowToConversationFork(row: Record<string, unknown>): ConversationForkRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    sourceConversationId: String(row.source_conversation_id),
    sourceProviderId: String(row.source_provider) as ProviderId,
    sourceProviderInstanceId:
      row.source_provider_instance_id == null ? null : String(row.source_provider_instance_id),
    sourceHostId: String(row.source_host_id),
    sourceNativeId: String(row.source_native_id),
    sourceTitle: String(row.source_title),
    targetProviderId: String(row.target_provider) as ProviderId,
    targetProviderInstanceId:
      row.target_provider_instance_id == null ? null : String(row.target_provider_instance_id),
    targetHostId: String(row.target_host_id),
    targetWorkspaceId:
      row.target_workspace_id == null ? null : String(row.target_workspace_id),
    kind: String(row.kind) as ConversationForkKind,
    state: String(row.state) as ConversationForkState,
    targetConversationId:
      row.target_conversation_id == null ? null : String(row.target_conversation_id),
    targetNativeId: row.target_native_id == null ? null : String(row.target_native_id),
    transferredContent:
      row.transferred_content == null ? null : String(row.transferred_content),
    contextHash: row.context_hash == null ? null : String(row.context_hash),
    error: row.error == null ? null : String(row.error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function insertConversationFork(
  input: Omit<ConversationForkRow, "createdAt" | "updatedAt">,
): ConversationForkRow {
  const now = Date.now();
  db.prepare(
    `INSERT INTO conversation_forks
      (id, user_id, source_conversation_id, source_provider, source_provider_instance_id,
       source_host_id, source_native_id, source_title, target_provider,
       target_provider_instance_id, target_host_id, target_workspace_id, kind, state,
       target_conversation_id, target_native_id, transferred_content, context_hash, error,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.userId,
    input.sourceConversationId,
    input.sourceProviderId,
    input.sourceProviderInstanceId,
    input.sourceHostId,
    input.sourceNativeId,
    input.sourceTitle,
    input.targetProviderId,
    input.targetProviderInstanceId,
    input.targetHostId,
    input.targetWorkspaceId,
    input.kind,
    input.state,
    input.targetConversationId,
    input.targetNativeId,
    input.transferredContent,
    input.contextHash,
    input.error,
    now,
    now,
  );
  return { ...input, createdAt: now, updatedAt: now };
}

export function updateConversationFork(
  userId: string,
  id: string,
  patch: Partial<
    Pick<
      ConversationForkRow,
      "state" | "targetConversationId" | "targetNativeId" | "transferredContent" | "contextHash" | "error"
    >
  >,
): ConversationForkRow | null {
  const current = getConversationFork(userId, id);
  if (!current) return null;
  const next = { ...current, ...patch, updatedAt: Date.now() };
  db.prepare(
    `UPDATE conversation_forks
     SET state = ?, target_conversation_id = ?, target_native_id = ?,
         transferred_content = ?, context_hash = ?, error = ?, updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(
    next.state,
    next.targetConversationId,
    next.targetNativeId,
    next.transferredContent,
    next.contextHash,
    next.error,
    next.updatedAt,
    userId,
    id,
  );
  return next;
}

export function completeConversationFork(
  userId: string,
  id: string,
  targetConversationId: string,
  targetNativeId: string,
): ConversationForkRow | null {
  db.exec("BEGIN IMMEDIATE");
  try {
    const ready = updateConversationFork(userId, id, {
      state: "ready",
      targetConversationId,
      targetNativeId,
      error: null,
    });
    if (ready) inheritConversationArchive(userId, targetConversationId);
    db.exec("COMMIT");
    return ready;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function getConversationFork(userId: string, id: string): ConversationForkRow | null {
  const row = db
    .prepare("SELECT * FROM conversation_forks WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToConversationFork(row) : null;
}

export function getConversationForkByTarget(
  userId: string,
  targetConversationId: string,
): ConversationForkRow | null {
  const row = db
    .prepare(
      `SELECT * FROM conversation_forks
       WHERE user_id = ? AND target_conversation_id = ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(userId, targetConversationId) as Record<string, unknown> | undefined;
  return row ? rowToConversationFork(row) : null;
}

export function listConversationForks(
  userId: string,
  conversationId: string,
): ConversationForkRow[] {
  const rows = db
    .prepare(
      `SELECT * FROM conversation_forks
       WHERE user_id = ? AND
         (source_conversation_id = ? OR target_conversation_id = ?)
       ORDER BY created_at DESC`,
    )
    .all(userId, conversationId, conversationId) as Record<string, unknown>[];
  return rows.map(rowToConversationFork);
}

export interface DelegationRow
  extends Omit<DelegationPlan, "acceptanceProfiles" | "acceptanceExecution"> {
  userId: string;
  /** Stored controlled profile IDs; public projections add version/status. */
  acceptanceProfileIds: DelegationAcceptanceProfileId[];
}

function rowToDelegation(row: Record<string, unknown>): DelegationRow {
  let acceptanceCommands: string[] = [];
  try {
    const parsed = JSON.parse(String(row.acceptance_commands)) as unknown;
    if (Array.isArray(parsed)) acceptanceCommands = parsed.map((entry) => String(entry));
  } catch {
    acceptanceCommands = [];
  }
  let acceptanceProfileIds: DelegationAcceptanceProfileId[] = [];
  try {
    const parsed = JSON.parse(String(row.acceptance_profiles ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      acceptanceProfileIds = parsed
        .filter((entry) => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0) as DelegationAcceptanceProfileId[];
    }
  } catch {
    acceptanceProfileIds = [];
  }
  let dependsOn: string[] = [];
  try {
    const parsed = JSON.parse(String(row.depends_on ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      dependsOn = parsed.filter((entry) => typeof entry === "string");
    }
  } catch {
    dependsOn = [];
  }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    sourceAgentId: String(row.source_agent_id),
    sourceAgentName: String(row.source_agent_name ?? ""),
    targetProviderId: String(row.target_provider) as ProviderId,
    targetHostId: String(row.target_host_id),
    targetWorkspaceId: String(row.target_workspace_id),
    targetWorkspaceRoot: String(row.target_workspace_root),
    taskPrompt: String(row.task_prompt ?? ""),
    permission: String(row.permission) as DelegationPermission,
    acceptanceProfileIds,
    acceptanceCommands,
    dependsOn,
    status: String(row.status) as DelegationState,
    timeoutSeconds: Number(row.timeout_seconds),
    expiresAt: Number(row.expires_at),
    canceledAt: row.canceled_at == null ? null : Number(row.canceled_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    executionMode: "preview_only",
    worktreeCreation: false,
  };
}

export type DelegationInsert = Omit<
  DelegationRow,
  "createdAt" | "updatedAt" | "dependsOn" | "acceptanceProfileIds" | "taskPrompt"
> & {
  taskPrompt?: string;
  dependsOn?: string[];
  acceptanceProfileIds?: DelegationAcceptanceProfileId[];
};

export function insertDelegation(input: DelegationInsert): DelegationRow {
  const now = Date.now();
  db.prepare(
    `INSERT INTO delegations
      (id, user_id, source_agent_id, target_provider, target_host_id,
       target_workspace_id, target_workspace_root, task_prompt, permission,
       acceptance_commands, acceptance_profiles, depends_on, status,
       timeout_seconds, expires_at, canceled_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.userId,
    input.sourceAgentId,
    input.targetProviderId,
    input.targetHostId,
    input.targetWorkspaceId,
    input.targetWorkspaceRoot,
    input.taskPrompt ?? "",
    input.permission,
    JSON.stringify(input.acceptanceCommands),
    JSON.stringify(input.acceptanceProfileIds ?? []),
    JSON.stringify(input.dependsOn ?? []),
    input.status,
    input.timeoutSeconds,
    input.expiresAt,
    input.canceledAt,
    now,
    now,
  );
  return {
    ...input,
    taskPrompt: input.taskPrompt ?? "",
    acceptanceProfileIds: [...(input.acceptanceProfileIds ?? [])],
    dependsOn: [...(input.dependsOn ?? [])],
    createdAt: now,
    updatedAt: now,
  };
}

function delegationSelect(where: string): string {
  return `SELECT delegations.*, agents.name AS source_agent_name
          FROM delegations
          JOIN agents ON agents.id = delegations.source_agent_id
          WHERE ${where}`;
}

export function getDelegation(userId: string, id: string): DelegationRow | null {
  const row = db
    .prepare(delegationSelect("delegations.user_id = ? AND delegations.id = ?"))
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToDelegation(row) : null;
}

export function listDelegations(userId: string): DelegationRow[] {
  const rows = db
    .prepare(delegationSelect("delegations.user_id = ? ORDER BY delegations.created_at DESC"))
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToDelegation);
}

export function listDelegationRuns(userId: string): DelegationRunRow[] {
  const rows = db
    .prepare("SELECT * FROM delegation_runs WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToDelegationRun);
}

function inImmediateTransaction<T>(operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (cause) {
    db.exec("ROLLBACK");
    throw cause;
  }
}

function assertDelegationRuntimeCapacity(
  userId: string,
  hostId: string,
  workspaceId: string,
): void {
  const usage = db.prepare(
    `WITH active_executions AS (
       SELECT delegation.id, delegation.target_host_id, delegation.target_workspace_id
       FROM delegations AS delegation
       JOIN delegation_runs AS legacy
         ON legacy.user_id = delegation.user_id AND legacy.delegation_id = delegation.id
       WHERE delegation.user_id = ?
         AND (
           legacy.status IN ('queued', 'running')
           OR legacy.error_code = 'operation_outcome_unknown'
         )
       UNION
       SELECT delegation.id, delegation.target_host_id, delegation.target_workspace_id
       FROM delegations AS delegation
       JOIN delegation_runtime_runs AS runtime
         ON runtime.user_id = delegation.user_id AND runtime.delegation_id = delegation.id
       WHERE delegation.user_id = ?
         AND runtime.state IN ('queued', 'dispatching', 'running', 'cancel_requested', 'outcome_unknown')
     )
     SELECT COUNT(*) AS global_count,
            SUM(CASE WHEN target_host_id = ? THEN 1 ELSE 0 END) AS host_count,
            SUM(CASE WHEN target_workspace_id = ? THEN 1 ELSE 0 END) AS workspace_count
     FROM active_executions`,
  ).get(userId, userId, hostId, workspaceId) as {
    global_count: number;
    host_count: number | null;
    workspace_count: number | null;
  };
  if (Number(usage.global_count) >= DEFAULT_DELEGATION_ADMISSION_LIMITS.maxParallel) {
    throw new DelegationAdmissionError("global_capacity");
  }
  if (Number(usage.host_count ?? 0) >= DEFAULT_DELEGATION_ADMISSION_LIMITS.maxPerHost) {
    throw new DelegationAdmissionError("host_capacity");
  }
  if (Number(usage.workspace_count ?? 0) >= DEFAULT_DELEGATION_ADMISSION_LIMITS.maxPerWorkspace) {
    throw new DelegationAdmissionError("workspace_capacity");
  }
}

function mergeDelegationQueueExecutionStatus(
  current: DelegationQueueExecutionStatus | undefined,
  incoming: DelegationQueueExecutionStatus,
): DelegationQueueExecutionStatus {
  if (!current) return incoming;
  if (current === "outcome_unknown" || incoming === "outcome_unknown") {
    return "outcome_unknown";
  }
  const reservesCapacity = (status: DelegationQueueExecutionStatus): boolean =>
    status === "queued"
    || status === "dispatching"
    || status === "running"
    || status === "cancel_requested";
  if (reservesCapacity(incoming)) return incoming;
  if (reservesCapacity(current)) return current;
  return incoming;
}

export function listDelegationQueueExecutionStatuses(
  userId: string,
): Map<string, DelegationQueueExecutionStatus> {
  const statuses = new Map<string, DelegationQueueExecutionStatus>();
  for (const run of listDelegationRuns(userId)) {
    const status = run.errorCode === "operation_outcome_unknown"
      ? "outcome_unknown"
      : run.status;
    statuses.set(
      run.delegationId,
      mergeDelegationQueueExecutionStatus(statuses.get(run.delegationId), status),
    );
  }
  for (const run of listDelegationRuntimeRuns(userId)) {
    statuses.set(
      run.delegationId,
      mergeDelegationQueueExecutionStatus(statuses.get(run.delegationId), run.state),
    );
  }
  return statuses;
}

export function expireDelegationPlans(userId: string, now = Date.now()): number {
  const result = db
    .prepare(
      `UPDATE delegations
       SET status = 'expired', updated_at = ?
       WHERE user_id = ? AND status = 'planned' AND expires_at <= ?`,
    )
    .run(now, userId, now);
  return Number(result.changes);
}

export function cancelDelegation(
  userId: string,
  id: string,
  now = Date.now(),
): DelegationRow | null {
  const result = db.prepare(
    `UPDATE delegations
     SET status = 'canceled', canceled_at = ?, updated_at = ?
     WHERE user_id = ? AND id = ? AND status = 'planned' AND expires_at > ?
       AND NOT EXISTS (
         SELECT 1 FROM delegation_runs AS legacy
         WHERE legacy.user_id = delegations.user_id
           AND legacy.delegation_id = delegations.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM delegation_runtime_runs AS runtime
         WHERE runtime.user_id = delegations.user_id
           AND runtime.delegation_id = delegations.id
       )`,
  ).run(now, now, userId, id, now);
  return Number(result.changes) === 1 ? getDelegation(userId, id) : null;
}

export interface DelegationRunRow {
  delegationId: string;
  userId: string;
  executor: "fixture";
  status: DelegationExecutionState;
  permission: DelegationPermission;
  operationTokenHash: string;
  operationTokenExpiresAt: number;
  baseBranch: string | null;
  baseCommit: string | null;
  branch: string | null;
  worktreePath: string | null;
  diffPatch: string | null;
  diffPatchTruncated: boolean;
  diffStat: string | null;
  changedFiles: string[];
  errorCode: string | null;
  error: string | null;
  cleanupStatus: DelegationCleanupState;
  cleanupRequestedAt: number | null;
  cleanupCompletedAt: number | null;
  cleanupWorktreeRemoved: boolean;
  cleanupBranchRemoved: boolean;
  cleanupError: string | null;
  startedAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

function rowToDelegationRun(row: Record<string, unknown>): DelegationRunRow {
  let changedFiles: string[] = [];
  if (row.changed_files != null) {
    try {
      const parsed = JSON.parse(String(row.changed_files)) as unknown;
      if (Array.isArray(parsed)) changedFiles = parsed.map((entry) => String(entry));
    } catch {
      changedFiles = [];
    }
  }
  return {
    delegationId: String(row.delegation_id),
    userId: String(row.user_id),
    executor: "fixture",
    status: String(row.status) as DelegationExecutionState,
    permission: String(row.permission) as DelegationPermission,
    operationTokenHash: String(row.operation_token_hash),
    operationTokenExpiresAt: Number(row.operation_token_expires_at),
    baseBranch: row.base_branch == null ? null : String(row.base_branch),
    baseCommit: row.base_commit == null ? null : String(row.base_commit),
    branch: row.branch == null ? null : String(row.branch),
    worktreePath: row.worktree_path == null ? null : String(row.worktree_path),
    diffPatch: row.diff_patch == null ? null : String(row.diff_patch),
    diffPatchTruncated: Number(row.diff_patch_truncated) === 1,
    diffStat: row.diff_stat == null ? null : String(row.diff_stat),
    changedFiles,
    errorCode: row.error_code == null ? null : String(row.error_code),
    error: row.error == null ? null : String(row.error),
    cleanupStatus: String(row.cleanup_status) as DelegationCleanupState,
    cleanupRequestedAt:
      row.cleanup_requested_at == null ? null : Number(row.cleanup_requested_at),
    cleanupCompletedAt:
      row.cleanup_completed_at == null ? null : Number(row.cleanup_completed_at),
    cleanupWorktreeRemoved: Number(row.cleanup_worktree_removed) === 1,
    cleanupBranchRemoved: Number(row.cleanup_branch_removed) === 1,
    cleanupError: row.cleanup_error == null ? null : String(row.cleanup_error),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getDelegationRun(userId: string, delegationId: string): DelegationRunRow | null {
  const row = db
    .prepare("SELECT * FROM delegation_runs WHERE user_id = ? AND delegation_id = ?")
    .get(userId, delegationId) as Record<string, unknown> | undefined;
  return row ? rowToDelegationRun(row) : null;
}

export function insertDelegationRun(input: {
  delegationId: string;
  userId: string;
  permission: DelegationPermission;
  operationTokenHash: string;
  operationTokenExpiresAt: number;
  now?: number;
}): DelegationRunRow | null {
  const now = input.now ?? Date.now();
  return inImmediateTransaction(() => {
    const target = db.prepare(
      `SELECT target_host_id, target_workspace_id
       FROM delegations
       WHERE user_id = ? AND id = ? AND status = 'planned' AND expires_at > ?`,
    ).get(input.userId, input.delegationId, now) as {
      target_host_id: string;
      target_workspace_id: string;
    } | undefined;
    if (!target) return null;
    const existing = db.prepare(
      `SELECT 1 FROM delegation_runs WHERE delegation_id = ?
       UNION ALL
       SELECT 1 FROM delegation_runtime_runs WHERE delegation_id = ?
       LIMIT 1`,
    ).get(input.delegationId, input.delegationId);
    if (existing) return null;

    assertDelegationRuntimeCapacity(
      input.userId,
      target.target_host_id,
      target.target_workspace_id,
    );
    const result = db.prepare(
      `INSERT INTO delegation_runs
        (delegation_id, user_id, executor, status, permission, operation_token_hash,
         operation_token_expires_at, created_at, updated_at)
       SELECT delegation.id, delegation.user_id, 'fixture', 'queued', ?, ?, ?, ?, ?
       FROM delegations AS delegation
       WHERE delegation.id = ? AND delegation.user_id = ?
         AND delegation.status = 'planned' AND delegation.expires_at > ?
         AND NOT EXISTS (
           SELECT 1 FROM delegation_runtime_runs
           WHERE delegation_id = delegation.id
         )
       ON CONFLICT DO NOTHING`,
    ).run(
      input.permission,
      input.operationTokenHash,
      input.operationTokenExpiresAt,
      now,
      now,
      input.delegationId,
      input.userId,
      now,
    );
    return Number(result.changes) === 1
      ? getDelegationRun(input.userId, input.delegationId)
      : null;
  });
}

export function markDelegationRunRunning(
  userId: string,
  delegationId: string,
  now = Date.now(),
): DelegationRunRow | null {
  db.prepare(
    `UPDATE delegation_runs
     SET status = 'running', started_at = ?, updated_at = ?
     WHERE user_id = ? AND delegation_id = ? AND status = 'queued'`,
  ).run(now, now, userId, delegationId);
  return getDelegationRun(userId, delegationId);
}

export function completeDelegationRun(
  userId: string,
  delegationId: string,
  input: {
    baseBranch: string;
    baseCommit: string;
    branch: string;
    worktreePath: string;
    patch: string;
    patchTruncated: boolean;
    stat: string;
    changedFiles: string[];
  },
  now = Date.now(),
): DelegationRunRow | null {
  db.prepare(
    `UPDATE delegation_runs
     SET status = 'completed_with_diff', base_branch = ?, base_commit = ?, branch = ?,
         worktree_path = ?, diff_patch = ?, diff_patch_truncated = ?, diff_stat = ?,
         changed_files = ?, ended_at = ?, updated_at = ?
     WHERE user_id = ? AND delegation_id = ? AND status IN ('queued', 'running')`,
  ).run(
    input.baseBranch,
    input.baseCommit,
    input.branch,
    input.worktreePath,
    input.patch,
    input.patchTruncated ? 1 : 0,
    input.stat,
    JSON.stringify(input.changedFiles),
    now,
    now,
    userId,
    delegationId,
  );
  return getDelegationRun(userId, delegationId);
}

export function failDelegationRun(
  userId: string,
  delegationId: string,
  errorCode: string,
  error: string,
  now = Date.now(),
): DelegationRunRow | null {
  db.prepare(
    `UPDATE delegation_runs
     SET status = 'failed', error_code = ?, error = ?, ended_at = ?, updated_at = ?
     WHERE user_id = ? AND delegation_id = ? AND status IN ('queued', 'running')`,
  ).run(errorCode, error, now, now, userId, delegationId);
  return getDelegationRun(userId, delegationId);
}

export function cancelDelegationRun(
  userId: string,
  delegationId: string,
  now = Date.now(),
): DelegationRunRow | null {
  db.prepare(
    `UPDATE delegation_runs
     SET status = 'canceled', ended_at = ?, updated_at = ?
     WHERE user_id = ? AND delegation_id = ? AND status IN ('queued', 'running')`,
  ).run(now, now, userId, delegationId);
  return getDelegationRun(userId, delegationId);
}

export function beginDelegationRunCleanup(
  userId: string,
  delegationId: string,
  now = Date.now(),
): DelegationRunRow | null {
  db.prepare(
    `UPDATE delegation_runs
     SET cleanup_requested_at = ?, updated_at = ?
     WHERE user_id = ? AND delegation_id = ?
       AND cleanup_status = 'not_requested'
       AND status IN ('failed', 'canceled', 'completed_with_diff')`,
  ).run(now, now, userId, delegationId);
  return getDelegationRun(userId, delegationId);
}

export function finishDelegationRunCleanup(
  userId: string,
  delegationId: string,
  input: {
    status: DelegationCleanupState;
    worktreeRemoved: boolean;
    branchRemoved: boolean;
    error: string | null;
  },
  now = Date.now(),
): DelegationRunRow | null {
  db.prepare(
    `UPDATE delegation_runs
     SET cleanup_status = ?, cleanup_completed_at = ?,
         cleanup_worktree_removed = ?, cleanup_branch_removed = ?,
         cleanup_error = ?, updated_at = ?
     WHERE user_id = ? AND delegation_id = ? AND cleanup_status = 'not_requested'`,
  ).run(
    input.status,
    now,
    input.worktreeRemoved ? 1 : 0,
    input.branchRemoved ? 1 : 0,
    input.error,
    now,
    userId,
    delegationId,
  );
  return getDelegationRun(userId, delegationId);
}

export function recoverAbandonedDelegationRuns(now = Date.now()): number {
  const result = db.prepare(
    `UPDATE delegation_runs
     SET status = 'failed', error_code = 'operation_outcome_unknown',
         error = 'Gateway restarted before execution completed; the worktree was not replayed',
         ended_at = ?, updated_at = ?
     WHERE status IN ('queued', 'running')`,
  ).run(now, now);
  return Number(result.changes);
}

function rowToDelegationRuntimeRun(row: Record<string, unknown>): DelegationRuntimeRun {
  let result: DelegationRuntimeResult | null = null;
  if (row.result_json != null) {
    try {
      const parsed = JSON.parse(String(row.result_json)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        result = parsed as DelegationRuntimeResult;
      }
    } catch {
      result = null;
    }
  }
  let capabilityEvidence: ProviderRuntimeCapabilityEvidenceV1 | null = null;
  if (row.capability_evidence_json != null) {
    try {
      capabilityEvidence = assertUsableProviderRuntimeCapabilities(
        JSON.parse(String(row.capability_evidence_json)),
        {
          providerId: String(row.provider_id) as ProviderId,
          hostId: String(row.host_id),
        },
        { allowTestFixture: true, allowStale: true },
      );
    } catch {
      capabilityEvidence = null;
    }
  }
  return {
    executionId: String(row.execution_id),
    userId: String(row.user_id),
    delegationId: String(row.delegation_id),
    providerId: String(row.provider_id) as ProviderId,
    hostId: String(row.host_id),
    workspaceId: String(row.workspace_id),
    state: String(row.state) as DelegationRuntimeState,
    revision: Number(row.revision),
    cancelEpoch: Number(row.cancel_epoch),
    nativeRunId: row.native_run_id == null ? null : String(row.native_run_id),
    adapterVersion: row.adapter_version == null ? null : String(row.adapter_version),
    capabilityEvidence,
    result,
    errorCode: row.error_code == null ? null : String(row.error_code),
    error: row.error == null ? null : String(row.error),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getDelegationRuntimeRun(
  userId: string,
  executionId: string,
): DelegationRuntimeRun | null {
  const row = db
    .prepare(
      "SELECT * FROM delegation_runtime_runs WHERE user_id = ? AND execution_id = ?",
    )
    .get(userId, executionId) as Record<string, unknown> | undefined;
  return row ? rowToDelegationRuntimeRun(row) : null;
}

export function getLatestDelegationRuntimeRun(
  userId: string,
  delegationId: string,
): DelegationRuntimeRun | null {
  const row = db
    .prepare(
      "SELECT * FROM delegation_runtime_runs WHERE user_id = ? AND delegation_id = ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(userId, delegationId) as Record<string, unknown> | undefined;
  return row ? rowToDelegationRuntimeRun(row) : null;
}

export function listDelegationRuntimeRuns(userId: string): DelegationRuntimeRun[] {
  const rows = db
    .prepare(
      "SELECT * FROM delegation_runtime_runs WHERE user_id = ? ORDER BY created_at DESC",
    )
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToDelegationRuntimeRun);
}

/**
 * Insert exactly one runtime execution. Only the reservation function may call
 * this after capability, intent, plan, and capacity checks have passed.
 */
function insertDelegationRuntimeRun(
  input: DelegationRuntimeInsert,
): DelegationRuntimeRun | null {
  const now = input.now ?? Date.now();
  const result = db.prepare(
    `INSERT INTO delegation_runtime_runs
       (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id,
        state, revision, cancel_epoch, adapter_version, capability_evidence_json,
        created_at, updated_at)
     SELECT ?, ?, delegation.id, ?, delegation.target_host_id, delegation.target_workspace_id,
            'queued', 0, ?, ?, ?, ?, ?
     FROM delegations AS delegation
     JOIN hosts AS host
       ON host.id = delegation.target_host_id AND host.user_id = delegation.user_id
     JOIN workspaces AS workspace
       ON workspace.id = delegation.target_workspace_id
       AND workspace.user_id = delegation.user_id
       AND workspace.host_id = host.id
     WHERE delegation.id = ?
       AND delegation.user_id = ?
       AND delegation.target_provider = ?
       AND delegation.target_host_id = ?
       AND delegation.target_workspace_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM delegation_runs AS legacy_run
         WHERE legacy_run.user_id = delegation.user_id
           AND legacy_run.delegation_id = delegation.id
       )
     ON CONFLICT DO NOTHING`,
  ).run(
    input.executionId,
    input.userId,
    input.providerId,
    input.cancelEpoch ?? 0,
    input.adapterVersion,
    input.capabilityEvidence ? JSON.stringify(input.capabilityEvidence) : null,
    now,
    now,
    input.delegationId,
    input.userId,
    input.providerId,
    input.hostId,
    input.workspaceId,
  );
  if (Number(result.changes) !== 1) return null;
  return getDelegationRuntimeRun(input.userId, input.executionId);
}

/**
 * Atomically reserve one fixed-capacity runtime slot and insert its queued row.
 * The transaction ends before any Provider RPC; the row itself reserves the
 * slot while the adapter start request is in flight.
 */
export function reserveDelegationRuntimeRun(
  input: DelegationRuntimeInsert,
): DelegationRuntimeRun | null {
  if (!input.capabilityEvidence) {
    throw new DelegationRuntimeError(
      409,
      "provider_adapter_unverified",
      "runtime capability evidence is required before reserving execution",
    );
  }
  return inImmediateTransaction(() => {
    const now = input.now ?? Date.now();
    const requestedEvidence = assertUsableProviderRuntimeCapabilities(
      input.capabilityEvidence,
      { providerId: input.providerId, hostId: input.hostId, now },
    );
    const currentEvidence = getHostRuntimeCapabilityEvidence(
      input.userId,
      input.hostId,
      input.providerId,
      now,
    );
    if (!currentEvidence || !sameProviderRuntimeCapabilityEvidence(currentEvidence, requestedEvidence)) {
      throw new DelegationRuntimeError(
        409,
        "provider_adapter_unverified",
        "Provider runtime capability evidence changed before execution reservation",
      );
    }
    const capabilityEvidence = assertUsableProviderRuntimeCapabilities(
      currentEvidence,
      { providerId: input.providerId, hostId: input.hostId, now },
    );
    const target = db.prepare(
      `SELECT delegation.target_host_id, delegation.target_workspace_id
       FROM delegations AS delegation
       JOIN delegation_dispatch_intents AS intent
         ON intent.user_id = delegation.user_id
         AND intent.delegation_id = delegation.id
         AND intent.status = 'confirmed'
       WHERE delegation.user_id = ? AND delegation.id = ?
         AND delegation.status = 'planned' AND delegation.expires_at > ?
         AND delegation.permission <> 'readonly'
         AND delegation.target_provider = ?
         AND delegation.target_host_id = ?
         AND delegation.target_workspace_id = ?`,
    ).get(
      input.userId,
      input.delegationId,
      now,
      input.providerId,
      input.hostId,
      input.workspaceId,
    ) as { target_host_id: string; target_workspace_id: string } | undefined;
    if (!target) return null;
    const existing = db.prepare(
      `SELECT 1 FROM delegation_runs WHERE delegation_id = ?
       UNION ALL
       SELECT 1 FROM delegation_runtime_runs WHERE delegation_id = ?
       LIMIT 1`,
    ).get(input.delegationId, input.delegationId);
    if (existing) return null;
    assertDelegationRuntimeCapacity(
      input.userId,
      target.target_host_id,
      target.target_workspace_id,
    );
    return insertDelegationRuntimeRun({ ...input, capabilityEvidence });
  });
}

/**
 * Compare-and-swap one runtime state transition. The caller must present the
 * revision and states it observed; if another writer already moved the row the
 * update changes nothing and returns null. A lost race is never retried here.
 */
export function transitionDelegationRuntimeRun(
  input: DelegationRuntimeTransition,
): DelegationRuntimeRun | null {
  if (input.expectedStates.length === 0) {
    throw new Error("expectedStates may not be empty");
  }
  for (const state of input.expectedStates) {
    if (!(DELEGATION_RUNTIME_STATES as readonly string[]).includes(state)) {
      throw new Error(`invalid expected runtime state: ${state}`);
    }
    if (!canTransitionRuntime(state, input.nextState)) {
      throw new Error(`invalid runtime transition: ${state} -> ${input.nextState}`);
    }
  }
  if (!(DELEGATION_RUNTIME_STATES as readonly string[]).includes(input.nextState)) {
    throw new Error(`invalid next runtime state: ${input.nextState}`);
  }

  const now = input.now ?? Date.now();
  const sets = ["state = ?", "revision = revision + 1", "updated_at = ?"];
  const values: (string | number | null)[] = [input.nextState, now];
  const patch = input.patch ?? {};
  if ("nativeRunId" in patch) {
    sets.push("native_run_id = ?");
    values.push(patch.nativeRunId ?? null);
  }
  if ("adapterVersion" in patch) {
    sets.push("adapter_version = ?");
    values.push(patch.adapterVersion ?? null);
  }
  if ("result" in patch) {
    sets.push("result_json = ?");
    values.push(patch.result ? JSON.stringify(patch.result) : null);
  }
  if ("errorCode" in patch) {
    sets.push("error_code = ?");
    values.push(patch.errorCode ?? null);
  }
  if ("error" in patch) {
    sets.push("error = ?");
    values.push(patch.error ?? null);
  }
  if ("cancelEpoch" in patch) {
    sets.push("cancel_epoch = ?");
    values.push(patch.cancelEpoch ?? 0);
  }
  if ("startedAt" in patch) {
    sets.push("started_at = ?");
    values.push(patch.startedAt ?? null);
  }
  if ("endedAt" in patch) {
    sets.push("ended_at = ?");
    values.push(patch.endedAt ?? null);
  }

  values.push(input.userId, input.executionId, input.expectedRevision);
  const statePlaceholders = input.expectedStates.map(() => "?").join(", ");
  const result = db.prepare(
    `UPDATE delegation_runtime_runs
     SET ${sets.join(", ")}
     WHERE user_id = ? AND execution_id = ? AND revision = ? AND state IN (${statePlaceholders})`,
  ).run(...values, ...input.expectedStates);
  if (Number(result.changes) !== 1) return null;
  return getDelegationRuntimeRun(input.userId, input.executionId);
}

/**
 * Gateway restart reconciliation. A runtime execution that has not reached an
 * explicit terminal state is unknown, not successful and not replayable.
 */
export function recoverAbandonedDelegationRuntimeRuns(now = Date.now()): number {
  const result = db.prepare(
    `UPDATE delegation_runtime_runs
     SET state = 'outcome_unknown',
         error_code = 'operation_outcome_unknown',
         error = 'Gateway restarted before the runtime execution reached a terminal state; it was not replayed',
         ended_at = ?, updated_at = ?, revision = revision + 1
     WHERE state IN ('queued', 'dispatching', 'running', 'cancel_requested')`,
  ).run(now, now);
  return Number(result.changes);
}

export interface DelegationReviewRow {
  id: string;
  userId: string;
  aggregationAgentId: string | null;
  aggregationAgentName: string | null;
  maxRounds: number;
  status: DelegationReviewState;
  planIds: string[];
  confirmedAt: number | null;
  canceledAt: number | null;
  createdAt: number;
  updatedAt: number;
}

function rowToDelegationReview(row: Record<string, unknown>): DelegationReviewRow {
  let planIds: string[] = [];
  try {
    const parsed = JSON.parse(String(row.plan_ids ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      planIds = parsed.filter((entry) => typeof entry === "string");
    }
  } catch {
    planIds = [];
  }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    aggregationAgentId:
      row.aggregation_agent_id == null ? null : String(row.aggregation_agent_id),
    aggregationAgentName:
      row.aggregation_agent_name == null ? null : String(row.aggregation_agent_name),
    maxRounds: Number(row.max_rounds),
    status: String(row.status) as DelegationReviewState,
    planIds,
    confirmedAt: row.confirmed_at == null ? null : Number(row.confirmed_at),
    canceledAt: row.canceled_at == null ? null : Number(row.canceled_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function insertDelegationReview(input: {
  id: string;
  userId: string;
  aggregationAgentId: string | null;
  aggregationAgentName: string | null;
  maxRounds: number;
  planIds: string[];
}): DelegationReviewRow {
  const now = Date.now();
  db.prepare(
    `INSERT INTO delegation_reviews
      (id, user_id, aggregation_agent_id, aggregation_agent_name, max_rounds,
       status, plan_ids, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending_confirmation', ?, ?, ?)`,
  ).run(
    input.id,
    input.userId,
    input.aggregationAgentId,
    input.aggregationAgentName,
    input.maxRounds,
    JSON.stringify(input.planIds),
    now,
    now,
  );
  return getDelegationReview(input.userId, input.id)!;
}

export function getDelegationReview(userId: string, id: string): DelegationReviewRow | null {
  const row = db
    .prepare("SELECT * FROM delegation_reviews WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToDelegationReview(row) : null;
}

export function listDelegationReviews(userId: string): DelegationReviewRow[] {
  const rows = db
    .prepare(
      "SELECT * FROM delegation_reviews WHERE user_id = ? ORDER BY created_at DESC",
    )
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToDelegationReview);
}

/**
 * Confirmation is a one-way transition from `pending_confirmation`. Repeating
 * it must not produce a second timestamp or reopen a canceled review.
 */
export function confirmDelegationReview(
  userId: string,
  id: string,
  now = Date.now(),
): DelegationReviewRow | null {
  db.prepare(
    `UPDATE delegation_reviews
     SET status = 'confirmed', confirmed_at = ?, updated_at = ?
     WHERE user_id = ? AND id = ? AND status = 'pending_confirmation'`,
  ).run(now, now, userId, id);
  return getDelegationReview(userId, id);
}

export function cancelDelegationReview(
  userId: string,
  id: string,
  now = Date.now(),
): DelegationReviewRow | null {
  db.prepare(
    `UPDATE delegation_reviews
     SET status = 'canceled', canceled_at = ?, updated_at = ?
     WHERE user_id = ? AND id = ? AND status = 'pending_confirmation'`,
  ).run(now, now, userId, id);
  return getDelegationReview(userId, id);
}

export interface DelegationDispatchIntentRow {
  delegationId: string;
  userId: string;
  status: DelegationDispatchState;
  blockers: string[];
  confirmedAt: number | null;
  canceledAt: number | null;
  createdAt: number;
  updatedAt: number;
}

function rowToDelegationDispatchIntent(
  row: Record<string, unknown>,
): DelegationDispatchIntentRow {
  let blockers: string[] = [];
  try {
    const parsed = JSON.parse(String(row.blockers ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      blockers = parsed.filter((entry) => typeof entry === "string");
    }
  } catch {
    blockers = [];
  }
  return {
    delegationId: String(row.delegation_id),
    userId: String(row.user_id),
    status: String(row.status) as DelegationDispatchState,
    blockers,
    confirmedAt: row.confirmed_at == null ? null : Number(row.confirmed_at),
    canceledAt: row.canceled_at == null ? null : Number(row.canceled_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getDelegationDispatchIntent(
  userId: string,
  delegationId: string,
): DelegationDispatchIntentRow | null {
  const row = db
    .prepare(
      "SELECT * FROM delegation_dispatch_intents WHERE user_id = ? AND delegation_id = ?",
    )
    .get(userId, delegationId) as Record<string, unknown> | undefined;
  return row ? rowToDelegationDispatchIntent(row) : null;
}

export function listDelegationDispatchIntents(
  userId: string,
): DelegationDispatchIntentRow[] {
  const rows = db
    .prepare(
      "SELECT * FROM delegation_dispatch_intents WHERE user_id = ? ORDER BY created_at DESC",
    )
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToDelegationDispatchIntent);
}

/** Create one intent per delegation; an existing row is never overwritten. */
export function insertDelegationDispatchIntent(input: {
  delegationId: string;
  userId: string;
  status: DelegationDispatchState;
  blockers: string[];
}): DelegationDispatchIntentRow | null {
  const now = Date.now();
  const result = db
    .prepare(
      `INSERT INTO delegation_dispatch_intents
        (delegation_id, user_id, status, blockers, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(delegation_id) DO NOTHING`,
    )
    .run(
      input.delegationId,
      input.userId,
      input.status,
      JSON.stringify(input.blockers),
      now,
      now,
    );
  if (Number(result.changes) !== 1) return null;
  return getDelegationDispatchIntent(input.userId, input.delegationId);
}

export function insertDelegationDispatchIntentsAtomic(input: {
  delegationIds: string[];
  userId: string;
}): DelegationDispatchIntentRow[] {
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const insert = db.prepare(
      `INSERT INTO delegation_dispatch_intents
        (delegation_id, user_id, status, blockers, created_at, updated_at)
       VALUES (?, ?, 'queued_for_confirmation', '[]', ?, ?)`,
    );
    for (const delegationId of input.delegationIds) {
      insert.run(delegationId, input.userId, now, now);
    }
    const rows = input.delegationIds.map((delegationId) =>
      getDelegationDispatchIntent(input.userId, delegationId),
    );
    db.exec("COMMIT");
    return rows.filter((row): row is DelegationDispatchIntentRow => row !== null);
  } catch (cause) {
    db.exec("ROLLBACK");
    throw cause;
  }
}

export function confirmDelegationDispatchIntentsAtomic(input: {
  delegationIds: string[];
  userId: string;
}): DelegationDispatchIntentRow[] {
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const update = db.prepare(
      `UPDATE delegation_dispatch_intents
       SET status = 'confirmed', confirmed_at = ?, updated_at = ?
       WHERE user_id = ? AND delegation_id = ? AND status = 'queued_for_confirmation'`,
    );
    for (const delegationId of input.delegationIds) {
      const result = update.run(now, now, input.userId, delegationId);
      if (Number(result.changes) !== 1) throw new Error("dispatch intent changed");
    }
    const rows = input.delegationIds.map((delegationId) =>
      getDelegationDispatchIntent(input.userId, delegationId),
    );
    db.exec("COMMIT");
    return rows.filter((row): row is DelegationDispatchIntentRow => row !== null);
  } catch (cause) {
    db.exec("ROLLBACK");
    throw cause;
  }
}

/**
 * Confirmation, cancellation and blocking are one-way explicit transitions.
 * They only apply while the intent is still pending; a confirmed or canceled
 * intent can never be reopened by a repeated request.
 */
export function confirmDelegationDispatchIntent(
  userId: string,
  delegationId: string,
  now = Date.now(),
): DelegationDispatchIntentRow | null {
  const result = db
    .prepare(
      `UPDATE delegation_dispatch_intents
       SET status = 'confirmed', confirmed_at = ?, updated_at = ?
       WHERE user_id = ? AND delegation_id = ?
         AND status IN ('queued_for_confirmation', 'blocked')`,
    )
    .run(now, now, userId, delegationId);
  if (Number(result.changes) !== 1) return null;
  return getDelegationDispatchIntent(userId, delegationId);
}

export function cancelDelegationDispatchIntent(
  userId: string,
  delegationId: string,
  now = Date.now(),
): DelegationDispatchIntentRow | null {
  const result = db
    .prepare(
      `UPDATE delegation_dispatch_intents
       SET status = 'canceled', canceled_at = ?, updated_at = ?
       WHERE user_id = ? AND delegation_id = ?
         AND status IN ('queued_for_confirmation', 'blocked')`,
    )
    .run(now, now, userId, delegationId);
  if (Number(result.changes) !== 1) return null;
  return getDelegationDispatchIntent(userId, delegationId);
}

export function blockDelegationDispatchIntent(
  userId: string,
  delegationId: string,
  blockers: string[],
  now = Date.now(),
): DelegationDispatchIntentRow | null {
  const result = db
    .prepare(
      `UPDATE delegation_dispatch_intents
       SET status = 'blocked', blockers = ?, updated_at = ?
       WHERE user_id = ? AND delegation_id = ?
         AND status IN ('queued_for_confirmation', 'blocked')`,
    )
    .run(JSON.stringify(blockers), now, userId, delegationId);
  if (Number(result.changes) !== 1) return null;
  return getDelegationDispatchIntent(userId, delegationId);
}

function archiveDescendants(userId: string, ancestorConversationId: string): string[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE descendants(conversation_id) AS (
         SELECT target_conversation_id
         FROM conversation_forks
         WHERE user_id = ? AND source_conversation_id = ?
           AND state = 'ready' AND target_conversation_id IS NOT NULL
         UNION
         SELECT forks.target_conversation_id
         FROM conversation_forks AS forks
         JOIN descendants ON forks.source_conversation_id = descendants.conversation_id
         WHERE forks.user_id = ? AND forks.state = 'ready'
           AND forks.target_conversation_id IS NOT NULL
       )
       SELECT conversation_id FROM descendants`,
    )
    .all(userId, ancestorConversationId, userId) as Array<Record<string, unknown>>;
  return rows.map((row) => String(row.conversation_id));
}

export function setConversationArchiveCascade(
  userId: string,
  conversationId: string,
  archived: boolean,
): void {
  if (!archived) {
    db.prepare(
      `DELETE FROM conversation_archive_links
       WHERE user_id = ? AND ancestor_conversation_id = ?`,
    ).run(userId, conversationId);
    return;
  }
  const now = Date.now();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO conversation_archive_links
       (user_id, ancestor_conversation_id, descendant_conversation_id, created_at)
     VALUES (?, ?, ?, ?)`,
  );
  for (const descendantId of archiveDescendants(userId, conversationId)) {
    insert.run(userId, conversationId, descendantId, now);
  }
}

export function inheritConversationArchive(userId: string, sourceConversationId: string): void {
  // Link origins must be conversations the user archived directly. A
  // transitively archived parent may appear in the ancestor chain, but writing
  // a link from it would leave the new child archived after the real root is
  // restored. The direct archived root still covers the inherited child.
  const rows = db
    .prepare(
      `WITH RECURSIVE ancestors(conversation_id) AS (
         SELECT ?
         UNION
         SELECT forks.source_conversation_id
         FROM conversation_forks AS forks
         JOIN ancestors ON forks.target_conversation_id = ancestors.conversation_id
         WHERE forks.user_id = ? AND forks.state = 'ready'
       )
       SELECT ancestors.conversation_id
       FROM ancestors
       WHERE EXISTS(
         SELECT 1 FROM conversation_state AS state
         WHERE state.user_id = ? AND state.conversation_id = ancestors.conversation_id
           AND state.archived = 1
       )`,
    )
    .all(sourceConversationId, userId, userId) as Array<Record<string, unknown>>;
  const now = Date.now();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO conversation_archive_links
       (user_id, ancestor_conversation_id, descendant_conversation_id, created_at)
     VALUES (?, ?, ?, ?)`,
  );
  for (const row of rows) {
    const ancestorId = String(row.conversation_id);
    if (ancestorId !== sourceConversationId) {
      insert.run(userId, ancestorId, sourceConversationId, now);
    }
    for (const descendantId of archiveDescendants(userId, sourceConversationId)) {
      insert.run(userId, ancestorId, descendantId, now);
    }
  }
}

export function isConversationEffectivelyArchived(
  userId: string,
  conversationId: string,
): boolean {
  const row = db
    .prepare(
      `SELECT
         EXISTS(
           SELECT 1 FROM conversation_state
           WHERE user_id = ? AND conversation_id = ? AND archived = 1
         ) OR EXISTS(
           SELECT 1 FROM conversation_archive_links
           WHERE user_id = ? AND descendant_conversation_id = ?
         ) AS archived`,
    )
    .get(userId, conversationId, userId, conversationId) as Record<string, unknown>;
  return Number(row.archived) === 1;
}

/**
 * Live archive links for one conversation. A link exists only while its
 * ancestor is archived; restoring the ancestor removes the link, so the list
 * is safe to expose as current provenance. Bounded to keep the index payload
 * stable for pathological fork graphs.
 */
export function listConversationArchiveAncestors(
  userId: string,
  conversationId: string,
  limit = 20,
): string[] {
  const rows = db
    .prepare(
      `SELECT ancestor_conversation_id
       FROM conversation_archive_links
       WHERE user_id = ? AND descendant_conversation_id = ?
       ORDER BY created_at ASC, ancestor_conversation_id ASC
       LIMIT ?`,
    )
    .all(userId, conversationId, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => String(row.ancestor_conversation_id));
}

function rowToConversationState(row: Record<string, unknown>): ConversationStateRow {
  return {
    userId: String(row.user_id),
    conversationId: String(row.conversation_id),
    provider: String(row.provider),
    hostId: String(row.host_id),
    nativeId: String(row.native_id),
    archived: Number(row.archived) === 1,
    lastReadAt: Number(row.last_read_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getConversationState(
  userId: string,
  conversationId: string,
): ConversationStateRow | null {
  const row = db
    .prepare("SELECT * FROM conversation_state WHERE user_id = ? AND conversation_id = ?")
    .get(userId, conversationId) as Record<string, unknown> | undefined;
  return row ? rowToConversationState(row) : null;
}

export function saveConversationState(input: {
  userId: string;
  conversationId: string;
  provider: string;
  hostId: string;
  nativeId: string;
  archived?: boolean;
  lastReadAt?: number;
}): ConversationStateRow {
  const current = getConversationState(input.userId, input.conversationId);
  const archived = input.archived ?? current?.archived ?? false;
  const lastReadAt = Math.max(input.lastReadAt ?? 0, current?.lastReadAt ?? 0);
  const updatedAt = Date.now();
  db.prepare(
    `INSERT INTO conversation_state
      (user_id, conversation_id, provider, host_id, native_id, archived, last_read_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, conversation_id) DO UPDATE SET
       provider = excluded.provider,
       host_id = excluded.host_id,
       native_id = excluded.native_id,
       archived = excluded.archived,
       last_read_at = excluded.last_read_at,
       updated_at = excluded.updated_at`,
  ).run(
    input.userId,
    input.conversationId,
    input.provider,
    input.hostId,
    input.nativeId,
    archived ? 1 : 0,
    lastReadAt,
    updatedAt,
  );
  return {
    userId: input.userId,
    conversationId: input.conversationId,
    provider: input.provider,
    hostId: input.hostId,
    nativeId: input.nativeId,
    archived,
    lastReadAt,
    updatedAt,
  };
}

export function saveConversationStateWithArchiveCascade(input: {
  userId: string;
  conversationId: string;
  provider: string;
  hostId: string;
  nativeId: string;
  archived?: boolean;
  lastReadAt?: number;
}): ConversationStateRow {
  db.exec("BEGIN IMMEDIATE");
  try {
    const state = saveConversationState(input);
    if (input.archived !== undefined) {
      setConversationArchiveCascade(input.userId, input.conversationId, input.archived);
    }
    db.exec("COMMIT");
    return state;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function insertWorkspace(input: {
  id: string;
  userId: string;
  projectId: string | null;
  hostId: string;
  cwd: string;
  branch: string | null;
  kind: "checkout" | "worktree";
  parentWorkspaceId: string | null;
}): WorkspaceRow {
  const now = Date.now();
  db.prepare(
    `INSERT INTO workspaces
      (id, user_id, project_id, host_id, cwd, branch, kind, parent_workspace_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.userId,
    input.projectId,
    input.hostId,
    input.cwd,
    input.branch,
    input.kind,
    input.parentWorkspaceId,
    now,
    now,
  );
  return { ...input, createdAt: now, updatedAt: now };
}

export function updateWorkspace(
  userId: string,
  id: string,
  input: {
    projectId: string | null;
    branch: string | null;
    kind: "checkout" | "worktree";
    parentWorkspaceId: string | null;
  },
): WorkspaceRow | null {
  db.prepare(
    `UPDATE workspaces
     SET project_id = ?, branch = ?, kind = ?, parent_workspace_id = ?, updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(
    input.projectId,
    input.branch,
    input.kind,
    input.parentWorkspaceId,
    Date.now(),
    userId,
    id,
  );
  return getWorkspace(userId, id);
}

export function deleteWorkspace(userId: string, id: string): boolean {
  const result = db.prepare("DELETE FROM workspaces WHERE user_id = ? AND id = ?").run(userId, id);
  return Number(result.changes) === 1;
}

export interface PathMappingRow extends PathMapping {
  userId: string;
  createdAt: number;
  updatedAt: number;
}

function rowToPathMapping(row: Record<string, unknown>): PathMappingRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    workspaceId: row.workspace_id == null ? null : String(row.workspace_id),
    localRoot: row.local_root == null ? null : String(row.local_root),
    hostRoot: row.host_root == null ? null : String(row.host_root),
    state: String(row.state) as PathMappingState,
    platform: String(row.platform) as HostPlatform,
    caseSensitivity: String(row.case_sensitivity) as HostCaseSensitivity,
    homePath: row.home_path == null ? null : String(row.home_path),
    verifiedAt: row.verified_at == null ? null : Number(row.verified_at),
    errorCode: row.error_code == null ? null : String(row.error_code) as HostPathErrorCode,
    error: row.error == null ? null : String(row.error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getPathMappingForWorkspace(
  userId: string,
  workspaceId: string,
): PathMappingRow | null {
  const row = db
    .prepare(
      "SELECT * FROM path_mappings WHERE user_id = ? AND workspace_id = ? ORDER BY updated_at DESC LIMIT 1",
    )
    .get(userId, workspaceId) as Record<string, unknown> | undefined;
  return row ? rowToPathMapping(row) : null;
}

/**
 * Persist the latest verification result for a Workspace. The adapter report is
 * authoritative; callers must not let browser fields overwrite it.
 */
export function savePathMapping(input: {
  userId: string;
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
}): PathMappingRow {
  const now = Date.now();
  const existing =
    input.workspaceId == null ? null : getPathMappingForWorkspace(input.userId, input.workspaceId);
  const id = existing?.id ?? crypto.randomUUID();
  if (existing) {
    db.prepare(
      `UPDATE path_mappings
       SET host_id = ?, local_root = ?, host_root = ?, state = ?, platform = ?,
           case_sensitivity = ?, home_path = ?, verified_at = ?, error_code = ?, error = ?,
           updated_at = ?
       WHERE user_id = ? AND id = ?`,
    ).run(
      input.hostId,
      input.localRoot,
      input.hostRoot,
      input.state,
      input.platform,
      input.caseSensitivity,
      input.homePath,
      input.verifiedAt,
      input.errorCode,
      input.error,
      now,
      input.userId,
      id,
    );
  } else {
    db.prepare(
      `INSERT INTO path_mappings
        (id, user_id, host_id, workspace_id, local_root, host_root, state, platform,
         case_sensitivity, home_path, verified_at, error_code, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.userId,
      input.hostId,
      input.workspaceId,
      input.localRoot,
      input.hostRoot,
      input.state,
      input.platform,
      input.caseSensitivity,
      input.homePath,
      input.verifiedAt,
      input.errorCode,
      input.error,
      now,
      now,
    );
  }
  return {
    ...input,
    id,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

/** Host identity changed or verification was revoked. */
export function deletePathMappingsForHost(userId: string, hostId: string): void {
  db.prepare("DELETE FROM path_mappings WHERE user_id = ? AND host_id = ?").run(userId, hostId);
}

export type MediaRefScope = "upload" | "workspace";

export interface MediaRefRow {
  token: string;
  userId: string;
  hostId: string;
  /** `upload` is a trusted Hub-written file; `workspace` points inside a verified mapping. */
  scope: MediaRefScope;
  workspaceId: string | null;
  path: string;
  cwd: string | null;
  kind: string;
  mime: string | null;
  name: string | null;
  size: number | null;
  createdAt: number;
  expiresAt: number;
}

const MEDIA_REF_TTL_MS = Math.max(
  60_000,
  Number(process.env.CODEX_HUB_MEDIA_REF_TTL_MS || 30 * 24 * 3600_000),
);

function rowToMediaRef(row: Record<string, unknown>): MediaRefRow {
  return {
    token: String(row.token),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    scope: String(row.scope) === "workspace" ? "workspace" : "upload",
    workspaceId: row.workspace_id == null ? null : String(row.workspace_id),
    path: String(row.path),
    cwd: row.cwd == null ? null : String(row.cwd),
    kind: String(row.kind),
    mime: row.mime == null ? null : String(row.mime),
    name: row.name == null ? null : String(row.name),
    size: row.size == null ? null : Number(row.size),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
  };
}

/**
 * Mint or reuse an opaque media token for one (user, host, path) reference.
 * Reuse keeps transcript polling from growing the table and keeps URLs stable
 * across polls. Tokens live in SQLite, so they survive a Gateway restart.
 */
export function ensureMediaRef(input: {
  userId: string;
  hostId: string;
  scope?: MediaRefScope;
  workspaceId?: string | null;
  path: string;
  cwd?: string | null;
  kind: string;
  mime?: string | null;
  name?: string | null;
  size?: number | null;
}): MediaRefRow {
  const scope: MediaRefScope = input.scope === "workspace" ? "workspace" : "upload";
  const workspaceId = scope === "workspace" ? input.workspaceId ?? null : null;
  if (scope === "workspace" && !workspaceId) {
    throw new Error("workspace media refs require a workspace id");
  }
  const now = Date.now();
  const existing = db
    .prepare(
      "SELECT * FROM media_refs WHERE user_id = ? AND host_id = ? AND path = ? AND expires_at > ?",
    )
    .get(input.userId, input.hostId, input.path, now) as Record<string, unknown> | undefined;
  if (existing) {
    const row = rowToMediaRef(existing);
    // A token minted for a weaker scope must not be reused for a scoped
    // request, and a stale workspace token must not survive a re-mint.
    if (row.scope === scope && row.workspaceId === workspaceId) return row;
    db.prepare("DELETE FROM media_refs WHERE token = ?").run(row.token);
  }

  // An expired row blocks the unique (user, host, path) key until replaced.
  db.prepare("DELETE FROM media_refs WHERE user_id = ? AND host_id = ? AND path = ?").run(
    input.userId,
    input.hostId,
    input.path,
  );
  const token = crypto.randomBytes(24).toString("base64url");
  const expiresAt = now + MEDIA_REF_TTL_MS;
  db.prepare(
    `INSERT INTO media_refs
      (token, user_id, host_id, scope, workspace_id, path, cwd, kind, mime, name, size,
       created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    token,
    input.userId,
    input.hostId,
    scope,
    workspaceId,
    input.path,
    input.cwd ?? null,
    input.kind,
    input.mime ?? null,
    input.name ?? null,
    input.size ?? null,
    now,
    expiresAt,
  );
  return {
    token,
    userId: input.userId,
    hostId: input.hostId,
    scope,
    workspaceId,
    path: input.path,
    cwd: input.cwd ?? null,
    kind: input.kind,
    mime: input.mime ?? null,
    name: input.name ?? null,
    size: input.size ?? null,
    createdAt: now,
    expiresAt,
  };
}

export function getMediaRef(token: string): MediaRefRow | null {
  const row = db.prepare("SELECT * FROM media_refs WHERE token = ?").get(token) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  const ref = rowToMediaRef(row);
  if (ref.expiresAt <= Date.now()) {
    db.prepare("DELETE FROM media_refs WHERE token = ?").run(token);
    return null;
  }
  return ref;
}

/** Host identity changed: old paths may now point at a different machine. */
export function deleteMediaRefsForHost(userId: string, hostId: string): void {
  db.prepare("DELETE FROM media_refs WHERE user_id = ? AND host_id = ?").run(userId, hostId);
}

/** Workspace deleted or re-verified: its scoped media tokens no longer apply. */
export function deleteMediaRefsForWorkspace(userId: string, workspaceId: string): void {
  db.prepare("DELETE FROM media_refs WHERE user_id = ? AND workspace_id = ?").run(
    userId,
    workspaceId,
  );
}

function rowToUser(row: Record<string, unknown>): User {
  return {
    id: String(row.id),
    username: String(row.username),
    role: String(row.role) === "admin" ? "admin" : "member",
    createdAt: Number(row.created_at),
  };
}

export function listUsers(): User[] {
  return (db.prepare("SELECT * FROM users ORDER BY created_at ASC").all() as Record<string, unknown>[]).map(
    rowToUser,
  );
}

export function findUserByName(username: string): User | null {
  const row = db.prepare("SELECT * FROM users WHERE username = ?").get(username) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToUser(row) : null;
}

export function findUserById(id: string): User | null {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToUser(row) : null;
}

export function passwordHashOf(username: string): string | null {
  const row = db.prepare("SELECT password_hash FROM users WHERE username = ?").get(username) as
    | Record<string, unknown>
    | undefined;
  return row ? String(row.password_hash) : null;
}

export function createUser(input: {
  id: string;
  username: string;
  passwordHash: string;
  role: Role;
}): User {
  const now = Date.now();
  db.prepare(
    "INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(input.id, input.username, input.passwordHash, input.role, now);
  return { id: input.id, username: input.username, role: input.role, createdAt: now };
}

export function createInitialAdmin(input: {
  id: string;
  username: string;
  passwordHash: string;
}): User | null {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM users LIMIT 1").get()) {
      db.exec("COMMIT");
      return null;
    }
    const user = createUser({ ...input, role: "admin" });
    db.exec("COMMIT");
    return user;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function setPassword(username: string, passwordHash: string): void {
  db.prepare("UPDATE users SET password_hash = ? WHERE username = ?").run(passwordHash, username);
}

export function deleteUser(id: string): void {
  db.prepare("DELETE FROM users WHERE id = ?").run(id);
}

export interface IdempotencyOperation {
  userId: string;
  operationId: string;
  requestHash: string;
  state: "pending" | "completed" | "unknown";
  responseStatus: number | null;
  responseJson: string | null;
  createdAt: number;
  updatedAt: number;
}

function rowToOperation(row: Record<string, unknown>): IdempotencyOperation {
  return {
    userId: String(row.user_id),
    operationId: String(row.operation_id),
    requestHash: String(row.request_hash),
    state: String(row.state) as IdempotencyOperation["state"],
    responseStatus: row.response_status === null ? null : Number(row.response_status),
    responseJson: row.response_json === null ? null : String(row.response_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getIdempotencyOperation(
  userId: string,
  operationId: string,
): IdempotencyOperation | null {
  const row = db
    .prepare("SELECT * FROM operations WHERE user_id = ? AND operation_id = ?")
    .get(userId, operationId) as Record<string, unknown> | undefined;
  return row ? rowToOperation(row) : null;
}

export function insertIdempotencyOperation(
  userId: string,
  operationId: string,
  requestHash: string,
): boolean {
  const now = Date.now();
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO operations
       (user_id, operation_id, request_hash, state, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?)`,
    )
    .run(userId, operationId, requestHash, now, now);
  return Number(result.changes) === 1;
}

export function completeIdempotencyOperation(
  userId: string,
  operationId: string,
  status: number,
  responseJson: string,
): void {
  db.prepare(
    `UPDATE operations
     SET state = 'completed', response_status = ?, response_json = ?, updated_at = ?
     WHERE user_id = ? AND operation_id = ? AND state = 'pending'`,
  ).run(status, responseJson, Date.now(), userId, operationId);
}

export function markIdempotencyOperationUnknown(userId: string, operationId: string): void {
  db.prepare(
    `UPDATE operations
     SET state = 'unknown', updated_at = ?
     WHERE user_id = ? AND operation_id = ? AND state = 'pending'`,
  ).run(Date.now(), userId, operationId);
}

export function pruneIdempotencyOperations(before: number): void {
  db.prepare("DELETE FROM operations WHERE updated_at < ?").run(before);
}

function rowToHost(row: Record<string, unknown>): HostRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    config: JSON.parse(String(row.config)) as HostConfig,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listHosts(userId: string): HostRow[] {
  const rows = db
    .prepare("SELECT * FROM hosts WHERE user_id = ? ORDER BY created_at ASC")
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToHost);
}

export function getHost(userId: string, id: string): HostRow | null {
  const row = db.prepare("SELECT * FROM hosts WHERE user_id = ? AND id = ?").get(userId, id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToHost(row) : null;
}

export function getHostRuntimeCapabilityEvidence(
  userId: string,
  hostId: string,
  providerId: ProviderId,
  now = Date.now(),
): ProviderRuntimeCapabilityEvidenceV1 | null {
  const row = db.prepare(
    `SELECT evidence_json FROM provider_runtime_capabilities
     WHERE user_id = ? AND host_id = ? AND provider_id = ?`,
  ).get(userId, hostId, providerId) as { evidence_json: string } | undefined;
  if (!row) return null;
  try {
    const evidence = parseProviderRuntimeCapabilityEvidence(JSON.parse(row.evidence_json));
    if (
      !evidence
      || evidence.source !== "host-report"
      || evidence.providerId !== providerId
      || evidence.hostId !== hostId
      || evidence.hostUpdatedAt !== getHost(userId, hostId)?.updatedAt
      || evidence.observedAt > now + 60_000
      || now - evidence.observedAt > PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS
    ) {
      return null;
    }
    return evidence;
  } catch {
    return null;
  }
}

function sameProviderRuntimeCapabilityEvidence(
  left: ProviderRuntimeCapabilityEvidenceV1,
  right: ProviderRuntimeCapabilityEvidenceV1,
): boolean {
  return left.revision === right.revision
    && left.providerId === right.providerId
    && left.hostId === right.hostId
    && left.hostUpdatedAt === right.hostUpdatedAt
    && left.adapterId === right.adapterId
    && left.adapterVersion === right.adapterVersion
    && left.source === right.source
    && left.observedAt === right.observedAt
    && left.capabilities.start === right.capabilities.start
    && left.capabilities.events === right.capabilities.events
    && left.capabilities.cancel === right.capabilities.cancel
    && left.capabilities.collect === right.capabilities.collect;
}

/** Internal adapter boundary only; there is intentionally no browser write route. */
export function saveHostRuntimeCapabilityEvidence(
  userId: string,
  evidence: ProviderRuntimeCapabilityEvidenceV1,
  now = Date.now(),
): void {
  const parsed = parseProviderRuntimeCapabilityEvidence(evidence);
  if (
    !parsed
    || parsed.source !== "host-report"
    || parsed.observedAt > now + 60_000
    || now - parsed.observedAt > PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS
  ) {
    throw new Error("fresh host-reported runtime capability evidence is required");
  }
  inImmediateTransaction(() => {
    const host = getHost(userId, evidence.hostId);
    if (!host) throw new Error("runtime capability Host is not owned by this user");
    if (parsed.hostUpdatedAt !== host.updatedAt) {
      throw new Error("runtime capability evidence was observed against an outdated Host configuration");
    }
    const previousRow = db.prepare(
      `SELECT evidence_json FROM provider_runtime_capabilities
       WHERE user_id = ? AND host_id = ? AND provider_id = ?`,
    ).get(userId, host.id, parsed.providerId) as { evidence_json: string } | undefined;
    if (previousRow) {
      let previous: ProviderRuntimeCapabilityEvidenceV1 | null = null;
      try {
        previous = parseProviderRuntimeCapabilityEvidence(JSON.parse(previousRow.evidence_json));
      } catch {
        previous = null;
      }
      if (previous?.hostUpdatedAt === parsed.hostUpdatedAt) {
        if (parsed.observedAt < previous.observedAt) {
          throw new Error("older runtime capability evidence cannot replace a newer report");
        }
        if (parsed.observedAt === previous.observedAt) {
          if (sameProviderRuntimeCapabilityEvidence(previous, parsed)) return;
          throw new Error("conflicting runtime capability evidence has the same observation time");
        }
      }
    }
    db.prepare(
      `INSERT INTO provider_runtime_capabilities
         (user_id, host_id, provider_id, evidence_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, host_id, provider_id)
       DO UPDATE SET evidence_json = excluded.evidence_json, updated_at = excluded.updated_at`,
    ).run(
      userId,
      evidence.hostId,
      evidence.providerId,
      JSON.stringify(evidence),
      now,
    );
  });
}

export function insertHost(userId: string, id: string, config: HostConfig): HostRow {
  const now = Date.now();
  db.prepare(
    "INSERT INTO hosts (id, user_id, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, userId, JSON.stringify(config), now, now);
  return { id, userId, config, createdAt: now, updatedAt: now };
}

/**
 * Explicit recovery path for first use: return the user's first Local Host or
 * atomically insert one default. A Local Host that still exists but was
 * disabled is re-enabled so the caller gets a usable entry instead of a silent
 * success that leaves the only Host hidden. The immediate transaction keeps
 * concurrent retries from creating a second Local Host.
 */
export function ensureDefaultLocalHost(
  userId: string,
): { host: HostRow; created: boolean; restored: boolean } {
  return inImmediateTransaction(() => {
    const rows = db
      .prepare("SELECT * FROM hosts WHERE user_id = ? ORDER BY created_at ASC")
      .all(userId) as Record<string, unknown>[];
    const existing = rows.map(rowToHost).find((host) => host.config.kind === "local");
    if (existing) {
      if (existing.config.enabled === false) {
        const config = { ...existing.config, enabled: true };
        const updatedAt = Math.max(Date.now(), existing.updatedAt + 1);
        db.prepare("UPDATE hosts SET config = ?, updated_at = ? WHERE user_id = ? AND id = ?").run(
          JSON.stringify(config),
          updatedAt,
          userId,
          existing.id,
        );
        return {
          host: { ...existing, config, updatedAt },
          created: false,
          restored: true,
        };
      }
      return { host: existing, created: false, restored: false };
    }
    const host = insertHost(userId, crypto.randomUUID(), {
      name: "Local",
      kind: "local",
      enabled: true,
    });
    return { host, created: true, restored: false };
  });
}

export function updateHost(userId: string, id: string, config: HostConfig): HostRow | null {
  return inImmediateTransaction(() => {
    const current = db.prepare(
      "SELECT updated_at FROM hosts WHERE user_id = ? AND id = ?",
    ).get(userId, id) as { updated_at: number } | undefined;
    if (!current) return null;
    const updatedAt = Math.max(Date.now(), Number(current.updated_at) + 1);
    db.prepare("UPDATE hosts SET config = ?, updated_at = ? WHERE user_id = ? AND id = ?").run(
      JSON.stringify(config),
      updatedAt,
      userId,
      id,
    );
    db.prepare(
      "DELETE FROM provider_runtime_capabilities WHERE user_id = ? AND host_id = ?",
    ).run(userId, id);
    return getHost(userId, id);
  });
}

export function deleteHost(userId: string, id: string): void {
  db.prepare("DELETE FROM hosts WHERE user_id = ? AND id = ?").run(userId, id);
}

export type HostEventStatus = "online" | "offline" | "auth-required";

export interface HostEventRow {
  id: string;
  userId: string;
  hostId: string;
  status: HostEventStatus;
  previousStatus: string | null;
  errorKind: string | null;
  error: string | null;
  at: number;
}

const HOST_EVENT_HISTORY_LIMIT = 200;
const HOST_EVENT_ERROR_LIMIT = 500;

/**
 * Append one settled Host lifecycle transition. Repeated observations of the
 * same status are not recorded by HostConnection; this table stores history,
 * not polling traffic. History is bounded per Host so a long-lived Gateway
 * cannot grow it without limit.
 */
export function recordHostEvent(input: {
  userId: string;
  hostId: string;
  status: HostEventStatus;
  previousStatus: HostEventStatus | "unknown" | null;
  errorKind: string | null;
  error: string | null;
}): HostEventRow {
  const at = Date.now();
  const id = crypto.randomUUID();
  const error = input.error ? input.error.slice(0, HOST_EVENT_ERROR_LIMIT) : null;
  db.prepare(
    `INSERT INTO host_events
      (id, user_id, host_id, status, previous_status, error_kind, error, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.hostId,
    input.status,
    input.previousStatus,
    input.errorKind,
    error,
    at,
  );
  db.prepare(
    `DELETE FROM host_events
     WHERE user_id = ? AND host_id = ?
       AND id NOT IN (
         SELECT id FROM host_events
         WHERE user_id = ? AND host_id = ?
         ORDER BY at DESC, id DESC
         LIMIT ?
       )`,
  ).run(
    input.userId,
    input.hostId,
    input.userId,
    input.hostId,
    HOST_EVENT_HISTORY_LIMIT,
  );
  return {
    id,
    userId: input.userId,
    hostId: input.hostId,
    status: input.status,
    previousStatus: input.previousStatus,
    errorKind: input.errorKind,
    error,
    at,
  };
}

function rowToHostEvent(row: Record<string, unknown>): HostEventRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    status: String(row.status) as HostEventStatus,
    previousStatus: row.previous_status == null ? null : String(row.previous_status),
    errorKind: row.error_kind == null ? null : String(row.error_kind),
    error: row.error == null ? null : String(row.error),
    at: Number(row.at),
  };
}

export function listHostEvents(
  userId: string,
  options: { hostId?: string; limit?: number } = {},
): HostEventRow[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const rows = options.hostId
    ? db
        .prepare(
          `SELECT * FROM host_events
           WHERE user_id = ? AND host_id = ?
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(userId, options.hostId, limit)
    : db
        .prepare(
          `SELECT * FROM host_events
           WHERE user_id = ?
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(userId, limit);
  return (rows as Record<string, unknown>[]).map(rowToHostEvent);
}

export interface TurnFailureRow {
  id: string;
  userId: string;
  hostId: string;
  threadId: string;
  turnId: string;
  status: "failed";
  errorCode: string | null;
  error: string | null;
  at: number;
}

const TURN_FAILURE_HISTORY_LIMIT = 200;
const TURN_FAILURE_ERROR_LIMIT = 500;

/**
 * Append one explicit Provider terminal turn failure. The unique key makes a
 * replayed `turn/completed` notification a no-op; this table is history, not a
 * session status cache. History is bounded per Host.
 */
export function recordTurnFailure(input: {
  userId: string;
  hostId: string;
  threadId: string;
  turnId: string;
  errorCode: string | null;
  error: string | null;
  at: number;
}): void {
  const id = crypto.randomUUID();
  const error = input.error ? input.error.slice(0, TURN_FAILURE_ERROR_LIMIT) : null;
  db.prepare(
    `INSERT OR IGNORE INTO turn_failures
      (id, user_id, host_id, thread_id, turn_id, status, error_code, error, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.hostId,
    input.threadId,
    input.turnId,
    "failed",
    input.errorCode,
    error,
    input.at,
  );
  db.prepare(
    `DELETE FROM turn_failures
     WHERE user_id = ? AND host_id = ?
       AND id NOT IN (
         SELECT id FROM turn_failures
         WHERE user_id = ? AND host_id = ?
         ORDER BY at DESC, id DESC
         LIMIT ?
       )`,
  ).run(
    input.userId,
    input.hostId,
    input.userId,
    input.hostId,
    TURN_FAILURE_HISTORY_LIMIT,
  );
}

function rowToTurnFailure(row: Record<string, unknown>): TurnFailureRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    threadId: String(row.thread_id),
    turnId: String(row.turn_id),
    status: String(row.status) as "failed",
    errorCode: row.error_code == null ? null : String(row.error_code),
    error: row.error == null ? null : String(row.error),
    at: Number(row.at),
  };
}

export function listTurnFailures(
  userId: string,
  options: { hostId?: string; limit?: number } = {},
): TurnFailureRow[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const rows = options.hostId
    ? db
        .prepare(
          `SELECT * FROM turn_failures
           WHERE user_id = ? AND host_id = ?
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(userId, options.hostId, limit)
    : db
        .prepare(
          `SELECT * FROM turn_failures
           WHERE user_id = ?
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(userId, limit);
  return (rows as Record<string, unknown>[]).map(rowToTurnFailure);
}

export type TurnActivityStatus =
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "canceled"
  | "outcome_unknown";

export interface TurnActivityRow {
  id: string;
  hostId: string;
  threadId: string;
  turnId: string;
  status: TurnActivityStatus;
  startedAt: number | null;
  endedAt: number | null;
  updatedAt: number;
}

const TURN_ACTIVITY_HISTORY_LIMIT = 500;

/**
 * Bound one user/Host's terminal turn history. Running rows never participate
 * in this eviction, so an in-flight turn cannot be dropped by history pressure.
 */
function pruneTurnActivityHistory(userId: string, hostId: string): void {
  db.prepare(
    `DELETE FROM turn_activity
     WHERE user_id = ? AND host_id = ?
       AND status <> 'running'
       AND id NOT IN (
         SELECT id FROM turn_activity
         WHERE user_id = ? AND host_id = ?
           AND status <> 'running'
         ORDER BY updated_at DESC, id DESC
         LIMIT ?
       )`,
  ).run(
    userId,
    hostId,
    userId,
    hostId,
    TURN_ACTIVITY_HISTORY_LIMIT,
  );
}

/**
 * Persist only explicit Codex turn observations. A started turn can become a
 * terminal state, while a replayed start must never overwrite a terminal row.
 * Disconnects become outcome_unknown rather than completed.
 */
export function recordTurnActivity(input: {
  userId: string;
  hostId: string;
  threadId: string;
  turnId: string;
  status: TurnActivityStatus;
  at: number;
}): void {
  const id = crypto.randomUUID();
  if (input.status === "running") {
    db.prepare(
      `INSERT OR IGNORE INTO turn_activity
        (id, user_id, host_id, thread_id, turn_id, status, started_at, ended_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'running', ?, NULL, ?)`,
    ).run(
      id,
      input.userId,
      input.hostId,
      input.threadId,
      input.turnId,
      input.at,
      input.at,
    );
  } else {
    db.prepare(
      `INSERT OR IGNORE INTO turn_activity
        (id, user_id, host_id, thread_id, turn_id, status, started_at, ended_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).run(
      id,
      input.userId,
      input.hostId,
      input.threadId,
      input.turnId,
      input.status,
      input.at,
      input.at,
    );
    db.prepare(
      `UPDATE turn_activity
       SET status = ?, ended_at = ?, updated_at = ?
       WHERE user_id = ? AND host_id = ? AND thread_id = ? AND turn_id = ?
         AND status IN ('running', 'outcome_unknown')`,
    ).run(
      input.status,
      input.at,
      input.at,
      input.userId,
      input.hostId,
      input.threadId,
      input.turnId,
    );
  }
  pruneTurnActivityHistory(input.userId, input.hostId);
}

export function markHostTurnActivityUnknown(
  userId: string,
  hostId: string,
  now = Date.now(),
): void {
  db.prepare(
    `UPDATE turn_activity
     SET status = 'outcome_unknown', ended_at = ?, updated_at = ?
     WHERE user_id = ? AND host_id = ? AND status = 'running'`,
  ).run(now, now, userId, hostId);
  pruneTurnActivityHistory(userId, hostId);
}

/**
 * Gateway restart reconciliation. Only explicit terminal observations count as
 * completions; interrupted work is not replayed or presented as successful.
 */
export function recoverAbandonedTurnActivity(now = Date.now()): number {
  const groups = db
    .prepare(
      `SELECT user_id, host_id FROM turn_activity WHERE status = 'running'`,
    )
    .all() as Array<{ user_id: string; host_id: string }>;
  const result = db.prepare(
    `UPDATE turn_activity
     SET status = 'outcome_unknown', ended_at = ?, updated_at = ?
     WHERE status = 'running'`,
  ).run(now, now);
  for (const group of groups) {
    pruneTurnActivityHistory(group.user_id, group.host_id);
  }
  return Number(result.changes);
}

function rowToTurnActivity(row: Record<string, unknown>): TurnActivityRow {
  return {
    id: String(row.id),
    hostId: String(row.host_id),
    threadId: String(row.thread_id),
    turnId: String(row.turn_id),
    status: String(row.status) as TurnActivityStatus,
    startedAt: row.started_at == null ? null : Number(row.started_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listTurnActivity(
  userId: string,
  options: {
    hostId?: string;
    status?: TurnActivityStatus;
    limit?: number;
  } = {},
): TurnActivityRow[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 500);
  const filters = ["user_id = ?"];
  const values: (string | number)[] = [userId];
  if (options.hostId) {
    filters.push("host_id = ?");
    values.push(options.hostId);
  }
  if (options.status) {
    filters.push("status = ?");
    values.push(options.status);
  }
  values.push(limit);
  const rows = db
    .prepare(
      `SELECT * FROM turn_activity
       WHERE ${filters.join(" AND ")}
       ORDER BY updated_at DESC, id DESC LIMIT ?`,
    )
    .all(...values);
  return (rows as Record<string, unknown>[]).map(rowToTurnActivity);
}

export function countTurnActivity(
  userId: string,
  options: { hostId?: string; status?: TurnActivityStatus } = {},
): number {
  const filters = ["user_id = ?"];
  const values: string[] = [userId];
  if (options.hostId) {
    filters.push("host_id = ?");
    values.push(options.hostId);
  }
  if (options.status) {
    filters.push("status = ?");
    values.push(options.status);
  }
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM turn_activity
       WHERE ${filters.join(" AND ")}`,
    )
    .get(...values);
  return row?.count == null ? 0 : Number(row.count);
}

export function noteLoginAttempt(username: string): void {
  const now = Date.now();
  db.prepare("INSERT INTO login_attempts (username, at) VALUES (?, ?)").run(username, now);
  db.prepare("DELETE FROM login_attempts WHERE at < ?").run(now - 3600_000);
}

export function recentLoginAttempts(username: string, windowMs: number): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE username = ? AND at > ?")
    .get(username, Date.now() - windowMs) as Record<string, unknown> | undefined;
  return Number(row?.n ?? 0);
}

export interface AgentRow {
  id: string;
  userId: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  revoked: boolean;
}

function rowToAgent(row: Record<string, unknown>): AgentRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    createdAt: Number(row.created_at),
    lastSeenAt: row.last_seen_at == null ? null : Number(row.last_seen_at),
    revoked: Number(row.revoked) === 1,
  };
}

export function insertAgent(
  userId: string,
  id: string,
  name: string,
  tokenHash: string,
): AgentRow {
  const now = Date.now();
  db.prepare(
    "INSERT INTO agents (id, user_id, name, token_hash, created_at, revoked) VALUES (?, ?, ?, ?, ?, 0)",
  ).run(id, userId, name, tokenHash, now);
  return { id, userId, name, createdAt: now, lastSeenAt: null, revoked: false };
}

export function listAgents(userId: string): AgentRow[] {
  const rows = db
    .prepare("SELECT * FROM agents WHERE user_id = ? ORDER BY created_at ASC")
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToAgent);
}

export function getAgent(id: string): AgentRow | null {
  const row = db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToAgent(row) : null;
}

export function agentForTokenHash(tokenHash: string): AgentRow | null {
  const row = db
    .prepare("SELECT * FROM agents WHERE token_hash = ? AND revoked = 0")
    .get(tokenHash) as Record<string, unknown> | undefined;
  return row ? rowToAgent(row) : null;
}

export function touchAgent(id: string): void {
  db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(Date.now(), id);
}

export function revokeAgent(id: string): void {
  db.prepare("DELETE FROM agents WHERE id = ?").run(id);
}

export function agentsForUserCount(userId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM agents WHERE user_id = ? AND revoked = 0")
    .get(userId) as Record<string, unknown> | undefined;
  return Number(row?.n ?? 0);
}

export interface ServiceRow {
  id: string;
  userId: string;
  hostId: string;
  port: number;
  label: string;
  hostLabel: string;
  token: string;
  createdAt: number;
  lastUsedAt: number | null;
}

function rowToService(row: Record<string, unknown>): ServiceRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    port: Number(row.port),
    label: String(row.label),
    hostLabel: String(row.host_label),
    token: String(row.token),
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
  };
}

export function listServiceRows(userId: string, hostId?: string): ServiceRow[] {
  const rows = (
    hostId
      ? db
          .prepare("SELECT * FROM services WHERE user_id = ? AND host_id = ? ORDER BY created_at DESC")
          .all(userId, hostId)
      : db
          .prepare("SELECT * FROM services WHERE user_id = ? ORDER BY created_at DESC")
          .all(userId)
  ) as Record<string, unknown>[];
  return rows.map(rowToService);
}

export function findServiceByHostPort(
  userId: string,
  hostId: string,
  port: number,
): ServiceRow | null {
  const row = db
    .prepare("SELECT * FROM services WHERE user_id = ? AND host_id = ? AND port = ?")
    .get(userId, hostId, port) as Record<string, unknown> | undefined;
  return row ? rowToService(row) : null;
}

export function findServiceByHostLabel(hostLabel: string): ServiceRow | null {
  const row = db
    .prepare("SELECT * FROM services WHERE host_label = ?")
    .get(hostLabel) as Record<string, unknown> | undefined;
  return row ? rowToService(row) : null;
}

export function findServiceRow(userId: string, id: string): ServiceRow | null {
  const row = db
    .prepare("SELECT * FROM services WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToService(row) : null;
}

export function insertServiceRow(input: {
  id: string;
  userId: string;
  hostId: string;
  port: number;
  label: string;
  hostLabel: string;
  token: string;
}): ServiceRow {
  const createdAt = Date.now();
  db.prepare(
    "INSERT INTO services (id, user_id, host_id, port, label, host_label, token, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
  ).run(
    input.id,
    input.userId,
    input.hostId,
    input.port,
    input.label,
    input.hostLabel,
    input.token,
    createdAt,
  );
  return {
    ...input,
    createdAt,
    lastUsedAt: null,
  };
}

export function deleteServiceRow(userId: string, id: string): boolean {
  const row = findServiceRow(userId, id);
  if (!row) return false;
  db.prepare("DELETE FROM services WHERE user_id = ? AND id = ?").run(userId, id);
  return true;
}

export function touchServiceRow(id: string): void {
  db.prepare("UPDATE services SET last_used_at = ? WHERE id = ?").run(Date.now(), id);
}
