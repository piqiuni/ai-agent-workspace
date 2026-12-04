import type {
  DelegationAcceptanceProfileId,
  DelegationPlan,
  DelegationPermission,
  DelegationState,
  ProviderId,
} from "../../contracts.js";
import { db, dbDiagnosticCode, logDbDiagnostic } from "../core.js";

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
  } catch (error) {
    acceptanceCommands = [];
    logDbDiagnostic("row_delegation_acceptance_commands", dbDiagnosticCode(error));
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
  } catch (error) {
    acceptanceProfileIds = [];
    logDbDiagnostic("row_delegation_acceptance_profiles", dbDiagnosticCode(error));
  }
  let dependsOn: string[] = [];
  try {
    const parsed = JSON.parse(String(row.depends_on ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      dependsOn = parsed.filter((entry) => typeof entry === "string");
    }
  } catch (error) {
    dependsOn = [];
    logDbDiagnostic("row_delegation_depends_on", dbDiagnosticCode(error));
  }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    sourceAgentId: String(row.source_agent_id),
    sourceAgentName: String(row.source_agent_name ?? ""),
    sourceHostId: row.source_host_id == null ? null : String(row.source_host_id),
    sourceSessionId: row.source_session_id == null ? null : String(row.source_session_id),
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
      (id, user_id, source_agent_id, source_host_id, source_session_id,
       target_provider, target_host_id,
       target_workspace_id, target_workspace_root, task_prompt, permission,
       acceptance_commands, acceptance_profiles, depends_on, status,
       timeout_seconds, expires_at, canceled_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.userId,
    input.sourceAgentId,
    input.sourceHostId ?? null,
    input.sourceSessionId ?? null,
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
    sourceHostId: input.sourceHostId ?? null,
    sourceSessionId: input.sourceSessionId ?? null,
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
