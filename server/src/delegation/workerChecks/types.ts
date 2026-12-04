import type { WorkerWorktreeRuntime } from "../../delegationWorktree.js";
import type { HostPathRealPathRuntime } from "../../hostPathRealPath.js";
import type { RemoteAsyncResult } from "../../rpc/host-connection.js";

export const WORKER_EXECUTION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const WORKER_BRANCH_PREFIX = "aiaw/worker-";
export const REMOTE_GIT_TIMEOUT_MS = 20_000;
export const LOCAL_GIT_TIMEOUT_MS = 20_000;
export const TYPE_CHECK_TIMEOUT_MS = 180_000;
export const REMOTE_DEPENDENCY_PROBE_TIMEOUT_MS = 15_000;
export const WORKER_CHECK_OUTPUT_MAX_BYTES = 16 * 1024;

export const WORKER_CHECK_NAMES = ["typecheck", "unit"] as const;
export type WorkerCheckName = (typeof WORKER_CHECK_NAMES)[number];
export type WorkerCheckStatus =
  | "passed"
  | "failed"
  | "timed_out"
  | "dependencies_missing"
  | "unsupported"
  | "error";

export type WorkerCheckDependencySource = "worktree" | "source";

export interface CodexWorkerCheckReceipt {
  check: WorkerCheckName;
  status: WorkerCheckStatus;
  command: string;
  transport: "local" | "ssh";
  dependencySource: WorkerCheckDependencySource | null;
  timeoutMs: number;
  exitCode: number | null;
  durationMs: number;
  executedAt: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  summary: string;
}

export type CodexWorkerChecks = Partial<
  Record<WorkerCheckName, CodexWorkerCheckReceipt>
>;

export interface WorkerCheckRegistryEntry {
  check: WorkerCheckName;
  timeoutMs: number;
  supported: boolean;
  unsupportedReason?: string;
}

/**
 * Browser requests may only select a name from this fixed server-side registry.
 * `unit` intentionally has no command: there is no bounded, targeted unit-test
 * selector in this slice, and the full suite is far beyond a merge-gate budget.
 */
export const WORKER_CHECK_REGISTRY: Record<
  WorkerCheckName,
  WorkerCheckRegistryEntry
> = {
  typecheck: {
    check: "typecheck",
    timeoutMs: TYPE_CHECK_TIMEOUT_MS,
    supported: true,
  },
  unit: {
    check: "unit",
    timeoutMs: 0,
    supported: false,
    unsupportedReason:
      "No bounded targeted unit-test command is registered; the full suite is not used as a Worker check.",
  },
};

export interface LocalWorkerCheckOptions {
  cwd: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}

export interface WorkerCheckRuntime
  extends WorkerWorktreeRuntime,
    HostPathRealPathRuntime {
  /** Test seam for deterministic local command fixtures. */
  runLocalCommand?: (
    command: string[],
    options: LocalWorkerCheckOptions,
  ) => Promise<RemoteAsyncResult>;
}

export interface WorkerCheckDependencySelection {
  source: WorkerCheckDependencySource;
  binDir: string;
  nodeModulesRoot: string;
}

export class DelegationWorkerCheckError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationWorkerCheckError";
  }
}

export function fail(status: number, code: string, message: string): never {
  throw new DelegationWorkerCheckError(status, code, message);
}
