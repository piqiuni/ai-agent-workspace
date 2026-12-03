import type { CodexWorkerRun } from "./delegationWorkerStore.js";
import type {
  DelegationWritePolicyDescriptor,
} from "./delegationWritePolicy.js";
import type { CodexWorkerMode } from "./delegationWorkerActivity.js";

export interface CodexWorkerMeta {
  adapter: "codex-exec-worker-v1";
  mode: CodexWorkerMode;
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
  writePolicy?: DelegationWritePolicyDescriptor | null;
  readonlyFallback?: boolean;
  startedAt: number;
  endedAt: number | null;
}

export interface CodexWorkerSnapshot {
  execution: CodexWorkerRun;
  worker: CodexWorkerMeta | null;
}

export function parseWorkerMeta(run: CodexWorkerRun): CodexWorkerMeta | null {
  const worker = (run.result as unknown as { worker?: unknown } | null)?.worker;
  if (!worker || typeof worker !== "object") return null;
  const record = worker as Record<string, unknown>;
  const logBytes = record.logBytes as Record<string, unknown> | undefined;
  const worktreeRecord = record.worktree as Record<string, unknown> | undefined;
  const writePolicyRecord = record.writePolicy as Record<string, unknown> | undefined;
  return {
    adapter: "codex-exec-worker-v1",
    mode: record.mode === "continuous" ? "continuous" : "semi-auto",
    pid: typeof record.pid === "number" ? record.pid : null,
    exitCode: typeof record.exitCode === "number" ? record.exitCode : null,
    signal: typeof record.signal === "string" ? record.signal : null,
    tokensUsed:
      typeof record.tokensUsed === "number" && Number.isFinite(record.tokensUsed)
        ? record.tokensUsed
        : null,
    summaryTruncated: record.summaryTruncated === true,
    logBytes: {
      stdout: Number(logBytes?.stdout ?? 0),
      stderr: Number(logBytes?.stderr ?? 0),
      result: Number(logBytes?.result ?? 0),
    },
    worktree:
      worktreeRecord &&
      typeof worktreeRecord.branch === "string" &&
      typeof worktreeRecord.baseBranch === "string" &&
      typeof worktreeRecord.baseCommit === "string"
        ? {
            branch: worktreeRecord.branch,
            baseBranch: worktreeRecord.baseBranch,
            baseCommit: worktreeRecord.baseCommit,
            changedFiles: Array.isArray(worktreeRecord.changedFiles)
              ? worktreeRecord.changedFiles.filter(
                  (entry): entry is string => typeof entry === "string",
                )
              : [],
            diffStat: String(worktreeRecord.diffStat ?? ""),
          }
        : null,
    writePolicy:
      writePolicyRecord &&
      (writePolicyRecord.permission === "readonly" ||
        writePolicyRecord.permission === "workspace" ||
        writePolicyRecord.permission === "full") &&
      (writePolicyRecord.sandbox === "workspace-write" ||
        writePolicyRecord.sandbox === "read-only") &&
      typeof writePolicyRecord.worktreeRequired === "boolean" &&
      typeof writePolicyRecord.writable === "boolean"
        ? {
            permission: writePolicyRecord.permission,
            sandbox: writePolicyRecord.sandbox,
            worktreeRequired: writePolicyRecord.worktreeRequired,
            writable: writePolicyRecord.writable,
          }
        : null,
    readonlyFallback: record.readonlyFallback === true,
    startedAt: Number(record.startedAt ?? run.startedAt ?? 0),
    endedAt:
      typeof record.endedAt === "number" ? record.endedAt : run.endedAt,
  };
}

export function codexWorkerSnapshot(
  run: CodexWorkerRun | null,
): CodexWorkerSnapshot | null {
  return run ? { execution: run, worker: parseWorkerMeta(run) } : null;
}
