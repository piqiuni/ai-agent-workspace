import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { HostRow } from "./db.js";
import type { DelegationWritePolicy } from "./delegationWritePolicy.js";
import type { WorkerWorktreeInfo } from "./delegationWorktree.js";

export type CodexWorkerMode = "semi-auto" | "continuous";

export interface ActiveWorker {
  child: ChildProcessWithoutNullStreams | null;
  userId: string;
  executionId: string;
  delegationId: string;
  workspaceId: string;
  stdoutPath: string;
  stderrPath: string;
  resultPath: string;
  remoteDir: string | null;
  remotePidPath: string | null;
  host: HostRow;
  repoRoot: string;
  worktree: WorkerWorktreeInfo | null;
  writePolicy: DelegationWritePolicy;
  readonlyFallback: boolean;
  sourceHostId: string | null;
  sourceSessionId: string | null;
  startedAt: number;
  startedTokens: number;
  mode: CodexWorkerMode;
  executable: { command: string; argsPrefix: string[] } | null;
  prompting: boolean;
  cancelEpoch: number;
  settled: boolean;
  settleRetries: number;
  reinjected: boolean;
  timeout: NodeJS.Timeout | null;
}

export const activeWorkers = new Map<string, ActiveWorker>();
