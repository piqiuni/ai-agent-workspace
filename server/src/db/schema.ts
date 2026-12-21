import type { DatabaseSync } from "node:sqlite";
import { ensureUsageSchema } from "./usageSchema.js";
import { ensureProviderProbeSchema } from "./providerProbeSchema.js";
import { ensureGitHubAuthSchema } from "./githubAuthSchema.js";
import { ensureUserSettingsSchema } from "./userSettings.js";
import { ensureTaskWorkspacesSchema } from "./taskWorkspaces.js";
import { ensureSchedulesSchema } from "./schedules.js";
import { ensureConversationQuickWindowColumns } from "./conversations.js";
import { ensurePmTables } from "./pmBindings.js";
import { ensurePluginProjectGrantsSchema } from "./pluginProjectGrants.js";
import { ensureImageStudioSchema } from "./imageStudio.js";
import { ensureModelGatewaySchema } from "./modelGatewaySchema.js";
import { ensureModelGatewayChatSchema } from "../modelGateway/chat/schema.js";
import { reconcileWorkspaceIdentities } from "./workspaceIdentityMigration.js";
import { ensureAgentCapacitySchema } from "./agentCapacitySchema.js";

/**
 * Metadata for the CREATE/ALTER blocks below. Startup still converges an
 * existing data directory in place; this constant does not gate migrations.
 */
export const SCHEMA_VERSION = 1;

/** Creates tables/indexes and converges legacy columns. Safe to call twice. */
export function initializeSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_operations (
  operation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_key TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('cancel_delegation_runtime')),
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'outcome_unknown')),
  provider_code TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_operations_user_time
  ON task_operations(user_id, created_at, operation_id);
CREATE INDEX IF NOT EXISTS idx_task_operations_user_task_time
  ON task_operations(user_id, task_key, created_at, operation_id);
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
CREATE TABLE IF NOT EXISTS host_runtime_capability_revocations (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  revoked_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, host_id)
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
CREATE TABLE IF NOT EXISTS queued_message_intents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  client_message_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'delivered', 'outcome_unknown')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  delivered_turn_id TEXT,
  expires_at INTEGER NOT NULL,
  UNIQUE (user_id, host_id, thread_id, client_message_id)
);
CREATE INDEX IF NOT EXISTS idx_queued_message_intents_user_time
  ON queued_message_intents(user_id, created_at, id);
CREATE TABLE IF NOT EXISTS login_attempts (
  username TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pairing_intents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  requested_scope_json TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'redeemed', 'denied', 'expired', 'burned')),
  redeemed_at INTEGER,
  burned_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pairing_intents_user_status
  ON pairing_intents(user_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_pairing_intents_code_hash
  ON pairing_intents(code_hash);
CREATE TABLE IF NOT EXISTS pairing_requests (
  id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL REFERENCES pairing_intents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_bundle_json TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL,
  requested_scope_json TEXT NOT NULL,
  signature TEXT NOT NULL,
  transcript_hash TEXT NOT NULL,
  nonce TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('pending_owner_confirmation', 'approved', 'denied', 'expired', 'burned')),
  submitted_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pairing_requests_user_status
  ON pairing_requests(user_id, status, submitted_at);
CREATE INDEX IF NOT EXISTS idx_pairing_requests_nonce
  ON pairing_requests(nonce, submitted_at);
CREATE INDEX IF NOT EXISTS idx_pairing_requests_transcript
  ON pairing_requests(transcript_hash, submitted_at);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_fingerprint TEXT NOT NULL,
  display_label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_devices_user
  ON devices(user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_active_fingerprint
  ON devices(user_id, key_fingerprint)
  WHERE status = 'active';
CREATE TABLE IF NOT EXISTS device_keys (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  alg TEXT NOT NULL,
  public_key TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL,
  key_epoch INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  UNIQUE (device_id, key_fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_device_keys_device
  ON device_keys(device_id, key_epoch);
CREATE TABLE IF NOT EXISTS device_grants (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('profile', 'provider', 'host')),
  scope_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_device_grants_device
  ON device_grants(device_id, scope_type, scope_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_device_grants_active_scope
  ON device_grants(device_id, scope_type, scope_id)
  WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS device_audit (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  request_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('approve', 'deny', 'revoke')),
  scope_json TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('approved', 'denied', 'revoked')),
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_audit_device
  ON device_audit(device_id, at);
CREATE INDEX IF NOT EXISTS idx_device_audit_actor
  ON device_audit(actor_user_id, at);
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
  custom_title TEXT,
  marked_unread INTEGER NOT NULL DEFAULT 0,
  tags TEXT NOT NULL DEFAULT '[]',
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
CREATE TABLE IF NOT EXISTS conversation_side_chats (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_conversation_id TEXT NOT NULL,
  child_conversation_id TEXT,
  provider TEXT NOT NULL,
  host_id TEXT NOT NULL,
  workspace_id TEXT,
  fork_kind TEXT NOT NULL CHECK (fork_kind IN ('native', 'context')),
  storage TEXT NOT NULL CHECK (storage IN ('ephemeral', 'persistent')),
  requested_storage TEXT NOT NULL CHECK (requested_storage IN ('ephemeral', 'persistent')),
  storage_downgraded INTEGER NOT NULL DEFAULT 0,
  boundary_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'failed', 'closed')),
  model TEXT,
  reasoning_effort TEXT,
  permission TEXT NOT NULL CHECK (permission IN ('readonly')),
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_conversation_side_chats_parent
  ON conversation_side_chats(user_id, parent_conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_conversation_side_chats_child
  ON conversation_side_chats(user_id, child_conversation_id);
CREATE TABLE IF NOT EXISTS delegations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  source_host_id TEXT,
  source_session_id TEXT,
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
  delegation_id TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE,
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
  summary_return_json TEXT,
  worktree_cleanup_json TEXT,
  worker_checks_json TEXT,
  error_code TEXT,
  error TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delegation_runtime_runs_user_state
  ON delegation_runtime_runs(user_id, state, created_at);
CREATE TABLE IF NOT EXISTS delegation_worker_reviews (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delegation_id TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL,
  state TEXT NOT NULL
    CHECK (state IN ('draft', 'confirmed', 'abandoned', 'candidate_created')),
  snapshot_hash TEXT NOT NULL,
  tree_hash TEXT NOT NULL,
  source_branch TEXT NOT NULL,
  source_head TEXT NOT NULL,
  worker_branch TEXT NOT NULL,
  worker_base_commit TEXT NOT NULL,
  worker_head TEXT NOT NULL,
  candidate_branch TEXT,
  candidate_commit TEXT,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  abandoned_at INTEGER,
  candidate_at INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_delegation_worker_reviews_user_run
  ON delegation_worker_reviews(user_id, delegation_id, execution_id, created_at);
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
CREATE TABLE IF NOT EXISTS delegation_review_controllers (
  review_id TEXT PRIMARY KEY REFERENCES delegation_reviews(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (
    state IN (
      'idle', 'advancing', 'observing', 'completed', 'blocked',
      'budget_exhausted', 'canceled', 'disconnected', 'outcome_unknown'
    )
  ),
  revision INTEGER NOT NULL DEFAULT 0,
  current_round INTEGER NOT NULL DEFAULT 0,
  completed_rounds INTEGER NOT NULL DEFAULT 0,
  dispatches_used INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  budget_json TEXT NOT NULL,
  active_execution_ids_json TEXT NOT NULL DEFAULT '[]',
  terminal_reason_code TEXT,
  terminal_reason TEXT,
  last_aggregation_digest TEXT,
  last_aggregation_status TEXT,
  reinjected_digest TEXT,
  reinjected_status TEXT CHECK (
    reinjected_status IS NULL OR reinjected_status IN ('pending', 'injected', 'outcome_unknown')
  ),
  reinjected_client_message_id TEXT,
  reinjected_ack_mode TEXT CHECK (
    reinjected_ack_mode IS NULL OR reinjected_ack_mode IN ('start', 'queue')
  ),
  reinjected_turn_id TEXT,
  reinjected_at INTEGER,
  started_at INTEGER,
  ended_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delegation_review_controllers_user_state
  ON delegation_review_controllers(user_id, state, updated_at);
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
    (database.prepare("PRAGMA table_info(delegation_runtime_runs)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!delegationRuntimeColumns.has("capability_evidence_json")) {
    database.exec("ALTER TABLE delegation_runtime_runs ADD COLUMN capability_evidence_json TEXT");
  }
  if (!delegationRuntimeColumns.has("worktree_cleanup_json")) {
    database.exec("ALTER TABLE delegation_runtime_runs ADD COLUMN worktree_cleanup_json TEXT");
  }
  if (!delegationRuntimeColumns.has("worker_checks_json")) {
    database.exec("ALTER TABLE delegation_runtime_runs ADD COLUMN worker_checks_json TEXT");
  }
  if (!delegationRuntimeColumns.has("summary_return_json")) {
    database.exec("ALTER TABLE delegation_runtime_runs ADD COLUMN summary_return_json TEXT");
  }

  // Older databases enforced one runtime row per delegation. Recovery needs a
  // new generation after a terminal/canceled/unknown run, so rebuild the table
  // without that constraint while preserving every row and reference.
  const runtimeTable = database.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'delegation_runtime_runs'",
  ).get() as { sql: string | null } | undefined;
  if (runtimeTable?.sql?.includes("delegation_id TEXT NOT NULL UNIQUE")) {
    database.exec("PRAGMA foreign_keys = OFF");
    try {
      database.exec(`
        BEGIN;
        CREATE TABLE delegation_runtime_runs_v2 (
          execution_id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          delegation_id TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE,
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
          summary_return_json TEXT,
          worktree_cleanup_json TEXT,
          worker_checks_json TEXT,
          error_code TEXT,
          error TEXT,
          started_at INTEGER,
          ended_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO delegation_runtime_runs_v2
          SELECT execution_id, user_id, delegation_id, provider_id, host_id, workspace_id,
                 state, revision, cancel_epoch, native_run_id, adapter_version,
                 capability_evidence_json, result_json, summary_return_json,
                 worktree_cleanup_json, worker_checks_json,
                 error_code, error,
                 started_at, ended_at, created_at, updated_at
          FROM delegation_runtime_runs;
        DROP TABLE delegation_runtime_runs;
        ALTER TABLE delegation_runtime_runs_v2 RENAME TO delegation_runtime_runs;
        CREATE INDEX IF NOT EXISTS idx_delegation_runtime_runs_user_state
          ON delegation_runtime_runs(user_id, state, created_at);
        COMMIT;
      `);
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    } finally {
      database.exec("PRAGMA foreign_keys = ON");
    }
  }

  const codexInputColumns = new Set(
    (database.prepare("PRAGMA table_info(codex_input_ownership)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!codexInputColumns.has("state")) {
    database.exec(
      `ALTER TABLE codex_input_ownership ADD COLUMN state TEXT NOT NULL DEFAULT 'ready'
        CHECK (state IN ('ready', 'reserved', 'dispatching', 'switching', 'outcome_unknown'))`,
    );
  }
  if (!codexInputColumns.has("operation_id")) {
    database.exec("ALTER TABLE codex_input_ownership ADD COLUMN operation_id TEXT");
  }
  if (!codexInputColumns.has("owner_epoch")) {
    database.exec("ALTER TABLE codex_input_ownership ADD COLUMN owner_epoch INTEGER NOT NULL DEFAULT 0");
  }
  if (codexInputColumns.has("unresolved_operation")) {
    database.exec(`
      UPDATE codex_input_ownership
      SET state = 'outcome_unknown', operation_id = unresolved_operation
      WHERE unresolved_operation IS NOT NULL
    `);
  }

  // Legacy data directories already have `media_refs` without scope columns.
  const mediaRefColumns = new Set(
    (database.prepare("PRAGMA table_info(media_refs)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!mediaRefColumns.has("scope")) {
    database.exec("ALTER TABLE media_refs ADD COLUMN scope TEXT NOT NULL DEFAULT 'upload'");
    // Pre-scope tokens could point at arbitrary Host paths. They cannot be
    // classified after the fact, so revoke the handles instead of grandfathering
    // them into the trusted-upload scope. The underlying files are left alone.
    database.exec("DELETE FROM media_refs");
  }
  if (!mediaRefColumns.has("workspace_id")) {
    database.exec("ALTER TABLE media_refs ADD COLUMN workspace_id TEXT");
  }

  // Legacy data directories already have `delegation_runs` without cleanup
  // columns. Cleanup remains unrequested until an explicit POST arrives.
  const delegationRunColumns = new Set(
    (database.prepare("PRAGMA table_info(delegation_runs)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!delegationRunColumns.has("cleanup_status")) {
    database.exec(
      `ALTER TABLE delegation_runs ADD COLUMN cleanup_status TEXT NOT NULL DEFAULT 'not_requested'
        CHECK (cleanup_status IN ('not_requested', 'cleaned', 'partial', 'failed'))`,
    );
  }
  if (!delegationRunColumns.has("cleanup_requested_at")) {
    database.exec("ALTER TABLE delegation_runs ADD COLUMN cleanup_requested_at INTEGER");
  }
  if (!delegationRunColumns.has("cleanup_completed_at")) {
    database.exec("ALTER TABLE delegation_runs ADD COLUMN cleanup_completed_at INTEGER");
  }
  if (!delegationRunColumns.has("cleanup_worktree_removed")) {
    database.exec(
      "ALTER TABLE delegation_runs ADD COLUMN cleanup_worktree_removed INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!delegationRunColumns.has("cleanup_branch_removed")) {
    database.exec(
      "ALTER TABLE delegation_runs ADD COLUMN cleanup_branch_removed INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!delegationRunColumns.has("cleanup_error")) {
    database.exec("ALTER TABLE delegation_runs ADD COLUMN cleanup_error TEXT");
  }

  // Legacy delegation tables predate dependency metadata. Existing plans keep an
  // empty dependency list until a future explicit update operation exists.
  const delegationColumns = new Set(
    (database.prepare("PRAGMA table_info(delegations)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!delegationColumns.has("depends_on")) {
    database.exec("ALTER TABLE delegations ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]'");
  }
  // Controlled acceptance profile requests are metadata only. Legacy plans keep
  // an empty profile list; stored commands remain readable for compatibility.
  if (!delegationColumns.has("acceptance_profiles")) {
    database.exec("ALTER TABLE delegations ADD COLUMN acceptance_profiles TEXT NOT NULL DEFAULT '[]'");
  }
  // Task text is review metadata. Runtime start does not reuse it implicitly.
  if (!delegationColumns.has("task_prompt")) {
    database.exec("ALTER TABLE delegations ADD COLUMN task_prompt TEXT NOT NULL DEFAULT ''");
  }
  if (!delegationColumns.has("source_host_id")) {
    database.exec("ALTER TABLE delegations ADD COLUMN source_host_id TEXT");
  }
  if (!delegationColumns.has("source_session_id")) {
    database.exec("ALTER TABLE delegations ADD COLUMN source_session_id TEXT");
  }

  // Legacy data directories already have `conversation_state` without metadata columns.
  const conversationStateColumns = new Set(
    (database.prepare("PRAGMA table_info(conversation_state)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!conversationStateColumns.has("custom_title")) {
    database.exec("ALTER TABLE conversation_state ADD COLUMN custom_title TEXT");
  }
  if (!conversationStateColumns.has("marked_unread")) {
    database.exec(
      "ALTER TABLE conversation_state ADD COLUMN marked_unread INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!conversationStateColumns.has("tags")) {
    database.exec(
      "ALTER TABLE conversation_state ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'",
    );
  }
  if (!conversationStateColumns.has("unarchived_at")) {
    database.exec(
      "ALTER TABLE conversation_state ADD COLUMN unarchived_at INTEGER",
    );
  }

  ensureUsageSchema(database);
  ensureProviderProbeSchema(database);
  ensureGitHubAuthSchema(database);
  ensureUserSettingsSchema(database);
  ensureTaskWorkspacesSchema(database);
  ensureSchedulesSchema(database);
  ensureConversationQuickWindowColumns(database);
  ensurePmTables(database);
  ensurePluginProjectGrantsSchema(database);
  ensureImageStudioSchema(database);
  ensureModelGatewaySchema(database);
  ensureModelGatewayChatSchema(database);
  ensureAgentCapacitySchema(database);
  reconcileWorkspaceIdentities(database);
}
