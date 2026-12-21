import type { DatabaseSync } from "node:sqlite";
import type { HostConfig } from "./hosts.js";
import {
  workspacePathIdentityForMapping,
  workspacePathIdentityKey,
  type WorkspacePathIdentity,
} from "../workspacePathIdentity.js";

export interface WorkspaceIdentityReconcileOptions {
  userId?: string;
  hostId?: string;
}

export interface WorkspaceIdentityConflict {
  hostId: string;
  canonicalPath: string;
  workspaceIds: string[];
  reasons: string[];
}

export interface WorkspaceIdentityReconcileResult {
  reconciledGroups: number;
  removedWorkspaceIds: string[];
  conflicts: WorkspaceIdentityConflict[];
}

export interface WorkspaceIdentityAuditGroup {
  kind: "same_host_duplicate" | "cross_host_match";
  identityScope: string;
  canonicalPath: string;
  hostIds: string[];
  workspaceIds: string[];
  keeperWorkspaceId: string | null;
  conflictReasons: string[];
  autoMergeAllowed: boolean;
  referenceCounts: Record<string, Record<string, number>>;
}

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
  user_id: string;
  workspace_id: string | null;
  host_root: string | null;
  state: string;
  platform: string;
  case_sensitivity: string;
  updated_at: number;
}

interface WorkspaceReferenceColumn {
  table: string;
  column: string;
  hasUserId: boolean;
}

interface IdentityCandidate {
  workspace: WorkspaceIdentityRow;
  mapping: MappingIdentityRow | undefined;
  identity: WorkspacePathIdentity;
  key: string;
}

const LOOSE_WORKSPACE_COLUMNS: Record<string, string[]> = {
  conversation_forks: ["target_workspace_id"],
  conversation_side_chats: ["workspace_id"],
  conversation_state: ["promoted_workspace_id"],
  project_pm_configs: ["definition_workspace_id"],
};

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function parseHostConfig(raw: string): HostConfig | null {
  try {
    const parsed = JSON.parse(raw) as HostConfig;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function tableColumns(database: DatabaseSync, table: string): string[] {
  return (
    database.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as Array<{
      name: string;
    }>
  ).map((column) => column.name);
}

function workspaceReferenceColumns(database: DatabaseSync): WorkspaceReferenceColumn[] {
  const tables = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  const result: WorkspaceReferenceColumn[] = [];
  for (const { name } of tables) {
    if (name === "workspaces" || name === "path_mappings") continue;
    const columns = tableColumns(database, name);
    const foreignKeys = database
      .prepare(`PRAGMA foreign_key_list(${quoteIdentifier(name)})`)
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

function mappingRank(mapping: MappingIdentityRow | undefined): number {
  if (!mapping) return 0;
  return mapping.state === "verified" ? 3 : mapping.state === "unverified" ? 2 : 1;
}

function identityFor(
  workspace: WorkspaceIdentityRow,
  hostConfig: HostConfig | null,
  mapping: MappingIdentityRow | undefined,
): WorkspacePathIdentity {
  return workspacePathIdentityForMapping(workspace.cwd, hostConfig, {
    state: mapping?.state ?? "missing",
    hostRoot: mapping?.host_root ?? null,
    platform: mapping?.platform as HostConfig["platform"],
    caseSensitivity: mapping?.case_sensitivity as HostConfig["caseSensitivity"],
  });
}

function loadCandidates(
  database: DatabaseSync,
  options: WorkspaceIdentityReconcileOptions,
): IdentityCandidate[] {
  const hosts = database
    .prepare("SELECT id, user_id, config FROM hosts ORDER BY user_id, id")
    .all() as unknown as HostIdentityRow[];
  const hostConfigs = new Map<string, HostConfig | null>();
  for (const host of hosts) {
    hostConfigs.set(`${host.user_id}\0${host.id}`, parseHostConfig(host.config));
  }
  const workspaces = database
    .prepare(
      `SELECT id, user_id, project_id, host_id, cwd, branch, kind,
              parent_workspace_id, created_at
       FROM workspaces
       ORDER BY user_id, host_id, created_at, id`,
    )
    .all() as unknown as WorkspaceIdentityRow[];
  const mappings = database
    .prepare(
      `SELECT id, user_id, workspace_id, host_root, state, platform,
              case_sensitivity, updated_at
       FROM path_mappings
       WHERE workspace_id IS NOT NULL`,
    )
    .all() as unknown as MappingIdentityRow[];
  const mappingByWorkspace = new Map(
    mappings.map((mapping) => [
      `${mapping.user_id}\0${mapping.workspace_id}`,
      mapping,
    ]),
  );
  const candidates: IdentityCandidate[] = [];
  for (const workspace of workspaces) {
    if (options.userId && workspace.user_id !== options.userId) continue;
    if (options.hostId && workspace.host_id !== options.hostId) continue;
    const mapping = mappingByWorkspace.get(`${workspace.user_id}\0${workspace.id}`);
    const hostConfig = hostConfigs.get(`${workspace.user_id}\0${workspace.host_id}`) ?? null;
    const identity = identityFor(workspace, hostConfig, mapping);
    candidates.push({
      workspace,
      mapping,
      identity,
      key: `${workspace.user_id}\0${workspacePathIdentityKey(workspace.host_id, identity)}`,
    });
  }
  return candidates;
}

function groupConflicts(group: IdentityCandidate[]): string[] {
  const conflicts: string[] = [];
  const projectIds = new Set(
    group
      .map((candidate) => candidate.workspace.project_id)
      .filter((value): value is string => Boolean(value)),
  );
  const branches = new Set(
    group
      .map((candidate) => candidate.workspace.branch)
      .filter((value): value is string => Boolean(value)),
  );
  const kinds = new Set(group.map((candidate) => candidate.workspace.kind));
  const parents = new Set(
    group
      .map((candidate) => candidate.workspace.parent_workspace_id)
      .filter((value): value is string => Boolean(value)),
  );
  if (projectIds.size > 1) conflicts.push("project_conflict");
  if (branches.size > 1) conflicts.push("branch_conflict");
  if (kinds.size > 1) conflicts.push("kind_conflict");
  if (parents.size > 1) conflicts.push("parent_conflict");
  const memberIds = new Set(group.map((candidate) => candidate.workspace.id));
  if ([...parents].some((parentId) => memberIds.has(parentId))) {
    conflicts.push("cyclic_duplicate_parent");
  }
  return conflicts;
}

function candidateRank(candidate: IdentityCandidate): [number, number, number, string] {
  return [
    mappingRank(candidate.mapping),
    candidate.workspace.project_id ? 1 : 0,
    -candidate.workspace.created_at,
    candidate.workspace.id,
  ];
}

function compareCandidates(left: IdentityCandidate, right: IdentityCandidate): number {
  const leftRank = candidateRank(left);
  const rightRank = candidateRank(right);
  if (leftRank[0] !== rightRank[0]) return rightRank[0] - leftRank[0];
  if (leftRank[1] !== rightRank[1]) return rightRank[1] - leftRank[1];
  if (leftRank[2] !== rightRank[2]) return rightRank[2] - leftRank[2];
  return leftRank[3].localeCompare(rightRank[3]);
}

function mergePathMapping(
  database: DatabaseSync,
  group: IdentityCandidate[],
  keeperId: string,
): void {
  const withMappings = group
    .filter(
      (candidate): candidate is IdentityCandidate & { mapping: MappingIdentityRow } =>
        candidate.mapping !== undefined,
    )
    .slice()
    .sort(
      (left, right) =>
        mappingRank(right.mapping) - mappingRank(left.mapping) ||
        right.mapping.updated_at - left.mapping.updated_at ||
        left.mapping.id.localeCompare(right.mapping.id),
    );
  if (withMappings.length === 0) return;
  const best = withMappings[0]!;
  const keeperMapping = withMappings.find(
    (candidate) => candidate.workspace.id === keeperId,
  )?.mapping;
  if (best.mapping.id !== keeperMapping?.id) {
    if (keeperMapping) {
      database.prepare("DELETE FROM path_mappings WHERE id = ?").run(keeperMapping.id);
    }
    database
      .prepare("UPDATE path_mappings SET workspace_id = ? WHERE id = ?")
      .run(keeperId, best.mapping.id);
  }
  for (const candidate of withMappings) {
    if (candidate.mapping.id === keeperMapping?.id || candidate.mapping.id === best.mapping.id) {
      continue;
    }
    database.prepare("DELETE FROM path_mappings WHERE id = ?").run(candidate.mapping.id);
  }
}

function mergeReferences(
  database: DatabaseSync,
  group: IdentityCandidate[],
  keeperId: string,
  userId: string,
): void {
  const loserIds = group
    .map((candidate) => candidate.workspace.id)
    .filter((id) => id !== keeperId);
  if (loserIds.length === 0) return;

  for (const loserId of loserIds) {
    database
      .prepare(
        `UPDATE workspaces
         SET parent_workspace_id = ?
         WHERE parent_workspace_id = ? AND id <> ? AND user_id = ?`,
      )
      .run(keeperId, loserId, keeperId, userId);
  }

  mergePathMapping(database, group, keeperId);

  for (const reference of workspaceReferenceColumns(database)) {
    const table = quoteIdentifier(reference.table);
    const column = quoteIdentifier(reference.column);
    for (const loserId of loserIds) {
      database
        .prepare(
          `UPDATE ${table} SET ${column} = ?
           WHERE ${column} = ?${reference.hasUserId ? " AND user_id = ?" : ""}`,
        )
        .run(...(reference.hasUserId ? [keeperId, loserId, userId] : [keeperId, loserId]));
    }
  }
}

function mergeGroup(
  database: DatabaseSync,
  group: IdentityCandidate[],
  keeperId: string,
  userId: string,
): void {
  const keeper = group.find((candidate) => candidate.workspace.id === keeperId)!.workspace;
  const projectId =
    keeper.project_id ??
    group.find((candidate) => candidate.workspace.project_id)?.workspace.project_id ??
    null;
  const branch =
    keeper.branch ??
    group.find((candidate) => candidate.workspace.branch)?.workspace.branch ??
    null;
  const parentWorkspaceId =
    keeper.parent_workspace_id ??
    group.find((candidate) => candidate.workspace.parent_workspace_id)?.workspace
      .parent_workspace_id ??
    null;
  database
    .prepare(
      `UPDATE workspaces
       SET project_id = ?, branch = ?, parent_workspace_id = ?, updated_at = ?
       WHERE user_id = ? AND id = ?`,
    )
    .run(projectId, branch, parentWorkspaceId, Date.now(), userId, keeperId);

  mergeReferences(database, group, keeperId, userId);
  for (const candidate of group) {
    if (candidate.workspace.id === keeperId) continue;
    database
      .prepare("DELETE FROM workspaces WHERE user_id = ? AND id = ?")
      .run(userId, candidate.workspace.id);
  }
}

function runTransaction<T>(database: DatabaseSync, operation: () => T): T {
  if (database.isTransaction) return operation();
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      /* Preserve the original migration error. */
    }
    throw error;
  }
}

export function reconcileWorkspaceIdentities(
  database: DatabaseSync,
  options: WorkspaceIdentityReconcileOptions = {},
): WorkspaceIdentityReconcileResult {
  return runTransaction(database, () => {
    const result: WorkspaceIdentityReconcileResult = {
      reconciledGroups: 0,
      removedWorkspaceIds: [],
      conflicts: [],
    };
    const candidates = loadCandidates(database, options);
    const groups = new Map<string, IdentityCandidate[]>();
    for (const candidate of candidates) {
      const group = groups.get(candidate.key) ?? [];
      group.push(candidate);
      groups.set(candidate.key, group);
    }
    let savepointCounter = 0;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const first = group[0]!;
      const conflicts = groupConflicts(group);
      if (conflicts.length > 0) {
        result.conflicts.push({
          hostId: first.workspace.host_id,
          canonicalPath: first.identity.comparablePath,
          workspaceIds: group.map((candidate) => candidate.workspace.id),
          reasons: conflicts,
        });
        continue;
      }
      const ordered = group.slice().sort(compareCandidates);
      const keeper = ordered[0]!;
      const savepoint = `workspace_identity_${savepointCounter++}`;
      database.exec(`SAVEPOINT ${savepoint}`);
      try {
        mergeGroup(database, ordered, keeper.workspace.id, keeper.workspace.user_id);
        database.exec(`RELEASE SAVEPOINT ${savepoint}`);
        result.reconciledGroups += 1;
        for (const candidate of ordered.slice(1)) {
          result.removedWorkspaceIds.push(candidate.workspace.id);
        }
      } catch {
        database.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        database.exec(`RELEASE SAVEPOINT ${savepoint}`);
        result.conflicts.push({
          hostId: first.workspace.host_id,
          canonicalPath: first.identity.comparablePath,
          workspaceIds: ordered.map((candidate) => candidate.workspace.id),
          reasons: ["reference_conflict"],
        });
      }
    }
    return result;
  });
}

export function workspaceReferenceCounts(
  database: DatabaseSync,
  userId: string,
  workspaceId: string,
): Record<string, number> {
  const counts: Record<string, number> = {};
  const references = workspaceReferenceColumns(database);
  for (const reference of references) {
    const label = `${reference.table}.${reference.column}`;
    const row = database
      .prepare(
        `SELECT COUNT(*) AS count FROM ${quoteIdentifier(reference.table)}
         WHERE ${quoteIdentifier(reference.column)} = ?${reference.hasUserId ? " AND user_id = ?" : ""}`,
      )
      .get(...(reference.hasUserId ? [workspaceId, userId] : [workspaceId])) as
      | { count?: number }
      | undefined;
    if (Number(row?.count ?? 0) > 0) counts[label] = Number(row?.count ?? 0);
  }
  const children = database
    .prepare(
      `SELECT COUNT(*) AS count FROM workspaces
       WHERE parent_workspace_id = ? AND user_id = ?`,
    )
    .get(workspaceId, userId) as { count?: number } | undefined;
  if (Number(children?.count ?? 0) > 0) {
    counts["workspaces.parent_workspace_id"] = Number(children?.count ?? 0);
  }
  return counts;
}

export function auditWorkspaceIdentities(
  database: DatabaseSync,
  userId: string,
): WorkspaceIdentityAuditGroup[] {
  const candidates = loadCandidates(database, { userId });
  const sameHost = new Map<string, IdentityCandidate[]>();
  const crossHost = new Map<string, IdentityCandidate[]>();
  for (const candidate of candidates) {
    const sameHostGroup = sameHost.get(candidate.key) ?? [];
    sameHostGroup.push(candidate);
    sameHost.set(candidate.key, sameHostGroup);
    const crossHostKey = candidate.identity.scopeKey;
    const crossHostGroup = crossHost.get(crossHostKey) ?? [];
    crossHostGroup.push(candidate);
    crossHost.set(crossHostKey, crossHostGroup);
  }
  const audit: WorkspaceIdentityAuditGroup[] = [];
  for (const group of sameHost.values()) {
    if (group.length < 2) continue;
    const ordered = group.slice().sort(compareCandidates);
    audit.push({
      kind: "same_host_duplicate",
      identityScope: group[0]!.identity.scopeKey,
      canonicalPath: group[0]!.identity.comparablePath,
      hostIds: [...new Set(group.map((candidate) => candidate.workspace.host_id))],
      workspaceIds: ordered.map((candidate) => candidate.workspace.id),
      keeperWorkspaceId: ordered[0]!.workspace.id,
      conflictReasons: groupConflicts(group),
      autoMergeAllowed: groupConflicts(group).length === 0,
      referenceCounts: Object.fromEntries(
        ordered.map((candidate) => [
          candidate.workspace.id,
          workspaceReferenceCounts(database, userId, candidate.workspace.id),
        ]),
      ),
    });
  }
  for (const group of crossHost.values()) {
    if (group.length < 2 || new Set(group.map((candidate) => candidate.workspace.host_id)).size < 2) {
      continue;
    }
    audit.push({
      kind: "cross_host_match",
      identityScope: group[0]!.identity.scopeKey,
      canonicalPath: group[0]!.identity.comparablePath,
      hostIds: [...new Set(group.map((candidate) => candidate.workspace.host_id))].sort(),
      workspaceIds: group.map((candidate) => candidate.workspace.id),
      keeperWorkspaceId: null,
      conflictReasons: [],
      autoMergeAllowed: false,
      referenceCounts: Object.fromEntries(
        group.map((candidate) => [
          candidate.workspace.id,
          workspaceReferenceCounts(database, userId, candidate.workspace.id),
        ]),
      ),
    });
  }
  return audit;
}
