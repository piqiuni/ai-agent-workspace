import {
  db,
  getDelegation,
  type WorkspaceRow,
} from "../../db.js";
import {
  parseConversationIdentityKey,
  type ProviderId,
} from "../../contracts.js";
import { gatewaySessionId } from "../protocol/sessionProjection.js";
import { parseTaskId, type TaskItem } from "../../taskProjection.js";

function normalizePathForMatch(value: string): string {
  return value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function providerAliases(provider: ProviderId): readonly string[] {
  return provider === "claude-code"
    ? ["claude-code", "claude"]
    : [provider];
}

function placeholders(length: number): string {
  return Array.from({ length }, () => "?").join(", ");
}

export function resolvePersistedTaskWorkspace(
  userId: string,
  task: TaskItem,
  workspaces: readonly WorkspaceRow[],
): WorkspaceRow | undefined {
  if (task.kind === "delegation_run") {
    const delegationId = parseTaskId(task.id)?.parts[1];
    const delegation = delegationId ? getDelegation(userId, delegationId) : null;
    if (delegation) {
      const target = workspaces.find(
        (workspace) =>
          workspace.hostId === delegation.targetHostId &&
          workspace.id === delegation.targetWorkspaceId,
      );
      if (target) return target;
    }
  }

  const conversationKey = task.conversationId ?? task.sourceConversationId ?? "";
  const identity = parseConversationIdentityKey(conversationKey);
  if (!identity || identity.hostId !== task.hostId) return undefined;
  const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const sameHost = workspaces.filter(
    (workspace) => workspace.hostId === identity.hostId,
  );

  try {
    const aliases = providerAliases(identity.providerId);
    const stateRow = db
      .prepare(
        `SELECT promoted_workspace_id
         FROM conversation_state
         WHERE user_id = ? AND host_id = ?
           AND promoted_workspace_id IS NOT NULL
           AND (
             conversation_id = ?
             OR (native_id = ? AND provider IN (${placeholders(aliases.length)}))
           )
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(
        userId,
        identity.hostId,
        conversationKey,
        identity.nativeId,
        ...aliases,
      ) as { readonly promoted_workspace_id?: unknown } | undefined;
    const persistedId =
      typeof stateRow?.promoted_workspace_id === "string"
        ? stateRow.promoted_workspace_id
        : null;
    if (persistedId && byId.has(persistedId)) return byId.get(persistedId);

    const forkRow = db
      .prepare(
        `SELECT target_workspace_id
         FROM conversation_forks
         WHERE user_id = ? AND target_conversation_id = ?
           AND state = 'ready' AND target_workspace_id IS NOT NULL
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(userId, conversationKey) as
        | { readonly target_workspace_id?: unknown }
        | undefined;
    const forkWorkspaceId =
      typeof forkRow?.target_workspace_id === "string"
        ? forkRow.target_workspace_id
        : null;
    if (forkWorkspaceId && byId.has(forkWorkspaceId)) {
      return byId.get(forkWorkspaceId);
    }

    const sessionIds = new Set<string>([
      conversationKey,
      identity.nativeId,
      identity.providerId === "agy"
        ? `agy:${identity.nativeId}`
        : identity.providerId === "claude-code"
          ? `claude:${identity.nativeId}`
          : identity.providerId === "codex"
            ? `codex:${identity.nativeId}`
            : identity.nativeId,
    ]);
    if (
      identity.providerId === "codex" ||
      identity.providerId === "claude-code" ||
      identity.providerId === "agy"
    ) {
      sessionIds.add(
        gatewaySessionId(identity.hostId, identity.providerId, identity.nativeId),
      );
    }
    const rows = db
      .prepare(
        `SELECT tw.id AS task_workspace_id, tw.project_cwd, tw.worktree_path
         FROM task_workspace_sessions tws
         JOIN task_workspaces tw ON tw.id = tws.workspace_id
         WHERE tw.user_id = ? AND tw.host_id = ?
           AND tws.host_id = ?
           AND tws.provider IN (${placeholders(aliases.length)})
           AND tws.session_id IN (${placeholders(sessionIds.size)})
         ORDER BY tw.updated_at DESC, tws.added_at DESC
         LIMIT 50`,
      )
      .all(
        userId,
        identity.hostId,
        identity.hostId,
        ...aliases,
        ...sessionIds,
      ) as Array<{
        readonly task_workspace_id?: unknown;
        readonly project_cwd?: unknown;
        readonly worktree_path?: unknown;
      }>;
    for (const row of rows) {
      const taskWorkspaceId =
        typeof row.task_workspace_id === "string"
          ? row.task_workspace_id
          : null;
      if (taskWorkspaceId && byId.has(taskWorkspaceId)) {
        return byId.get(taskWorkspaceId);
      }
      const paths = new Set(
        [row.project_cwd, row.worktree_path]
          .filter((value): value is string => typeof value === "string" && value.length > 0)
          .map(normalizePathForMatch),
      );
      if (paths.size === 0) continue;
      const matched = sameHost.find((workspace) =>
        paths.has(normalizePathForMatch(workspace.cwd)),
      );
      if (matched) return matched;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
