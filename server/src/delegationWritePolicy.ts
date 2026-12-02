import type {
  DelegationPermission,
  HostKind,
  WorkspaceKind,
} from "./contracts.js";

export type DelegationWriteSandbox = "workspace-write" | "read-only";

export interface DelegationWritePolicyInput {
  permission: DelegationPermission;
  hostKind: HostKind;
  workspaceKind: WorkspaceKind | null;
  hasWorktree: boolean;
}

/**
 * The bounded subset persisted in Worker metadata. It contains no paths,
 * Host configuration, or caller-controlled sandbox choice.
 */
export interface DelegationWritePolicyDescriptor {
  permission: DelegationPermission;
  sandbox: DelegationWriteSandbox;
  worktreeRequired: boolean;
  writable: boolean;
}

export interface DelegationWritePolicy extends DelegationWritePolicyDescriptor {
  /** True when a writable permission had to run read-only. */
  fallback: boolean;
  /** True for readonly plans, which the dispatch boundary must reject. */
  blocked: boolean;
}

/**
 * Resolve write authority without creating a worktree or starting a process.
 * A writable delegation is only writable when an isolated Worker worktree is
 * already available; otherwise it degrades to the explicit read-only fallback.
 */
export function resolveDelegationWritePolicy(
  input: DelegationWritePolicyInput,
): DelegationWritePolicy {
  if (input.permission === "readonly") {
    return {
      permission: input.permission,
      sandbox: "read-only",
      worktreeRequired: false,
      writable: false,
      fallback: false,
      blocked: true,
    };
  }

  const hostSupportsWorkerWorktree =
    input.hostKind === "local" || input.hostKind === "ssh";
  const workspaceSupportsWorkerWorktree =
    input.workspaceKind === "checkout" || input.workspaceKind === "worktree";
  const writable =
    hostSupportsWorkerWorktree &&
    workspaceSupportsWorkerWorktree &&
    input.hasWorktree;

  return {
    permission: input.permission,
    sandbox: writable ? "workspace-write" : "read-only",
    worktreeRequired: true,
    writable,
    fallback: !writable,
    blocked: false,
  };
}

export function describeDelegationWritePolicy(
  policy: DelegationWritePolicy,
): DelegationWritePolicyDescriptor {
  return {
    permission: policy.permission,
    sandbox: policy.sandbox,
    worktreeRequired: policy.worktreeRequired,
    writable: policy.writable,
  };
}
