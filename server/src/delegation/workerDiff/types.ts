import path from "node:path";
import { redactRuntimeSecrets } from "../../delegationRuntime.js";
import { redactAbsolutePaths } from "../../probe.js";

export const WORKER_DIFF_VERSION = "worker-diff-v1";
export const WORKER_DIFF_MAX_BYTES = 128 * 1024;
export const WORKER_DIFF_MAX_STAT_BYTES = 4_000;

export const WORKER_EXECUTION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const WORKER_BRANCH_PREFIX = "aiaw/worker-";
export const WORKER_DIFF_MAX_FILES = 200;
export const WORKER_DIFF_FILES_TEXT_MAX = 16 * 1024;
export const WORKER_DIFF_MAX_UNTRACKED_FILES = 20;
export const WORKER_DIFF_BINARY_PROBE_BYTES = 8_000;
export const WORKER_DIFF_TIMEOUT_MS = 20_000;
export const WORKER_DIFF_STATUS_MAX_BYTES = 64 * 1024;
export const WORKER_DIFF_STDERR_MAX_BYTES = 8 * 1024;

export interface WorkerDiffDocument {
  version: typeof WORKER_DIFF_VERSION;
  transport: "local" | "ssh";
  branch: string;
  baseBranch: string;
  baseCommit: string;
  patch: string;
  stat: string;
  changedFiles: string[];
  bytes: number;
  truncated: boolean;
}

export class DelegationWorkerDiffError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationWorkerDiffError";
  }
}

export function fail(status: number, code: string, message: string): never {
  throw new DelegationWorkerDiffError(status, code, message);
}

export interface BoundedText {
  text: string;
  bytes: number;
  truncated: boolean;
}

export interface BoundedProcessResult extends BoundedText {
  code: number | null;
  timedOut: boolean;
  stderr: string;
  error: string | null;
}

export interface GitStatusSummary {
  changedFiles: string[];
  untrackedFiles: string[];
  untrackedOmitted: boolean;
  truncated: boolean;
}

export interface UntrackedRead {
  data: Buffer;
  size: number;
  truncated: boolean;
  binary: boolean;
}

export interface UntrackedStat {
  path: string;
  binary: boolean;
  lines: number;
  size: number;
}

export interface BuiltUntrackedPatch {
  text: string;
  bytes: number;
  truncated: boolean;
  stats: UntrackedStat[];
}

export function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return (
    relative.length > 0 &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  );
}

export function sameLocalPath(left: string, right: string): boolean {
  const normalize = (value: string) =>
    process.platform === "win32"
      ? path.resolve(value).toLowerCase()
      : path.resolve(value);
  return normalize(left) === normalize(right);
}

export function boundedUtf8(value: string, maximum: number): BoundedText {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maximum) {
    return { text: value, bytes: buffer.length, truncated: false };
  }
  const bounded = buffer.subarray(0, maximum).toString("utf8");
  return { text: bounded, bytes: Buffer.byteLength(bounded, "utf8"), truncated: true };
}

export function redactDiffText(value: string): string {
  const sentinel = "__AIAW_DEV_NULL__";
  return redactRuntimeSecrets(
    redactAbsolutePaths(value.replace(/\/dev\/null(?![\/\w.-])/g, sentinel)) ?? "",
  ).replaceAll(sentinel, "/dev/null");
}
