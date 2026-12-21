import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { HostConfig } from "./hosts.js";
import { workspacePathIdentity } from "../workspacePathIdentity.js";

export interface WorkspaceReferenceColumn {
  table: string;
  column: string;
  hasUserId: boolean;
}

export interface WorkspaceReferenceSnapshot {
  revision: "workspace-reference-snapshot-v1";
  workspaceId: string;
  fingerprint: string;
  totalReferences: number;
  references: Array<{
    table: string;
    column: string;
    count: number;
  }>;
  childWorkspaceIds: string[];
  requiresResolution: boolean;
  allowedResolution: "explicit_reparent";
}

export class WorkspaceReferenceError extends Error {
  readonly code:
    | "reparent_cycle"
    | "reparent_conflict"
    | "reparent_integrity"
    | "reparent_project_conflict"
    | "reparent_target_not_canonical";

  constructor(
    code:
      | "reparent_cycle"
      | "reparent_conflict"
      | "reparent_integrity"
      | "reparent_project_conflict"
      | "reparent_target_not_canonical",
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceReferenceError";
    this.code = code;
  }
}

const LOOSE_WORKSPACE_COLUMNS: Record<string, string[]> = {
  conversation_forks: ["target_workspace_id"],
  conversation_side_chats: ["workspace_id"],
  conversation_state: ["promoted_workspace_id"],
  project_pm_configs: ["definition_workspace_id"],
};

export function quoteSqlIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function tableInfo(
  database: DatabaseSync,
  table: string,
): Array<{ name: string; pk: number }> {
  return database
    .prepare(`PRAGMA table_info(${quoteSqlIdentifier(table)})`)
    .all() as Array<{ name: string; pk: number }>;
}

export function workspaceReferenceColumns(
  database: DatabaseSync,
): WorkspaceReferenceColumn[] {
  const tables = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  const result: WorkspaceReferenceColumn[] = [];
  for (const { name } of tables) {
    if (name === "workspaces" || name === "path_mappings") continue;
    const columns = tableInfo(database, name).map((column) => column.name);
    const foreignKeys = database
      .prepare(`PRAGMA foreign_key_list(${quoteSqlIdentifier(name)})`)
      .all() as Array<{ from: string; table: string }>;
    const referenced = new Set(
      foreignKeys
        .filter((foreignKey) => foreignKey.table === "workspaces")
        .map((foreignKey) => foreignKey.from),
    );
    for (const column of LOOSE_WORKSPACE_COLUMNS[name] ?? []) {
      if (columns.includes(column)) referenced.add(column);
    }
    for (const column of referenced) {
      result.push({
        table: name,
        column,
        hasUserId: columns.includes("user_id"),
      });
    }
  }
  return result.sort(
    (left, right) =>
      left.table.localeCompare(right.table) || left.column.localeCompare(right.column),
  );
}

function referenceRowKeys(
  database: DatabaseSync,
  reference: WorkspaceReferenceColumn,
  userId: string,
  workspaceId: string,
): string[] {
  const info = tableInfo(database, reference.table);
  const primaryKey = info
    .filter((column) => Number(column.pk) > 0)
    .sort((left, right) => left.pk - right.pk)
    .map((column) => column.name);
  const selected = primaryKey.length > 0 ? primaryKey : ["rowid"];
  const selectList = selected.map(quoteSqlIdentifier).join(", ");
  const userClause = reference.hasUserId ? " AND user_id = ?" : "";
  const rows = database
    .prepare(
      `SELECT ${selectList} FROM ${quoteSqlIdentifier(reference.table)}
       WHERE ${quoteSqlIdentifier(reference.column)} = ?${userClause}`,
    )
    .all(...(reference.hasUserId ? [workspaceId, userId] : [workspaceId])) as Array<
    Record<string, unknown>
  >;
  return rows
    .map((row) => JSON.stringify(selected.map((column) => row[column])))
    .sort();
}

function referenceCounts(
  database: DatabaseSync,
  references: WorkspaceReferenceColumn[],
  userId: string,
  workspaceId: string,
): Array<{ reference: WorkspaceReferenceColumn; count: number; rowKeys: string[] }> {
  return references.map((reference) => {
    const rowKeys = referenceRowKeys(database, reference, userId, workspaceId);
    return { reference, count: rowKeys.length, rowKeys };
  });
}

export function workspaceReferenceCounts(
  database: DatabaseSync,
  userId: string,
  workspaceId: string,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of referenceCounts(
    database,
    workspaceReferenceColumns(database),
    userId,
    workspaceId,
  )) {
    if (entry.count > 0) {
      counts[`${entry.reference.table}.${entry.reference.column}`] = entry.count;
    }
  }
  const rows = database
    .prepare(
      `SELECT id FROM workspaces
       WHERE parent_workspace_id = ? AND user_id = ? ORDER BY id`,
    )
    .all(workspaceId, userId) as Array<{ id: string }>;
  if (rows.length > 0) counts["workspaces.parent_workspace_id"] = rows.length;
  return counts;
}

export function workspaceReferenceSnapshot(
  database: DatabaseSync,
  userId: string,
  workspaceId: string,
): WorkspaceReferenceSnapshot | null {
  const workspace = database
    .prepare(
      `SELECT id, host_id, project_id, cwd, branch, kind, parent_workspace_id, updated_at
       FROM workspaces WHERE user_id = ? AND id = ?`,
    )
    .get(userId, workspaceId) as
    | {
        id: string;
        host_id: string;
        project_id: string | null;
        cwd: string;
        branch: string | null;
        kind: string;
        parent_workspace_id: string | null;
        updated_at: number;
      }
    | undefined;
  if (!workspace) return null;
  const references = referenceCounts(
    database,
    workspaceReferenceColumns(database),
    userId,
    workspaceId,
  );
  const children = database
    .prepare(
      `SELECT id FROM workspaces
       WHERE parent_workspace_id = ? AND user_id = ? ORDER BY id`,
    )
    .all(workspaceId, userId) as Array<{ id: string }>;
  const hostRevision = database
    .prepare(
      `SELECT config, updated_at FROM hosts
       WHERE user_id = ? AND id = ?`,
    )
    .get(userId, workspace.host_id) as
    | { config: string; updated_at: number }
    | undefined;
  const mappingRevision = database
    .prepare(
      `SELECT id, host_id, host_root, state, platform, case_sensitivity,
              home_path, verified_at, error_code, updated_at
       FROM path_mappings
       WHERE user_id = ? AND workspace_id = ?
       ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(userId, workspace.id) as Record<string, unknown> | undefined;
  const hash = crypto.createHash("sha256");
  hash.update(
    JSON.stringify([
      "workspace-reference-snapshot-v1",
      workspace.id,
      workspace.host_id,
      workspace.project_id,
      workspace.cwd,
      workspace.branch,
      workspace.kind,
      workspace.parent_workspace_id,
      Number(workspace.updated_at),
    ]),
  );
  hash.update(
    JSON.stringify([
      "host-revision",
      hostRevision?.config ?? null,
      hostRevision ? Number(hostRevision.updated_at) : null,
    ]),
  );
  hash.update(JSON.stringify(["mapping-revision", mappingRevision ?? null]));
  for (const entry of references) {
    hash.update(
      JSON.stringify([
        entry.reference.table,
        entry.reference.column,
        entry.rowKeys,
      ]),
    );
  }
  hash.update(JSON.stringify(["children", children.map((child) => child.id)]));
  const visible = references
    .filter((entry) => entry.count > 0)
    .map((entry) => ({
      table: entry.reference.table,
      column: entry.reference.column,
      count: entry.count,
    }));
  const totalReferences =
    visible.reduce((total, entry) => total + entry.count, 0) + children.length;
  return {
    revision: "workspace-reference-snapshot-v1",
    workspaceId,
    fingerprint: hash.digest("hex"),
    totalReferences,
    references: visible,
    childWorkspaceIds: children.map((child) => child.id),
    requiresResolution: totalReferences > 0,
    allowedResolution: "explicit_reparent",
  };
}

interface WorkspaceReparentState {
  id: string;
  hostId: string;
  projectId: string | null;
  root: string;
  canonicalScope: string | null;
  parentWorkspaceId: string | null;
}

type WorkspaceReparentTargetState = WorkspaceReparentState;

function parseHostConfig(raw: string): HostConfig | null {
  try {
    const parsed = JSON.parse(raw) as HostConfig;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function reparentState(
  database: DatabaseSync,
  userId: string,
  workspaceId: string,
): WorkspaceReparentState | null {
  const workspace = database
    .prepare(
      `SELECT id, host_id, project_id, cwd, parent_workspace_id
       FROM workspaces WHERE user_id = ? AND id = ?`,
    )
    .get(userId, workspaceId) as
    | {
        id: string;
        host_id: string;
        project_id: string | null;
        cwd: string;
        parent_workspace_id: string | null;
      }
    | undefined;
  if (!workspace) return null;
  const host = database
    .prepare("SELECT config FROM hosts WHERE user_id = ? AND id = ?")
    .get(userId, workspace.host_id) as { config: string } | undefined;
  const mapping = database
    .prepare(
      `SELECT host_root, state, platform, case_sensitivity
       FROM path_mappings
       WHERE user_id = ? AND workspace_id = ?
       ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(userId, workspace.id) as
    | {
        host_root: string | null;
        state: string;
        platform: string;
        case_sensitivity: string;
      }
    | undefined;
  const hostConfig = host ? parseHostConfig(host.config) : null;
  const verifiedRoot =
    mapping?.state === "verified" && mapping.host_root ? mapping.host_root : null;
  const identity = verifiedRoot
    ? workspacePathIdentity(verifiedRoot, hostConfig, {
        state: mapping!.state,
        hostRoot: mapping!.host_root,
        platform: mapping!.platform as HostConfig["platform"],
        caseSensitivity: mapping!.case_sensitivity as HostConfig["caseSensitivity"],
      })
    : null;
  return {
    id: workspace.id,
    hostId: workspace.host_id,
    projectId: workspace.project_id,
    root: verifiedRoot ?? workspace.cwd,
    canonicalScope: identity?.scopeKey ?? null,
    parentWorkspaceId: workspace.parent_workspace_id,
  };
}

function validateReparentTarget(
  database: DatabaseSync,
  userId: string,
  sourceId: string,
  targetId: string,
  options: { requireVerifiedAliases?: boolean },
): WorkspaceReparentTargetState {
  if (sourceId === targetId) {
    throw new WorkspaceReferenceError(
      "reparent_cycle",
      "Workspace references cannot be reparented to the same Workspace",
    );
  }
  const source = reparentState(database, userId, sourceId);
  const target = reparentState(database, userId, targetId);
  if (!source || !target) {
    throw new WorkspaceReferenceError(
      "reparent_conflict",
      "Source or target Workspace no longer exists",
    );
  }
  if (source.hostId !== target.hostId) {
    throw new WorkspaceReferenceError(
      "reparent_conflict",
      "Workspace references can only move within the same Host",
    );
  }
  if (source.projectId && target.projectId && source.projectId !== target.projectId) {
    throw new WorkspaceReferenceError(
      "reparent_project_conflict",
      "Source and target Workspaces belong to different Projects",
    );
  }
  if (
    options.requireVerifiedAliases !== false &&
    (!source.canonicalScope ||
      !target.canonicalScope ||
      source.canonicalScope !== target.canonicalScope)
  ) {
    throw new WorkspaceReferenceError(
      "reparent_target_not_canonical",
      "The target Workspace must be a verified canonical alias of the source root",
    );
  }
  const visited = new Set<string>();
  let parentId = target.parentWorkspaceId;
  while (parentId) {
    if (parentId === sourceId || visited.has(parentId)) {
      throw new WorkspaceReferenceError(
        "reparent_cycle",
        "Reparent target would create a Workspace cycle",
      );
    }
    visited.add(parentId);
    parentId =
      (
        database
          .prepare("SELECT parent_workspace_id FROM workspaces WHERE user_id = ? AND id = ?")
          .get(userId, parentId) as { parent_workspace_id: string | null } | undefined
      )?.parent_workspace_id ?? null;
  }
  return target;
}

export function workspaceReparentTargetIds(
  database: DatabaseSync,
  userId: string,
  sourceId: string,
): string[] {
  const source = reparentState(database, userId, sourceId);
  if (!source) return [];
  const candidates = database
    .prepare(
      `SELECT id FROM workspaces
       WHERE user_id = ? AND host_id = ? AND id <> ?
       ORDER BY created_at, id`,
    )
    .all(userId, source.hostId, sourceId) as Array<{ id: string }>;
  const eligible: string[] = [];
  for (const candidate of candidates) {
    try {
      validateReparentTarget(database, userId, sourceId, candidate.id, {
        requireVerifiedAliases: true,
      });
      eligible.push(candidate.id);
    } catch (error) {
      if (!(error instanceof WorkspaceReferenceError)) throw error;
    }
  }
  return eligible;
}

/**
 * Move every durable reference from one Workspace to another on the same Host.
 * Callers must hold an immediate transaction and delete the source only after
 * the returned snapshot proves no reference remains.
 */
export function reparentWorkspaceReferences(
  database: DatabaseSync,
  userId: string,
  sourceWorkspaceId: string,
  targetWorkspaceId: string,
  options: { requireVerifiedAliases?: boolean } = {},
): void {
  const source = reparentState(database, userId, sourceWorkspaceId);
  const target = validateReparentTarget(
    database,
    userId,
    sourceWorkspaceId,
    targetWorkspaceId,
    options,
  );
  if (!source) {
    throw new WorkspaceReferenceError(
      "reparent_conflict",
      "Source or target Workspace no longer exists",
    );
  }
  try {
    database
      .prepare(
        `UPDATE workspaces SET parent_workspace_id = ?
         WHERE parent_workspace_id = ? AND user_id = ? AND id <> ?`,
      )
      .run(targetWorkspaceId, sourceWorkspaceId, userId, targetWorkspaceId);
    for (const reference of workspaceReferenceColumns(database)) {
      const userClause = reference.hasUserId ? " AND user_id = ?" : "";
      database
        .prepare(
          `UPDATE ${quoteSqlIdentifier(reference.table)}
           SET ${quoteSqlIdentifier(reference.column)} = ?
           WHERE ${quoteSqlIdentifier(reference.column)} = ?${userClause}`,
        )
        .run(
          ...(reference.hasUserId
            ? [targetWorkspaceId, sourceWorkspaceId, userId]
            : [targetWorkspaceId, sourceWorkspaceId]),
        );
    }
    if (!target.projectId && source.projectId) {
      database
        .prepare(
          `UPDATE workspaces SET project_id = ?, updated_at = ?
           WHERE user_id = ? AND id = ?`,
        )
        .run(source.projectId, Date.now(), userId, target.id);
      target.projectId = source.projectId;
    }
    database
      .prepare(
        `UPDATE delegations SET target_workspace_root = ?
         WHERE user_id = ? AND target_workspace_id = ?`,
      )
      .run(target.root, userId, target.id);
    if (tableInfo(database, "conversation_state").some((column) => column.name === "promoted_project_id")) {
      database
        .prepare(
          `UPDATE conversation_state SET promoted_project_id = ?
           WHERE user_id = ? AND promoted_workspace_id = ?`,
        )
        .run(target.projectId, userId, target.id);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/UNIQUE constraint failed/i.test(message)) {
      throw new WorkspaceReferenceError(
        "reparent_conflict",
        "Workspace references conflict with the target Workspace",
      );
    }
    throw error;
  }
  const remaining = workspaceReferenceSnapshot(database, userId, sourceWorkspaceId);
  if (!remaining) {
    throw new WorkspaceReferenceError(
      "reparent_conflict",
      "Source Workspace disappeared during reference reparenting",
    );
  }
  if (remaining.totalReferences !== 0) {
    throw new WorkspaceReferenceError(
      "reparent_integrity",
      "Durable Workspace references remain after reparenting",
    );
  }
}
