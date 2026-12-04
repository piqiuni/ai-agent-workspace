import { markCodexWorkerCheck } from "../../delegationWorkerStore.js";
import type { RemoteAsyncResult } from "../../rpc/host-connection.js";
import {
  WORKER_CHECK_OUTPUT_MAX_BYTES,
  fail,
  type CodexWorkerCheckReceipt,
  type WorkerCheckDependencySource,
  type WorkerCheckName,
  type WorkerCheckStatus,
} from "./types.js";

export function checkCommandDisplay(hostKind: "local" | "ssh"): string {
  return hostKind === "ssh"
    ? "PATH=<dependency-node_modules-bin>:$PATH npm --prefix <worker-worktree> run typecheck"
    : "npm run typecheck";
}

function boundedOutput(value: string): { text: string; truncated: boolean } {
  const bytes = Buffer.from(String(value ?? ""), "utf8");
  if (bytes.length <= WORKER_CHECK_OUTPUT_MAX_BYTES) {
    return { text: bytes.toString("utf8"), truncated: false };
  }
  let text = bytes.subarray(0, WORKER_CHECK_OUTPUT_MAX_BYTES).toString("utf8");
  while (Buffer.byteLength(text, "utf8") > WORKER_CHECK_OUTPUT_MAX_BYTES) {
    text = text.slice(0, -1);
  }
  return { text, truncated: true };
}

function boundedSummary(value: string, fallback: string): string {
  const lines = String(value ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const selected = lines.at(-1) ?? fallback;
  return selected.slice(0, 500);
}

export function receiptFor(
  check: WorkerCheckName,
  command: string,
  transport: "local" | "ssh",
  dependencySource: WorkerCheckDependencySource,
  timeoutMs: number,
  startedAt: number,
  result: RemoteAsyncResult,
): CodexWorkerCheckReceipt {
  const stdout = boundedOutput(result.stdout);
  const stderr = boundedOutput(result.stderr);
  const status: WorkerCheckStatus = result.timedOut
    ? "timed_out"
    : result.ok
      ? "passed"
      : result.code == null
        ? "error"
        : "failed";
  const diagnostic = result.timedOut
    ? `Check timed out after ${timeoutMs} ms.`
    : status === "passed"
      ? "Check passed."
      : boundedSummary(
          String(result.stderr ?? "").trim() ||
            String(result.stdout ?? ""),
          `Check failed with exit code ${result.code ?? "unknown"}.`,
        );
  return {
    check,
    status,
    command,
    transport,
    dependencySource,
    timeoutMs,
    exitCode: result.code,
    durationMs: Math.max(0, Date.now() - startedAt),
    executedAt: Date.now(),
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: stdout.truncated || stderr.truncated,
    summary: diagnostic.slice(0, 500),
  };
}

export function unsupportedReceipt(
  check: WorkerCheckName,
  transport: "local" | "ssh",
  startedAt: number,
  reason: string,
): CodexWorkerCheckReceipt {
  return {
    check,
    status: "unsupported",
    command: "",
    transport,
    dependencySource: null,
    timeoutMs: 0,
    exitCode: null,
    durationMs: Math.max(0, Date.now() - startedAt),
    executedAt: Date.now(),
    stdout: "",
    stderr: "",
    truncated: false,
    summary: reason.slice(0, 500),
  };
}

export function dependenciesMissingReceipt(
  check: WorkerCheckName,
  command: string,
  transport: "local" | "ssh",
  timeoutMs: number,
  startedAt: number,
): CodexWorkerCheckReceipt {
  return {
    check,
    status: "dependencies_missing",
    command,
    transport,
    dependencySource: null,
    timeoutMs,
    exitCode: null,
    durationMs: Math.max(0, Date.now() - startedAt),
    executedAt: Date.now(),
    stdout: "",
    stderr: "",
    truncated: false,
    summary:
      "No node_modules/typescript/bin/tsc or node_modules/.bin/tsc exists in the worktree or verified source checkout.",
  };
}

export function persistReceipt(
  userId: string,
  executionId: string,
  receipt: CodexWorkerCheckReceipt,
): void {
  const updated = markCodexWorkerCheck(userId, executionId, receipt);
  if (!updated) {
    fail(
      409,
      "check_receipt_failed",
      "worker check completed but its receipt could not be persisted",
    );
  }
}
