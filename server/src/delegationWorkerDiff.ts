/**
 * Bounded, redacted diff reader for terminal Codex Worker worktrees.
 *
 * Composition root: implementation lives under ./delegation/workerDiff/.
 */

export {
  DelegationWorkerDiffError,
  WORKER_DIFF_MAX_BYTES,
  WORKER_DIFF_MAX_STAT_BYTES,
  WORKER_DIFF_VERSION,
} from "./delegation/workerDiff/types.js";
export type { WorkerDiffDocument } from "./delegation/workerDiff/types.js";
export { readCodexWorkerWorktreeDiff } from "./delegation/workerDiff/readDiff.js";
