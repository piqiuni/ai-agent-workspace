export interface CodexWorkerMeta {
  adapter: 'codex-exec-worker-v1';
  mode: 'semi-auto' | 'continuous';
  pid: number | null;
  exitCode: number | null;
  signal: string | null;
  tokensUsed: number | null;
  summaryTruncated: boolean;
  logBytes: { stdout: number; stderr: number; result: number };
  worktree?: {
    branch: string;
    baseBranch: string;
    baseCommit: string;
    changedFiles: string[];
    diffStat: string;
  } | null;
  writePolicy?: {
    permission: 'readonly' | 'workspace' | 'full';
    sandbox: 'workspace-write' | 'read-only';
    worktreeRequired: boolean;
    writable: boolean;
  } | null;
  readonlyFallback?: boolean;
  startedAt: number;
  endedAt: number | null;
}

export interface CodexWorkerWorktreeCleanup {
  cleanedAt: number;
  branch: string;
  removed: boolean;
}

export interface CodexWorkerCheckReceipt {
  check: 'typecheck' | 'unit';
  status:
    | 'passed'
    | 'failed'
    | 'timed_out'
    | 'dependencies_missing'
    | 'unsupported'
    | 'error';
  command: string;
  transport: 'local' | 'ssh';
  dependencySource: 'worktree' | 'source' | null;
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
  Record<'typecheck' | 'unit', CodexWorkerCheckReceipt>
>;

export interface CodexWorkerRun {
  executionId: string;
  delegationId: string;
  state: string;
  revision: number;
  errorCode: string | null;
  error: string | null;
  startedAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
  worktreeCleanup: CodexWorkerWorktreeCleanup | null;
  checks: CodexWorkerChecks | null;
  result: {
    summary: string | null;
    changedFiles: string[];
    artifactRefs: string[];
    errorCode: string | null;
    error: string | null;
    collectedAt: number;
  } | null;
}

export interface CodexWorkerSnapshot {
  execution: CodexWorkerRun;
  worker: CodexWorkerMeta | null;
}

export interface CodexWorkerLog {
  stream: 'stdout' | 'stderr' | 'result';
  offset: number;
  bytes: number;
  size: number;
  truncated: boolean;
  text: string;
}

export interface CodexWorkerDiff {
  version: 'worker-diff-v1';
  transport: 'local' | 'ssh';
  branch: string;
  baseBranch: string;
  baseCommit: string;
  patch: string;
  stat: string;
  changedFiles: string[];
  bytes: number;
  truncated: boolean;
}

export interface CodexWorkerReview {
  revision: 'worker-review-snapshot-v1';
  id: string;
  delegationId: string;
  executionId: string;
  state: 'draft' | 'confirmed' | 'abandoned' | 'candidate_created';
  snapshotHash: string;
  treeHash: string;
  sourceBranch: string;
  sourceHead: string;
  workerBranch: string;
  workerBaseCommit: string;
  workerHead: string;
  candidateBranch: string | null;
  candidateCommit: string | null;
  createdAt: number;
  confirmedAt: number | null;
  abandonedAt: number | null;
  candidateAt: number | null;
  error: string | null;
}

export interface WorkerSupervisorStatus {
  enabled: boolean;
  paused: boolean;
  startedAt: number | null;
  maxWorkers: number | null;
  maxRuns: number | null;
  runsStarted: number;
  maxTokens: number | null;
  maxWallMs: number | null;
  spentTokens: number;
  activeWorkers: number;
  lastError: string | null;
}
