/**
 * Bounded, server-owned check runner for terminal Codex Worker worktrees.
 *
 * Composition root: implementation lives under ./delegation/workerChecks/.
 */

export {
  DelegationWorkerCheckError,
  WORKER_CHECK_NAMES,
  WORKER_CHECK_OUTPUT_MAX_BYTES,
  WORKER_CHECK_REGISTRY,
} from "./delegation/workerChecks/types.js";
export type {
  CodexWorkerCheckReceipt,
  CodexWorkerChecks,
  LocalWorkerCheckOptions,
  WorkerCheckDependencySource,
  WorkerCheckName,
  WorkerCheckRegistryEntry,
  WorkerCheckRuntime,
  WorkerCheckStatus,
} from "./delegation/workerChecks/types.js";
export { runCodexWorkerCheck } from "./delegation/workerChecks/runner.js";
