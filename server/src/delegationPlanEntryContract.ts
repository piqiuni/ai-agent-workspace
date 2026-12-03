/**
 * Plan-only CLI entry permits no source, process or execution authority in the
 * request body. The caller's capability binding supplies source identity.
 */

const FORBIDDEN_TOP_LEVEL_FIELDS = new Set([
  "user",
  "userId",
  "owner",
  "source",
  "sourceAgentId",
  "sourceHostId",
  "sourceSessionId",
  "command",
  "commands",
  "cwd",
  "env",
  "shell",
  "executor",
  "run",
  "dispatch",
  "confirm",
  "acceptance",
  "acceptanceExecution",
  "acceptanceCommands",
  "acceptanceProfile",
  "acceptanceProfileIds",
  "runAcceptance",
  "profile",
  "profiles",
  "runner",
  "worktree",
  "worktreeCreation",
]);

const FORBIDDEN_TARGET_FIELDS = new Set([
  "user",
  "userId",
  "owner",
  "source",
  "sourceAgentId",
  "sourceHostId",
  "sourceSessionId",
  "command",
  "commands",
  "cwd",
  "env",
  "shell",
  "executor",
  "run",
  "dispatch",
  "confirm",
  "acceptance",
  "acceptanceCommands",
  "worktree",
  "worktreeCreation",
]);

export interface PlanEntryFieldRejection {
  field: string;
}

export function forbiddenPlanEntryField(body: Record<string, unknown>): PlanEntryFieldRejection | null {
  for (const field of FORBIDDEN_TOP_LEVEL_FIELDS) {
    if (body[field] !== undefined) return { field };
  }
  if (!body.target || typeof body.target !== "object" || Array.isArray(body.target)) return null;
  for (const field of FORBIDDEN_TARGET_FIELDS) {
    if ((body.target as Record<string, unknown>)[field] !== undefined) {
      return { field: `target.${field}` };
    }
  }
  return null;
}
