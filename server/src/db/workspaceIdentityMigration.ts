import type { DatabaseSync } from "node:sqlite";
import type { HostConfig } from "./hosts.js";
import {
  workspacePathIdentity,
  workspacePathIdentityForMapping,
  workspacePathIdentityKey,
  type WorkspacePathIdentity,
  type WorkspacePathIdentityHostConfig,
} from "../workspacePathIdentity.js";
import {
  reparentWorkspaceReferences,
  workspaceReferenceCounts,
} from "./workspaceReferences.js";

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

interface IdentityCandidate {
  workspace: WorkspaceIdentityRow;
  mapping: MappingIdentityRow | undefined;
  hostConfig: HostConfig | null;
  identity: WorkspacePathIdentity;
  aliases: WorkspacePathIdentity[];
}

interface WorkspaceIdentityFailureRow {
  host_id: string;
  scope_key: string;
  workspace_ids_json: string;
  reason: string;
}

function ensureReconciliationJournal(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS workspace_identity_reconcile_failures (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
      scope_key TEXT NOT NULL,
      workspace_ids_json TEXT NOT NULL,
      reason TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, host_id, scope_key)
    )
  `);
}

function parseHostConfig(raw: string): HostConfig | null {
  try {
    const parsed = JSON.parse(raw) as HostConfig;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function sortedGroupIds(group: IdentityCandidate[]): string[] {
  return group.map((candidate) => candidate.workspace.id).sort();
}

function groupFailureKey(group: IdentityCandidate[]): string {
  return `group:${sortedGroupIds(group).join(",")}`;
}

function recordIdentityFailure(
  database: DatabaseSync,
  group: IdentityCandidate[],
  reason: string,
): void {
  const first = group[0]!;
  database
    .prepare(
      `INSERT INTO workspace_identity_reconcile_failures
        (user_id, host_id, scope_key, workspace_ids_json, reason, observed_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, host_id, scope_key)
       DO UPDATE SET
         workspace_ids_json = excluded.workspace_ids_json,
         reason = excluded.reason,
         observed_at = excluded.observed_at`,
    )
    .run(
      first.workspace.user_id,
      first.workspace.host_id,
      groupFailureKey(group),
      JSON.stringify(sortedGroupIds(group)),
      reason,
      Date.now(),
    );
}

function clearIdentityFailure(
  database: DatabaseSync,
  group: IdentityCandidate[],
): void {
  const first = group[0]!;
  database
    .prepare(
      `DELETE FROM workspace_identity_reconcile_failures
       WHERE user_id = ? AND host_id = ? AND scope_key = ?`,
    )
    .run(first.workspace.user_id, first.workspace.host_id, groupFailureKey(group));
}

function loadIdentityFailures(
  database: DatabaseSync,
  userId: string,
): Map<string, { workspaceIds: string[]; reason: string }> {
  const rows = database
    .prepare(
      `SELECT host_id, scope_key, workspace_ids_json, reason
       FROM workspace_identity_reconcile_failures
       WHERE user_id = ?`,
    )
    .all(userId) as unknown as WorkspaceIdentityFailureRow[];
  const failures = new Map<string, { workspaceIds: string[]; reason: string }>();
  for (const row of rows) {
    let workspaceIds: string[] = [];
    try {
      const parsed = JSON.parse(row.workspace_ids_json) as unknown;
      if (Array.isArray(parsed)) {
        workspaceIds = parsed.filter((value): value is string => typeof value === "string").sort();
      }
    } catch {
      workspaceIds = [];
    }
    failures.set(`${row.host_id}\0${row.scope_key}`, {
      workspaceIds,
      reason: row.reason,
    });
  }
  return failures;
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

function addSemantics(
  target: WorkspacePathIdentityHostConfig[],
  value: WorkspacePathIdentityHostConfig,
): void {
  const platform = value.platform ?? "unknown";
  const caseSensitivity = value.caseSensitivity ?? "unknown";
  if (
    target.some(
      (entry) =>
        (entry.platform ?? "unknown") === platform &&
        (entry.caseSensitivity ?? "unknown") === caseSensitivity,
    )
  ) {
    return;
  }
  target.push({ platform, caseSensitivity });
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
  const semanticsByHost = new Map<string, WorkspacePathIdentityHostConfig[]>();
  for (const host of hosts) {
    const key = `${host.user_id}\0${host.id}`;
    const target = semanticsByHost.get(key) ?? [];
    addSemantics(target, parseHostConfig(host.config) ?? {});
    semanticsByHost.set(key, target);
  }
  for (const mapping of mappings) {
    if (mapping.state !== "verified" || !mapping.workspace_id) continue;
    const workspace = workspaces.find(
      (entry) =>
        entry.user_id === mapping.user_id && entry.id === mapping.workspace_id,
    );
    if (!workspace) continue;
    const key = `${workspace.user_id}\0${workspace.host_id}`;
    const target = semanticsByHost.get(key) ?? [];
    addSemantics(target, {
      platform: mapping.platform as HostConfig["platform"],
      caseSensitivity: mapping.case_sensitivity as HostConfig["caseSensitivity"],
    });
    semanticsByHost.set(key, target);
  }
  const candidates: IdentityCandidate[] = [];
  for (const workspace of workspaces) {
    if (options.userId && workspace.user_id !== options.userId) continue;
    if (options.hostId && workspace.host_id !== options.hostId) continue;
    const mapping = mappingByWorkspace.get(`${workspace.user_id}\0${workspace.id}`);
    const hostConfig = hostConfigs.get(`${workspace.user_id}\0${workspace.host_id}`) ?? null;
    const identity = identityFor(workspace, hostConfig, mapping);
    const roots = new Set([workspace.cwd]);
    if (mapping?.state === "verified" && mapping.host_root) {
      roots.add(mapping.host_root);
    }
    const aliases = new Map<string, WorkspacePathIdentity>();
    aliases.set(identity.scopeKey, identity);
    const semantics = semanticsByHost.get(
      `${workspace.user_id}\0${workspace.host_id}`,
    ) ?? [hostConfig ?? {}];
    for (const config of semantics) {
      for (const root of roots) {
        const alias = workspacePathIdentity(root, config);
        aliases.set(alias.scopeKey, alias);
      }
    }
    candidates.push({
      workspace,
      mapping,
      hostConfig,
      identity,
      aliases: [...aliases.values()],
    });
  }
  return candidates;
}

function groupCandidatesByAlias(
  candidates: IdentityCandidate[],
  includeHost: boolean,
): IdentityCandidate[][] {
  const parent = candidates.map((_, index) => index);
  const find = (index: number): number => {
    let current = index;
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]!]!;
      current = parent[current]!;
    }
    return current;
  };
  const union = (left: number, right: number) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
  };
  const firstByAlias = new Map<string, number>();
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    for (const alias of candidate.aliases) {
      const key = includeHost
        ? `${candidate.workspace.user_id}\0${workspacePathIdentityKey(
            candidate.workspace.host_id,
            alias,
          )}`
        : alias.scopeKey;
      const existing = firstByAlias.get(key);
      if (existing === undefined) firstByAlias.set(key, index);
      else union(existing, index);
    }
  }
  const groups = new Map<number, IdentityCandidate[]>();
  for (let index = 0; index < candidates.length; index += 1) {
    const root = find(index);
    const group = groups.get(root) ?? [];
    group.push(candidates[index]!);
    groups.set(root, group);
  }
  return [...groups.values()];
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
  const parents = new Set(
    group
      .map((candidate) => candidate.workspace.parent_workspace_id)
      .filter((value): value is string => Boolean(value)),
  );
  if (projectIds.size > 1) conflicts.push("project_conflict");
  if (branches.size > 1) conflicts.push("branch_conflict");
  if (parents.size > 1) conflicts.push("parent_conflict");
  const memberIds = new Set(group.map((candidate) => candidate.workspace.id));
  if ([...parents].some((parentId) => memberIds.has(parentId))) {
    conflicts.push("cyclic_duplicate_parent");
  }
  const verified = group.filter(
    (candidate): candidate is IdentityCandidate & { mapping: MappingIdentityRow } =>
      candidate.mapping?.state === "verified",
  );
  const mappingPlatforms = new Set(
    verified
      .map((candidate) => candidate.mapping.platform)
      .filter((value) => value !== "unknown"),
  );
  const mappingCases = new Set(
    verified
      .map((candidate) => candidate.mapping.case_sensitivity)
      .filter((value) => value !== "unknown"),
  );
  const configuredPlatforms = new Set<string>(
    group
      .map((candidate) => candidate.hostConfig?.platform)
      .filter((value): value is "win32" | "posix" => value === "win32" || value === "posix"),
  );
  const configuredCases = new Set<string>(
    group
      .map((candidate) => candidate.hostConfig?.caseSensitivity)
      .filter(
        (value): value is "sensitive" | "insensitive" =>
          value === "sensitive" || value === "insensitive",
      ),
  );
  const semanticsConflict =
    mappingPlatforms.size > 1 ||
    mappingCases.size > 1 ||
    (configuredPlatforms.size > 0 &&
      [...mappingPlatforms].some((platform) => !configuredPlatforms.has(platform))) ||
    (configuredCases.size > 0 &&
      [...mappingCases].some((sensitivity) => !configuredCases.has(sensitivity)));
  if (semanticsConflict) conflicts.push("mapping_semantics_conflict");
  return conflicts;
}

function candidateRank(
  candidate: IdentityCandidate,
): [number, number, number, number, string] {
  return [
    mappingRank(candidate.mapping),
    candidate.workspace.project_id ? 1 : 0,
    candidate.workspace.kind === "worktree" ? 1 : 0,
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
  if (leftRank[3] !== rightRank[3]) return rightRank[3] - leftRank[3];
  return leftRank[4].localeCompare(rightRank[4]);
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
  mergePathMapping(database, group, keeperId);
  for (const loserId of loserIds) {
    reparentWorkspaceReferences(database, userId, loserId, keeperId, {
      requireVerifiedAliases: false,
    });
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
  const kind = group.some((candidate) => candidate.workspace.kind === "worktree")
    ? "worktree"
    : keeper.kind;
  database
    .prepare(
      `UPDATE workspaces
       SET project_id = ?, branch = ?, kind = ?, parent_workspace_id = ?, updated_at = ?
       WHERE user_id = ? AND id = ?`,
    )
    .run(projectId, branch, kind, parentWorkspaceId, Date.now(), userId, keeperId);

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
  ensureReconciliationJournal(database);
  return runTransaction(database, () => {
    const result: WorkspaceIdentityReconcileResult = {
      reconciledGroups: 0,
      removedWorkspaceIds: [],
      conflicts: [],
    };
    const candidates = loadCandidates(database, options);
    let savepointCounter = 0;
    for (const group of groupCandidatesByAlias(candidates, true)) {
      if (group.length < 2) continue;
      const first = group[0]!;
      const conflicts = groupConflicts(group);
      if (conflicts.length > 0) {
        recordIdentityFailure(database, group, conflicts[0]!);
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
        clearIdentityFailure(database, ordered);
        database.exec(`RELEASE SAVEPOINT ${savepoint}`);
        result.reconciledGroups += 1;
        for (const candidate of ordered.slice(1)) {
          result.removedWorkspaceIds.push(candidate.workspace.id);
        }
      } catch {
        database.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        database.exec(`RELEASE SAVEPOINT ${savepoint}`);
        recordIdentityFailure(database, ordered, "reference_conflict");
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

export function auditWorkspaceIdentities(
  database: DatabaseSync,
  userId: string,
): WorkspaceIdentityAuditGroup[] {
  ensureReconciliationJournal(database);
  const candidates = loadCandidates(database, { userId });
  const failures = loadIdentityFailures(database, userId);
  const audit: WorkspaceIdentityAuditGroup[] = [];
  for (const group of groupCandidatesByAlias(candidates, true)) {
    if (group.length < 2) continue;
    const ordered = group.slice().sort(compareCandidates);
    const conflictReasons = groupConflicts(group);
    const first = group[0]!;
    const failure = failures.get(
      `${first.workspace.host_id}\0${groupFailureKey(group)}`,
    );
    if (
      failure &&
      JSON.stringify(sortedGroupIds(group)) === JSON.stringify(failure.workspaceIds) &&
      !conflictReasons.includes(failure.reason)
    ) {
      conflictReasons.push(`previous_${failure.reason}`);
    }
    audit.push({
      kind: "same_host_duplicate",
      identityScope: first.identity.scopeKey,
      canonicalPath: first.identity.comparablePath,
      hostIds: [...new Set(group.map((candidate) => candidate.workspace.host_id))],
      workspaceIds: ordered.map((candidate) => candidate.workspace.id),
      keeperWorkspaceId: ordered[0]!.workspace.id,
      conflictReasons,
      autoMergeAllowed: conflictReasons.length === 0,
      referenceCounts: Object.fromEntries(
        ordered.map((candidate) => [
          candidate.workspace.id,
          workspaceReferenceCounts(database, userId, candidate.workspace.id),
        ]),
      ),
    });
  }
  for (const group of groupCandidatesByAlias(candidates, false)) {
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
