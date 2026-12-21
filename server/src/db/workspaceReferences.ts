import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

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
  readonly code: "reparent_cycle" | "reparent_conflict" | "reparent_integrity";

  constructor(
    code: "reparent_cycle" | "reparent_conflict" | "reparent_integrity",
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

function validateReparentTarget(
  database: DatabaseSync,
  userId: string,
  sourceId: string,
  targetId: string,
): void {
  if (sourceId === targetId) {
    throw new WorkspaceReferenceError(
      "reparent_cycle",
      "Workspace references cannot be reparented to the same Workspace",
    );
  }
  const source = database
    .prepare("SELECT host_id FROM workspaces WHERE user_id = ? AND id = ?")
    .get(userId, sourceId) as { host_id: string } | undefined;
  const target = database
    .prepare("SELECT host_id, parent_workspace_id FROM workspaces WHERE user_id = ? AND id = ?")
    .get(userId, targetId) as
    | { host_id: string; parent_workspace_id: string | null }
    | undefined;
  if (!source || !target) {
    throw new WorkspaceReferenceError(
      "reparent_conflict",
      "Source or target Workspace no longer exists",
    );
  }
  if (source.host_id !== target.host_id) {
    throw new WorkspaceReferenceError(
      "reparent_conflict",
      "Workspace references can only move within the same Host",
    );
  }
  const visited = new Set<string>();
  let parentId = target.parent_workspace_id;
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
): void {
  validateReparentTarget(database, userId, sourceWorkspaceId, targetWorkspaceId);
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
