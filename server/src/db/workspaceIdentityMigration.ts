import type { DatabaseSync } from "node:sqlite";
import type { HostConfig } from "./hosts.js";
import {
  workspacePathIdentityKey,
} from "../workspacePathIdentity.js";

interface WorkspaceIdentityRow {
  id: string;
  user_id: string;
  project_id: string | null;
  host_id: string;
  cwd: string;
  branch: string | null;
  kind: "checkout" | "worktree";
  parent_workspace_id: string | null;
  created_at: number;
}

interface HostIdentityRow {
  id: string;
  user_id: string;
  config: string;
}

interface MappingIdentityRow {
  id: string;
  workspace_id: string | null;
  host_id: string;
  local_root: string | null;
  host_root: string | null;
  state: string;
  platform: string;
  case_sensitivity: string;
  home_path: string | null;
  verified_at: number | null;
  error_code: string | null;
  error: string | null;
  updated_at: number;
}

function parseHostConfig(raw: string): HostConfig | null {
  try {
    const parsed = JSON.parse(raw) as HostConfig;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function tablesWithWorkspaceColumns(database: DatabaseSync): Array<{
  table: string;
  columns: string[];
}> {
  const looseColumns: Record<string, string[]> = {
    conversation_forks: ["target_workspace_id"],
    conversation_side_chats: ["workspace_id"],
    conversation_state: ["promoted_workspace_id"],
  };
  const tables = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  const result: Array<{ table: string; columns: string[] }> = [];
  for (const { name } of tables) {
    const tableColumns = (
      database.prepare(`PRAGMA table_info(${quoteIdentifier(name)})`).all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    const foreignKeys = database
      .prepare(`PRAGMA foreign_key_list(${quoteIdentifier(name)})`)
      .all() as Array<{ from: string; table: string }>;
    const columns = new Set(
      foreignKeys
        .filter((foreignKey) => foreignKey.table === "workspaces")
        .map((foreignKey) => foreignKey.from),
    );
    for (const column of looseColumns[name] ?? []) {
      if (tableColumns.includes(column)) columns.add(column);
    }
    if (columns.size > 0) result.push({ table: name, columns: [...columns] });
  }
  return result;
}

function mappingRank(mapping: MappingIdentityRow | undefined): number {
  if (!mapping) return 0;
  return mapping.state === "verified" ? 3 : mapping.state === "failed" ? 1 : 2;
}

function keepRank(
  workspace: WorkspaceIdentityRow,
  mapping: MappingIdentityRow | undefined,
): number {
  return (
    mappingRank(mapping) * 10 +
    (workspace.project_id ? 2 : 0) +
    (workspace.kind === "worktree" ? 1 : 0)
  );
}

function mergeMapping(
  database: DatabaseSync,
  loserMapping: MappingIdentityRow | undefined,
  keeperMapping: MappingIdentityRow | undefined,
  keeperId: string,
): MappingIdentityRow | undefined {
  if (!loserMapping) return keeperMapping;
  if (!keeperMapping) {
    database
      .prepare("UPDATE path_mappings SET workspace_id = ? WHERE id = ?")
      .run(keeperId, loserMapping.id);
    return { ...loserMapping, workspace_id: keeperId };
  }
  if (mappingRank(loserMapping) > mappingRank(keeperMapping)) {
    database
      .prepare(
        `UPDATE path_mappings
         SET host_id = ?, local_root = ?, host_root = ?, state = ?, platform = ?,
             case_sensitivity = ?, home_path = ?, verified_at = ?, error_code = ?,
             error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        loserMapping.host_id,
        loserMapping.local_root,
        loserMapping.host_root,
        loserMapping.state,
        loserMapping.platform,
        loserMapping.case_sensitivity,
        loserMapping.home_path,
        loserMapping.verified_at,
        loserMapping.error_code,
        loserMapping.error,
        loserMapping.updated_at,
        keeperMapping.id,
      );
    keeperMapping = { ...loserMapping, id: keeperMapping.id, workspace_id: keeperId };
  }
  database.prepare("DELETE FROM path_mappings WHERE id = ?").run(loserMapping.id);
  return keeperMapping;
}

function reconcileDuplicateGroup(
  database: DatabaseSync,
  group: WorkspaceIdentityRow[],
  mappings: Map<string, MappingIdentityRow>,
): void {
  const ranked = group
    .slice()
    .sort(
      (left, right) =>
        keepRank(right, mappings.get(right.id)) -
          keepRank(left, mappings.get(left.id)) ||
        left.created_at - right.created_at ||
        left.id.localeCompare(right.id),
    );
  const keeper = ranked[0]!;
  const loserIds = new Set(ranked.slice(1).map((entry) => entry.id));
  let projectId = keeper.project_id;
  let branch = keeper.branch;
  let kind = keeper.kind;
  let parentWorkspaceId = keeper.parent_workspace_id;

  for (const loser of ranked.slice(1)) {
    projectId ??= loser.project_id;
    branch ??= loser.branch;
    if (kind !== "worktree" && loser.kind === "worktree") kind = "worktree";
    if (!parentWorkspaceId || loserIds.has(parentWorkspaceId)) {
      parentWorkspaceId = loser.parent_workspace_id;
    }
  }
  if (parentWorkspaceId && parentWorkspaceId === keeper.id) parentWorkspaceId = null;
  if (parentWorkspaceId && loserIds.has(parentWorkspaceId)) parentWorkspaceId = null;

  database
    .prepare(
      `UPDATE workspaces
       SET project_id = ?, branch = ?, kind = ?, parent_workspace_id = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(projectId, branch, kind, parentWorkspaceId, Date.now(), keeper.id);

  let keeperMapping = mappings.get(keeper.id);
  for (const loser of ranked.slice(1)) {
    keeperMapping = mergeMapping(
      database,
      mappings.get(loser.id),
      keeperMapping,
      keeper.id,
    );
  }

  for (const { table, columns } of tablesWithWorkspaceColumns(database)) {
    if (table === "path_mappings") continue;
    for (const column of columns) {
      const sql = `UPDATE ${quoteIdentifier(table)} SET ${quoteIdentifier(column)} = ? WHERE ${quoteIdentifier(column)} = ?`;
      for (const loser of ranked.slice(1)) {
        database.prepare(sql).run(keeper.id, loser.id);
      }
    }
  }

  for (const loser of ranked.slice(1)) {
    database.prepare("DELETE FROM workspaces WHERE id = ?").run(loser.id);
  }
}

/**
 * Collapse legacy rows that represent the same canonical root on one Host.
 * References are moved to the retained Workspace before deleting a duplicate;
 * verified mappings and project bindings influence which row wins. The oldest
 * stable Workspace ID breaks ties.
 */
export function reconcileWorkspaceIdentities(
  database: DatabaseSync,
  filter?: { userId: string; hostId: string },
): void {
  const run = () => {
    const hosts = database
      .prepare("SELECT id, user_id, config FROM hosts")
      .all() as unknown as HostIdentityRow[];
    const hostConfigById = new Map<string, HostConfig | null>();
    for (const host of hosts) {
      hostConfigById.set(`${host.user_id}\0${host.id}`, parseHostConfig(host.config));
    }
    const workspaces = database
      .prepare(
        `SELECT id, user_id, project_id, host_id, cwd, branch, kind,
                parent_workspace_id, created_at
         FROM workspaces
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as unknown as WorkspaceIdentityRow[];
    const mappings = database
      .prepare(
        `SELECT id, workspace_id, host_id, local_root, host_root, state, platform,
                case_sensitivity, home_path, verified_at, error_code, error, updated_at
         FROM path_mappings`,
      )
      .all() as unknown as MappingIdentityRow[];
    const mappingByWorkspace = new Map<string, MappingIdentityRow>();
    for (const mapping of mappings) {
      if (mapping.workspace_id) mappingByWorkspace.set(mapping.workspace_id, mapping);
    }

    const groups = new Map<string, WorkspaceIdentityRow[]>();
    for (const workspace of workspaces) {
      if (
        filter &&
        (workspace.user_id !== filter.userId || workspace.host_id !== filter.hostId)
      ) {
        continue;
      }
      const config = hostConfigById.get(`${workspace.user_id}\0${workspace.host_id}`) ?? null;
      const mapping = mappingByWorkspace.get(workspace.id);
      const effectiveCwd =
        mapping?.state === "verified" && mapping.host_root
          ? mapping.host_root
          : workspace.cwd;
      const key = `${workspace.user_id}\0${workspacePathIdentityKey(
        workspace.host_id,
        effectiveCwd,
        config,
      )}`;
      const group = groups.get(key) ?? [];
      group.push(workspace);
      groups.set(key, group);
    }

    for (const group of groups.values()) {
      if (group.length > 1) {
        reconcileDuplicateGroup(database, group, mappingByWorkspace);
      }
    }
  };

  if (database.isTransaction) {
    run();
    return;
  }
  database.exec("BEGIN IMMEDIATE");
  try {
    run();
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      /* preserve the original migration error */
    }
    throw error;
  }
}
