import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { terminateProcessTreeAndWait } from "../providers/processTree.js";
import {
  resolveWindowsFiniteExecutor,
  writeWindowsFiniteProcessRequest,
} from "./windowsFiniteExecutor.js";

const DEFAULT_STDOUT_LIMIT_BYTES = 512 * 1024;
const DEFAULT_STDERR_LIMIT_BYTES = 64 * 1024;
const DEFAULT_POST_EXIT_DRAIN_MS = 100;
const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;

export interface FiniteProcessSpec {
  command: string;
  args: string[];
  shell: boolean;
  windowsHide: boolean;
  input?: string | Buffer;
  env?: NodeJS.ProcessEnv;
}

export interface FiniteProcessLimits {
  stdoutLimitBytes?: number;
  stderrLimitBytes?: number;
  failOnStdoutOverflow?: boolean;
}

export interface FiniteProcessResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  cleanup?: "not_needed" | "confirmed" | "unconfirmed";
  stdoutOverflow?: boolean;
  stderrOverflow?: boolean;
}

export interface FiniteProcessOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  limits?: FiniteProcessLimits;
  runtime?: {
    spawnFn?: (
      command: string,
      args: readonly string[],
      options: SpawnOptions,
    ) => ChildProcess;
    terminateTree?: (child: ChildProcess) => void | boolean | Promise<void | boolean>;
    platform?: NodeJS.Platform;
    postExitDrainMs?: number;
    cleanupTimeoutMs?: number;
    outputMode?: "pipe" | "files";
  };
}

function isSshExecutable(command: string): boolean {
  const base = path.basename(command.trim()).toLowerCase();
  return base === "ssh" || base === "ssh.exe";
}

function positiveSafeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${field} must be a positive safe integer`);
  }
  return value;
}

function nonNegativeSafeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function boundedErrorText(error: Error, limitBytes: number): string {
  const value = Buffer.from(error.message || error.name || "process error", "utf8");
  return value.subarray(0, limitBytes).toString("utf8");
}

/**
 * Runs one non-interactive process with an authoritative deadline. Process
 * exit ends the command; stdout/stderr are allowed a short drain window but a
 * lingering pipe handle cannot turn an exited command into a timeout.
 */
export async function runFiniteProcess(
  spec: FiniteProcessSpec,
  options: FiniteProcessOptions,
): Promise<FiniteProcessResult> {
  const stdoutLimitBytes = positiveSafeInteger(
    options.limits?.stdoutLimitBytes ?? DEFAULT_STDOUT_LIMIT_BYTES,
    "stdoutLimitBytes",
  );
  const stderrLimitBytes = positiveSafeInteger(
    options.limits?.stderrLimitBytes ?? DEFAULT_STDERR_LIMIT_BYTES,
    "stderrLimitBytes",
  );
  const timeoutMs = nonNegativeSafeInteger(options.timeoutMs, "timeoutMs");
  const postExitDrainMs = options.runtime?.postExitDrainMs ?? DEFAULT_POST_EXIT_DRAIN_MS;
  if (!Number.isSafeInteger(postExitDrainMs) || postExitDrainMs < 0) {
    throw new RangeError("postExitDrainMs must be a non-negative safe integer");
  }
  const cleanupTimeoutMs =
    options.runtime?.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  if (!Number.isSafeInteger(cleanupTimeoutMs) || cleanupTimeoutMs <= 0) {
    throw new RangeError("cleanupTimeoutMs must be a positive safe integer");
  }
  const platform = options.runtime?.platform ?? process.platform;
  const outputMode =
    options.runtime?.outputMode
    ?? (platform === "win32" && isSshExecutable(spec.command) ? "files" : "pipe");
  if (options.signal?.aborted) {
    return {
      ok: false,
      stdout: "",
      stderr: "remote command cancelled",
      code: null,
      timedOut: true,
      cleanup: "not_needed",
    };
  }

  return new Promise<FiniteProcessResult>((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutOverflow = false;
    let stderrOverflow = false;
    let timedOut = false;
    let settled = false;
    let exitObserved = false;
    let exitCode: number | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    let outputMonitor: ReturnType<typeof setInterval> | undefined;
    let child: ChildProcess | null = null;
    let onAbort: (() => void) | undefined;
    let terminationRequested = false;
    let outputRoot: string | null = null;
    let stdoutPath: string | null = null;
    let stderrPath: string | null = null;

    const clearTimers = (): void => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (drainTimer) clearTimeout(drainTimer);
      if (cleanupTimer) clearTimeout(cleanupTimer);
      if (outputMonitor) clearInterval(outputMonitor);
      timeoutTimer = undefined;
      drainTimer = undefined;
      cleanupTimer = undefined;
      outputMonitor = undefined;
    };

    const readBoundedFile = (
      file: string | null,
      limitBytes: number,
    ): { text: string; overflow: boolean } => {
      if (!file) return { text: "", overflow: false };
      try {
        const size = fs.statSync(file).size;
        const fd = fs.openSync(file, "r");
        try {
          const readLength = Math.min(limitBytes + 1, size);
          const buffer = Buffer.alloc(readLength);
          const bytesRead = fs.readSync(fd, buffer, 0, readLength, 0);
          const overflow = size > limitBytes || bytesRead > limitBytes;
          return {
            text: buffer.subarray(0, Math.min(bytesRead, limitBytes)).toString("utf8"),
            overflow,
          };
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return { text: "", overflow: false };
      }
    };

    const cleanupOutputFiles = (): void => {
      if (!outputRoot) return;
      try {
        fs.rmSync(outputRoot, { recursive: true, force: true });
      } catch {
        /* the command result must not be replaced by temporary-file cleanup */
      }
      outputRoot = null;
    };

    const captureOutputs = (): { stdout: string; stderr: string } => {
      if (outputMode === "files") {
        const capturedOut = readBoundedFile(stdoutPath, stdoutLimitBytes);
        const capturedErr = readBoundedFile(stderrPath, stderrLimitBytes);
        stdoutOverflow ||= capturedOut.overflow;
        stderrOverflow ||= capturedErr.overflow;
        return { stdout: capturedOut.text, stderr: capturedErr.text };
      }
      return {
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"),
        stderr: Buffer.concat(stderrChunks, stderrBytes).toString("utf8"),
      };
    };

    const finish = (
      code: number | null,
      error?: Error,
      cleanup: FiniteProcessResult["cleanup"] = "not_needed",
    ): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (onAbort) options.signal?.removeEventListener("abort", onAbort);
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        child?.stdin?.destroy();
      } catch {
        /* closing a broken Windows pipe must not replace the command result */
      }
      const captured = captureOutputs();
      const result: FiniteProcessResult = {
        ok:
          !error &&
          !timedOut &&
          !(options.limits?.failOnStdoutOverflow === true && stdoutOverflow) &&
          code === 0,
        stdout: captured.stdout,
        stderr: error
          ? boundedErrorText(error, stderrLimitBytes)
          : captured.stderr,
        code,
        timedOut,
        cleanup,
        ...(stdoutOverflow ? { stdoutOverflow: true } : {}),
        ...(stderrOverflow ? { stderrOverflow: true } : {}),
      };
      cleanupOutputFiles();
      resolve(result);
    };

    const terminate = (): Promise<boolean> => {
      if (!child) return Promise.resolve(true);
      try {
        if (options.runtime?.terminateTree) {
          const result = options.runtime.terminateTree(child);
          if (result && typeof (result as Promise<unknown>).then === "function") {
            return Promise.resolve(result).then((confirmed) => confirmed !== false);
          }
          return Promise.resolve(result !== false);
        }
        const graceMs = Math.min(500, Math.floor(cleanupTimeoutMs / 3));
        return terminateProcessTreeAndWait(child, {
          platform: options.runtime?.platform,
          sigkillDelayMs: graceMs,
          confirmTimeoutMs: Math.max(50, cleanupTimeoutMs - graceMs),
        });
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* process may have already exited */
        }
        return Promise.resolve(false);
      }
    };

    const terminateAndFinish = (): void => {
      if (settled || terminationRequested) return;
      terminationRequested = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (drainTimer) clearTimeout(drainTimer);
      timeoutTimer = undefined;
      drainTimer = undefined;
      cleanupTimer = setTimeout(
        () => finish(null, undefined, "unconfirmed"),
        cleanupTimeoutMs,
      );
      void terminate()
        .then((confirmed) => finish(null, undefined, confirmed ? "confirmed" : "unconfirmed"))
        .catch(() => finish(null, undefined, "unconfirmed"));
    };

    onAbort = (): void => {
      if (settled) return;
      if (exitObserved) {
        finish(exitCode, undefined, "not_needed");
        return;
      }
      timedOut = true;
      terminateAndFinish();
    };

    const spawnFn =
      options.runtime?.spawnFn
      ?? ((command: string, args: readonly string[], spawnOptions: SpawnOptions) =>
        spawn(command, [...args], spawnOptions));
    let spawnError: Error | null = null;
    let stdoutFd: number | undefined;
    let stderrFd: number | undefined;
    const useWindowsHelper =
      platform === "win32"
      && outputMode === "files"
      && !options.runtime?.spawnFn;
    try {
      if (outputMode === "files") {
        outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-finite-"));
        stdoutPath = path.join(outputRoot, "stdout.log");
        stderrPath = path.join(outputRoot, "stderr.log");
      }
      if (useWindowsHelper) {
        const helper = resolveWindowsFiniteExecutor();
        const request = writeWindowsFiniteProcessRequest({
          root: outputRoot!,
          spec,
          stdoutPath: stdoutPath!,
          stderrPath: stderrPath!,
        });
        child = spawnFn(helper, [request], {
          stdio: "ignore",
          shell: false,
          windowsHide: spec.windowsHide,
          env: spec.env,
        });
      } else {
        let outputStdio: Array<"ignore" | "pipe" | number>;
        if (outputMode === "files") {
          stdoutFd = fs.openSync(stdoutPath!, "w+");
          stderrFd = fs.openSync(stderrPath!, "w+");
          outputStdio = [
            spec.input !== undefined ? "pipe" : "ignore",
            stdoutFd,
            stderrFd,
          ];
        } else {
          outputStdio = [spec.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"];
        }
        child = spawnFn(spec.command, spec.args, {
          stdio: outputStdio,
          shell: spec.shell,
          windowsHide: spec.windowsHide,
          env: spec.env,
          ...(platform === "win32" ? {} : { detached: true }),
        });
        if (spec.input !== undefined) {
          child.stdin?.on("error", () => {});
          child.stdin?.end(spec.input);
        }
      }
    } catch (error) {
      spawnError = error as Error;
    } finally {
      if (stdoutFd !== undefined) fs.closeSync(stdoutFd);
      if (stderrFd !== undefined) fs.closeSync(stderrFd);
    }
    if (spawnError) {
      finish(null, spawnError);
      return;
    }
    if (!child) {
      finish(null, new Error("spawn did not return a child process"));
      return;
    }
    const activeChild = child;

    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
      return;
    }

    timeoutTimer = setTimeout(() => {
      if (settled || terminationRequested) return;
      timedOut = true;
      terminateAndFinish();
    }, timeoutMs);

    if (outputMode === "files") {
      outputMonitor = setInterval(() => {
        if (settled || terminationRequested) return;
        try {
          if (stdoutPath && fs.statSync(stdoutPath).size > stdoutLimitBytes) {
            stdoutOverflow = true;
          }
          if (stderrPath && fs.statSync(stderrPath).size > stderrLimitBytes) {
            stderrOverflow = true;
          }
        } catch {
          /* a file can be closing while the process exits */
        }
        if (stdoutOverflow || stderrOverflow) {
          // File-backed Windows workers must stop at the cap; otherwise a
          // verbose command could grow the temporary file without bound.
          terminateAndFinish();
        }
      }, 10);
      outputMonitor.unref?.();
    }

    activeChild.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutOverflow) return;
      const remaining = stdoutLimitBytes - stdoutBytes;
      if (remaining > 0) {
        const prefix =
          chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
        stdoutChunks.push(prefix);
        stdoutBytes += prefix.length;
      }
      if (chunk.length > remaining) {
        stdoutOverflow = true;
        if (options.limits?.failOnStdoutOverflow === true) terminateAndFinish();
      }
    });
    activeChild.stderr?.on("data", (chunk: Buffer) => {
      if (stderrOverflow) return;
      const remaining = stderrLimitBytes - stderrBytes;
      if (remaining > 0) {
        const prefix =
          chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
        stderrChunks.push(prefix);
        stderrBytes += prefix.length;
      }
      if (chunk.length > remaining) stderrOverflow = true;
    });
    activeChild.once("error", (error) => {
      if (!exitObserved && !terminationRequested) finish(null, error);
    });
    activeChild.once("exit", (code) => {
      if (settled || terminationRequested) return;
      exitObserved = true;
      exitCode = code;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
      drainTimer = setTimeout(() => finish(exitCode), postExitDrainMs);
    });
    activeChild.once("close", (code) => {
      if (settled) return;
      if (terminationRequested) return;
      finish(exitObserved ? exitCode : code);
    });
  });
}
