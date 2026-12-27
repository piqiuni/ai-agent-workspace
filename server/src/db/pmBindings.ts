import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { db } from "./core.js";
import { ensurePmRunTables } from "./pmRuns.js";
import type { ProviderId } from "../contracts.js";
import type {
  BindingRole,
  CreateWorkItemBindingInput,
  PmMode,
  ProjectPmConfig,
  ProjectPmConfigPatch,
  WorkItemBinding,
} from "../pm/types.js";
import type { ProjectArchiveMetadata } from "../pm/projectDefinitionTypes.js";

const DEFAULT_MD_ROOT = ".sovrel";
const DEFAULT_ROADMAP_PATH = "docs/roadmap.md";
const DEFAULT_BRANCH_TEMPLATE = "feat/issue-{id}-{slug}";

interface RawPmConfigRow {
  user_id: string;
  project_id: string;
  mode: string;
  md_root: string;
  roadmap_path: string;
  github_repo: string | null;
  github_project_number: number | null;
  sync_github_board?: number | null;
  branch_template: string;
  worktree_root: string | null;
  created_at: number;
  updated_at: number;
}

interface RawBindingRow {
  id: string;
  user_id: string;
  project_id: string;
  work_item_ref: string;
  role: string;
  task_workspace_id: string | null;
  host_id: string | null;
  session_id: string | null;
  provider: string | null;
  external_ref: string | null;
  branch: string | null;
  worktree_path: string | null;
  created_at: number;
  updated_at: number;
}

export function ensurePmTables(database: DatabaseSync): void {
  ensurePmRunTables(database);
  database.exec(`
    CREATE TABLE IF NOT EXISTS project_pm_configs (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      mode TEXT NOT NULL DEFAULT 'markdown' CHECK (mode IN ('markdown', 'github')),
      md_root TEXT NOT NULL DEFAULT '${DEFAULT_MD_ROOT}',
      roadmap_path TEXT NOT NULL DEFAULT '${DEFAULT_ROADMAP_PATH}',
      github_repo TEXT,
      github_project_number INTEGER,
      sync_github_board INTEGER NOT NULL DEFAULT 0,
      branch_template TEXT NOT NULL DEFAULT '${DEFAULT_BRANCH_TEMPLATE}',
      worktree_root TEXT,
      definition_workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, project_id)
    );

    CREATE TABLE IF NOT EXISTS work_item_bindings (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      work_item_ref TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('intake', 'primary', 'worktree')),
      task_workspace_id TEXT REFERENCES task_workspaces(id) ON DELETE SET NULL,
      host_id TEXT,
      session_id TEXT,
      provider TEXT,
      external_ref TEXT,
      branch TEXT,
      worktree_path TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pm_bindings_project_ref
      ON work_item_bindings(user_id, project_id, work_item_ref);
    CREATE INDEX IF NOT EXISTS idx_pm_bindings_workspace
      ON work_item_bindings(user_id, task_workspace_id);

    CREATE TABLE IF NOT EXISTS project_archive_metadata (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      archived_at INTEGER NOT NULL,
      reason TEXT,
      PRIMARY KEY (user_id, project_id)
    );
  `);

  const columns = database
    .prepare("PRAGMA table_info(project_pm_configs)")
    .all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "definition_workspace_id")) {
    database.exec(`
      ALTER TABLE project_pm_configs
      ADD COLUMN definition_workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL
    `);
  }
  if (!columns.some((column) => column.name === "sync_github_board")) {
    database.exec(`
      ALTER TABLE project_pm_configs
      ADD COLUMN sync_github_board INTEGER NOT NULL DEFAULT 0
    `);
  }
}

function rowToConfig(row: RawPmConfigRow): ProjectPmConfig {
  return {
    userId: row.user_id,
    projectId: row.project_id,
    mode: row.mode === "github" ? "github" : "markdown",
    mdRoot: row.md_root || DEFAULT_MD_ROOT,
    roadmapPath: row.roadmap_path || DEFAULT_ROADMAP_PATH,
    githubRepo: row.github_repo ?? null,
    githubProjectNumber:
      typeof row.github_project_number === "number" ? row.github_project_number : null,
    syncGitHubBoard: Number(row.sync_github_board ?? 0) === 1,
    branchTemplate: row.branch_template || DEFAULT_BRANCH_TEMPLATE,
    worktreeRoot: row.worktree_root ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToBinding(row: RawBindingRow): WorkItemBinding {
  const role: BindingRole =
    row.role === "intake" || row.role === "worktree" ? row.role : "primary";
  const provider: ProviderId | null =
    row.provider === "codex" || row.provider === "agy" || row.provider === "claude-code"
      ? row.provider
      : null;
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id,
    workItemRef: row.work_item_ref,
    role,
    taskWorkspaceId: row.task_workspace_id ?? null,
    hostId: row.host_id ?? null,
    sessionId: row.session_id ?? null,
    provider,
    externalRef: row.external_ref ?? null,
    branch: row.branch ?? null,
    worktreePath: row.worktree_path ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function assertProjectOwner(userId: string, projectId: string): void {
  const row = db
    .prepare("SELECT id FROM projects WHERE id = ? AND user_id = ?")
    .get(projectId, userId) as { id: string } | undefined;
  if (!row) {
    throw new Error(`Project ${projectId} does not belong to user ${userId}`);
  }
}

export function defaultProjectPmConfig(userId: string, projectId: string, now = Date.now()): ProjectPmConfig {
  return {
    userId,
    projectId,
    mode: "markdown",
    mdRoot: DEFAULT_MD_ROOT,
    roadmapPath: DEFAULT_ROADMAP_PATH,
    githubRepo: null,
    githubProjectNumber: null,
    syncGitHubBoard: false,
    branchTemplate: DEFAULT_BRANCH_TEMPLATE,
    worktreeRoot: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function getProjectPmConfig(userId: string, projectId: string): ProjectPmConfig | null {
  const row = db
    .prepare(
      `SELECT user_id, project_id, mode, md_root, roadmap_path, github_repo,
              github_project_number, sync_github_board, branch_template, worktree_root, created_at, updated_at
       FROM project_pm_configs
       WHERE user_id = ? AND project_id = ?`,
    )
    .get(userId, projectId) as RawPmConfigRow | undefined;
  return row ? rowToConfig(row) : null;
}

export function getOrDefaultProjectPmConfig(userId: string, projectId: string): ProjectPmConfig {
  return getProjectPmConfig(userId, projectId) ?? defaultProjectPmConfig(userId, projectId);
}

export function getProjectDefinitionWorkspaceId(
  userId: string,
  projectId: string,
): string | null {
  const row = db
    .prepare(
      `SELECT definition_workspace_id
       FROM project_pm_configs
       WHERE user_id = ? AND project_id = ?`,
    )
    .get(userId, projectId) as { definition_workspace_id: string | null } | undefined;
  return row?.definition_workspace_id?.trim() || null;
}

export function setProjectDefinitionWorkspace(
  userId: string,
  projectId: string,
  workspaceId: string,
): { previousWorkspaceId: string | null; workspaceId: string; changed: boolean } {
  assertProjectOwner(userId, projectId);
  const normalized = workspaceId.trim();
  if (!normalized) {
    throw new McpBindingError("definition workspace id is required", 400, "validation_failed");
  }
  const workspace = db
    .prepare("SELECT id FROM workspaces WHERE user_id = ? AND project_id = ? AND id = ?")
    .get(userId, projectId, normalized) as { id: string } | undefined;
  if (!workspace) {
    throw new McpBindingError(
      "definition workspace must belong to this project",
      409,
      "config_source_conflict",
    );
  }

  const existing = getOrDefaultProjectPmConfig(userId, projectId);
  const previous = getProjectDefinitionWorkspaceId(userId, projectId);
  const now = Date.now();
  db.prepare(
    `INSERT INTO project_pm_configs (
       user_id, project_id, mode, md_root, roadmap_path, github_repo,
       github_project_number, sync_github_board, branch_template, worktree_root,
       definition_workspace_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, project_id) DO UPDATE SET
       definition_workspace_id = excluded.definition_workspace_id,
       updated_at = excluded.updated_at`,
  ).run(
    userId,
    projectId,
    existing.mode,
    existing.mdRoot,
    existing.roadmapPath,
    existing.githubRepo,
    existing.githubProjectNumber,
    existing.syncGitHubBoard ? 1 : 0,
    existing.branchTemplate,
    existing.worktreeRoot,
    normalized,
    existing.createdAt,
    now,
  );
  return {
    previousWorkspaceId: previous,
    workspaceId: normalized,
    changed: previous !== normalized,
  };
}

export function getProjectArchiveMetadata(
  userId: string,
  projectId: string,
): ProjectArchiveMetadata {
  assertProjectOwner(userId, projectId);
  const row = db
    .prepare(
      `SELECT archived_at, reason
       FROM project_archive_metadata
       WHERE user_id = ? AND project_id = ?`,
    )
    .get(userId, projectId) as { archived_at: number; reason: string | null } | undefined;
  if (!row) {
    return {
      projectId,
      state: "active",
      archivedAt: null,
      reason: null,
    };
  }
  return {
    projectId,
    state: "archived",
    archivedAt: Number(row.archived_at),
    reason: row.reason ?? null,
  };
}

export function archiveProject(
  userId: string,
  projectId: string,
  reason: string | null,
): { archive: ProjectArchiveMetadata; changed: boolean } {
  assertProjectOwner(userId, projectId);
  const existing = getProjectArchiveMetadata(userId, projectId);
  if (existing.state === "archived") {
    return { archive: existing, changed: false };
  }
  const now = Date.now();
  db.prepare(
    `INSERT INTO project_archive_metadata (user_id, project_id, archived_at, reason)
     VALUES (?, ?, ?, ?)`,
  ).run(userId, projectId, now, reason?.trim() || null);
  return {
    archive: getProjectArchiveMetadata(userId, projectId),
    changed: true,
  };
}

export function restoreProject(
  userId: string,
  projectId: string,
): { archive: ProjectArchiveMetadata; changed: boolean } {
  assertProjectOwner(userId, projectId);
  const existing = getProjectArchiveMetadata(userId, projectId);
  if (existing.state === "active") {
    return { archive: existing, changed: false };
  }
  db.prepare(
    "DELETE FROM project_archive_metadata WHERE user_id = ? AND project_id = ?",
  ).run(userId, projectId);
  return {
    archive: getProjectArchiveMetadata(userId, projectId),
    changed: true,
  };
}

export function upsertProjectPmConfig(
  userId: string,
  projectId: string,
  patch: ProjectPmConfigPatch,
): ProjectPmConfig {
  assertProjectOwner(userId, projectId);
  const existing = getOrDefaultProjectPmConfig(userId, projectId);
  const now = Date.now();
  const mode: PmMode =
    patch.mode === "github" || patch.mode === "markdown" ? patch.mode : existing.mode;
  const mdRoot =
    patch.mdRoot !== undefined ? patch.mdRoot.trim() || DEFAULT_MD_ROOT : existing.mdRoot;
  const roadmapPath =
    patch.roadmapPath !== undefined
      ? patch.roadmapPath.trim() || DEFAULT_ROADMAP_PATH
      : existing.roadmapPath;
  const githubRepo =
    patch.githubRepo !== undefined ? (patch.githubRepo?.trim() || null) : existing.githubRepo;
  const githubProjectNumber =
    patch.githubProjectNumber !== undefined
      ? patch.githubProjectNumber
      : existing.githubProjectNumber;
  const syncGitHubBoard =
    patch.syncGitHubBoard !== undefined
      ? Boolean(patch.syncGitHubBoard)
      : Boolean(existing.syncGitHubBoard);
  const branchTemplate =
    patch.branchTemplate !== undefined
      ? patch.branchTemplate.trim() || DEFAULT_BRANCH_TEMPLATE
      : existing.branchTemplate;
  const worktreeRoot =
    patch.worktreeRoot !== undefined
      ? patch.worktreeRoot?.trim() || null
      : existing.worktreeRoot;

  db.prepare(
    `INSERT INTO project_pm_configs (
       user_id, project_id, mode, md_root, roadmap_path, github_repo,
       github_project_number, sync_github_board, branch_template, worktree_root, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, project_id) DO UPDATE SET
       mode = excluded.mode,
       md_root = excluded.md_root,
       roadmap_path = excluded.roadmap_path,
       github_repo = excluded.github_repo,
       github_project_number = excluded.github_project_number,
       sync_github_board = excluded.sync_github_board,
       branch_template = excluded.branch_template,
       worktree_root = excluded.worktree_root,
       updated_at = excluded.updated_at`,
  ).run(
    userId,
    projectId,
    mode,
    mdRoot,
    roadmapPath,
    githubRepo,
    githubProjectNumber,
    syncGitHubBoard ? 1 : 0,
    branchTemplate,
    worktreeRoot,
    existing.createdAt,
    now,
  );
  return getOrDefaultProjectPmConfig(userId, projectId);
}

export function createWorkItemBinding(input: CreateWorkItemBindingInput): WorkItemBinding {
  assertProjectOwner(input.userId, input.projectId);
  const now = Date.now();
  const id = input.id?.trim() || `pmb_${crypto.randomUUID()}`;
  db.prepare(
    `INSERT INTO work_item_bindings (
       id, user_id, project_id, work_item_ref, role, task_workspace_id,
       host_id, session_id, provider, external_ref, branch, worktree_path,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.projectId,
    input.workItemRef.trim(),
    input.role,
    input.taskWorkspaceId ?? null,
    input.hostId ?? null,
    input.sessionId ?? null,
    input.provider ?? null,
    input.externalRef ?? null,
    input.branch ?? null,
    input.worktreePath ?? null,
    now,
    now,
  );
  return getWorkItemBinding(input.userId, id)!;
}

export function getWorkItemBinding(userId: string, id: string): WorkItemBinding | null {
  const row = db
    .prepare(
      `SELECT id, user_id, project_id, work_item_ref, role, task_workspace_id,
              host_id, session_id, provider, external_ref, branch, worktree_path,
              created_at, updated_at
       FROM work_item_bindings
       WHERE user_id = ? AND id = ?`,
    )
    .get(userId, id) as RawBindingRow | undefined;
  return row ? rowToBinding(row) : null;
}

export function listWorkItemBindings(
  userId: string,
  filter: {
    projectId?: string;
    workItemRef?: string;
    taskWorkspaceId?: string;
    sessionId?: string;
  } = {},
): WorkItemBinding[] {
  const clauses = ["user_id = ?"];
  const params: Array<string> = [userId];
  if (filter.projectId) {
    clauses.push("project_id = ?");
    params.push(filter.projectId);
  }
  if (filter.workItemRef) {
    clauses.push("work_item_ref = ?");
    params.push(filter.workItemRef);
  }
  if (filter.taskWorkspaceId) {
    clauses.push("task_workspace_id = ?");
    params.push(filter.taskWorkspaceId);
  }
  if (filter.sessionId) {
    clauses.push("session_id = ?");
    params.push(filter.sessionId);
  }
  const rows = db
    .prepare(
      `SELECT id, user_id, project_id, work_item_ref, role, task_workspace_id,
              host_id, session_id, provider, external_ref, branch, worktree_path,
              created_at, updated_at
       FROM work_item_bindings
       WHERE ${clauses.join(" AND ")}
       ORDER BY updated_at DESC`,
    )
    .all(...params) as unknown as RawBindingRow[];
  return rows.map(rowToBinding);
}

export function updateWorkItemBinding(
  userId: string,
  id: string,
  patch: Partial<Omit<CreateWorkItemBindingInput, "id" | "userId" | "projectId">>,
): WorkItemBinding | null {
  const existing = getWorkItemBinding(userId, id);
  if (!existing) return null;
  const now = Date.now();
  db.prepare(
    `UPDATE work_item_bindings
     SET work_item_ref = ?, role = ?, task_workspace_id = ?, host_id = ?,
         session_id = ?, provider = ?, external_ref = ?, branch = ?, worktree_path = ?,
         updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(
    patch.workItemRef ?? existing.workItemRef,
    patch.role ?? existing.role,
    patch.taskWorkspaceId !== undefined ? patch.taskWorkspaceId : existing.taskWorkspaceId,
    patch.hostId !== undefined ? patch.hostId : existing.hostId,
    patch.sessionId !== undefined ? patch.sessionId : existing.sessionId,
    patch.provider !== undefined ? patch.provider : existing.provider,
    patch.externalRef !== undefined ? patch.externalRef : existing.externalRef,
    patch.branch !== undefined ? patch.branch : existing.branch,
    patch.worktreePath !== undefined ? patch.worktreePath : existing.worktreePath,
    now,
    userId,
    id,
  );
  return getWorkItemBinding(userId, id);
}

export function deleteWorkItemBinding(userId: string, id: string): boolean {
  const res = db
    .prepare("DELETE FROM work_item_bindings WHERE user_id = ? AND id = ?")
    .run(userId, id);
  return Number(res.changes ?? 0) > 0;
}

class McpBindingError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "McpBindingError";
    this.status = status;
    this.code = code;
  }
}
