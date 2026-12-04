import type {
  DelegationAcceptanceProfileId,
  DelegationPermission,
  ProviderId,
} from "../../contracts.js";
import {
  DELEGATION_ACCEPTANCE_PROFILE_REGISTRY,
  MAX_DELEGATION_TASK_PROMPT_LENGTH,
} from "../../contracts.js";

export const RUNTIME_TASK_PROMPT_LIMIT = MAX_DELEGATION_TASK_PROMPT_LENGTH;

export const HOST_EXECUTOR_REQUEST_VERSION = "host-executor-v1";

export interface HostExecutorRequestV1 {
  version: typeof HOST_EXECUTOR_REQUEST_VERSION;
  executionId: string;
  delegationId: string;
  hostId: string;
  providerId: ProviderId;
  workspace: {
    id: string;
    /** SHA-256 of the verified Workspace identity, not a caller path. */
    rootDigest: string;
  };
  worktree: {
    branch: string;
    directoryId: string;
  };
  policy: {
    permission: DelegationPermission;
    taskPrompt: string;
    /** Controlled profile IDs only; execution remains a separate approval. */
    acceptanceProfileIds: DelegationAcceptanceProfileId[];
    deadline: number;
    cancelEpoch: number;
  };
}

export interface HostExecutorValidation {
  ok: boolean;
  code: string | null;
  message: string | null;
}

const HOST_EXECUTOR_KEYS = new Set([
  "version",
  "executionId",
  "delegationId",
  "hostId",
  "providerId",
  "workspace",
  "worktree",
  "policy",
]);
const WORKSPACE_KEYS = new Set(["id", "rootDigest"]);
const WORKTREE_KEYS = new Set(["branch", "directoryId"]);
const POLICY_KEYS = new Set([
  "permission",
  "taskPrompt",
  "acceptanceProfileIds",
  "deadline",
  "cancelEpoch",
]);

const HOST_EXECUTOR_IDS = ["executionId", "delegationId", "hostId", "providerId"];

function objectOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extraKeys(value: Record<string, unknown>, allowed: Set<string>): string[] {
  return Object.keys(value).filter((key) => !allowed.has(key));
}

function validId(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 200
    && !/[\u0000-\u001f]/.test(value);
}

/**
 * Validate the versioned HostExecutor payload without executing anything.
 * Unknown keys such as `command`, `cwd`, `env` or `shell` are rejected: the
 * Gateway never forwards caller-selected process authority.
 */
export function validateHostExecutorRequest(value: unknown): HostExecutorValidation {
  const invalid = (message: string): HostExecutorValidation => ({
    ok: false,
    code: "invalid_host_executor_request",
    message,
  });
  const request = objectOf(value);
  if (!request) return invalid("request must be an object");
  const extras = extraKeys(request, HOST_EXECUTOR_KEYS);
  if (extras.length) return invalid(`unsupported fields: ${extras.join(", ")}`);
  if (request.version !== HOST_EXECUTOR_REQUEST_VERSION) {
    return invalid(`version must be ${HOST_EXECUTOR_REQUEST_VERSION}`);
  }
  for (const key of HOST_EXECUTOR_IDS) {
    if (!validId(request[key])) return invalid(`${key} is invalid`);
  }
  if (request.providerId !== "codex" && request.providerId !== "agy") {
    return invalid("providerId must be codex or agy");
  }

  const workspace = objectOf(request.workspace);
  if (!workspace) return invalid("workspace is missing");
  const workspaceExtras = extraKeys(workspace, WORKSPACE_KEYS);
  if (workspaceExtras.length) {
    return invalid(`unsupported workspace fields: ${workspaceExtras.join(", ")}`);
  }
  if (!validId(workspace.id)) return invalid("workspace.id is invalid");
  if (typeof workspace.rootDigest !== "string" || !/^[a-f0-9]{64}$/.test(workspace.rootDigest)) {
    return invalid("workspace.rootDigest must be a SHA-256 hex digest");
  }

  const worktree = objectOf(request.worktree);
  if (!worktree) return invalid("worktree is missing");
  const worktreeExtras = extraKeys(worktree, WORKTREE_KEYS);
  if (worktreeExtras.length) {
    return invalid(`unsupported worktree fields: ${worktreeExtras.join(", ")}`);
  }
  if (
    typeof worktree.branch !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(worktree.branch)
    || worktree.branch.includes("..")
    || worktree.branch.endsWith("/")
  ) {
    return invalid("worktree.branch is invalid");
  }
  if (
    typeof worktree.directoryId !== "string"
    || !/^[A-Za-z0-9._-]{1,120}$/.test(worktree.directoryId)
    || worktree.directoryId === "."
    || worktree.directoryId === ".."
  ) {
    return invalid("worktree.directoryId is invalid");
  }

  const policy = objectOf(request.policy);
  if (!policy) return invalid("policy is missing");
  const policyExtras = extraKeys(policy, POLICY_KEYS);
  if (policyExtras.length) {
    return invalid(`unsupported policy fields: ${policyExtras.join(", ")}`);
  }
  if (policy.permission !== "readonly" && policy.permission !== "workspace"
    && policy.permission !== "full") {
    return invalid("policy.permission is invalid");
  }
  if (
    typeof policy.taskPrompt !== "string"
    || !policy.taskPrompt.trim()
    || policy.taskPrompt.length > RUNTIME_TASK_PROMPT_LIMIT
  ) {
    return invalid("policy.taskPrompt is empty or too long");
  }
  if (!Array.isArray(policy.acceptanceProfileIds)
    || policy.acceptanceProfileIds.length > 4
    || !policy.acceptanceProfileIds.every((entry) =>
      typeof entry === "string"
      && DELEGATION_ACCEPTANCE_PROFILE_REGISTRY.some((profile) => profile.id === entry))) {
    return invalid("policy.acceptanceProfileIds contains an unknown profile");
  }
  if (typeof policy.deadline !== "number" || !Number.isSafeInteger(policy.deadline)
    || policy.deadline <= 0) {
    return invalid("policy.deadline must be a positive integer timestamp");
  }
  if (typeof policy.cancelEpoch !== "number" || !Number.isSafeInteger(policy.cancelEpoch)
    || policy.cancelEpoch < 0) {
    return invalid("policy.cancelEpoch must be a non-negative integer");
  }
  return { ok: true, code: null, message: null };
}
