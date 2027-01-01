import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface TerminateProcessTreeOptions {
  platform?: NodeJS.Platform;
  spawnFn?: typeof spawn;
  processKillFn?: (pid: number, signal?: NodeJS.Signals | number) => void;
  sigkillDelayMs?: number;
}

/**
 * Terminates a child process and its entire descendant tree.
 * - Windows: invokes `taskkill /PID <pid> /T /F` first so `.cmd` / wrapper
 *   children do not survive as orphaned processes holding session locks.
 * - POSIX: signals the detached process group (`-pid`) with `SIGTERM` and
 *   escalates to `SIGKILL` after a short grace period unless the child closes.
 */
export function terminateProcessTree(
  child: Pick<ChildProcessWithoutNullStreams, "pid" | "kill"> & Partial<Pick<ChildProcess, "once">>,
  options: TerminateProcessTreeOptions = {},
): void {
  const platform = options.platform ?? process.platform;
  const pid = child.pid;

  if (platform === "win32") {
    if (typeof pid === "number" && pid > 0) {
      const spawner = options.spawnFn ?? spawn;
      try {
        const killer = spawner("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.once("error", () => {
          try {
            child.kill();
          } catch {
            /* ignore fallback kill errors */
          }
        });
        killer.once("exit", (code) => {
          if (code !== 0) {
            try {
              child.kill();
            } catch {
              /* ignore fallback kill errors */
            }
          }
        });
        return;
      } catch {
        /* fallback to direct kill below */
      }
    }
    try {
      child.kill();
    } catch {
      /* process may have already exited */
    }
    return;
  }

  const killProcess = options.processKillFn ?? ((targetPid, signal) => process.kill(targetPid, signal));
  const sigkillDelayMs = options.sigkillDelayMs ?? 2_000;
  if (typeof pid === "number" && pid > 0) {
    try {
      killProcess(-pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }
    const timer = setTimeout(() => {
      try {
        killProcess(-pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
    }, sigkillDelayMs);
    timer.unref?.();
    if (typeof child.once === "function") {
      child.once("close", () => clearTimeout(timer));
    }
    return;
  }

  try {
    child.kill("SIGTERM");
  } catch {
    /* process may have already exited */
  }
}

export interface TerminateProcessTreeWaitOptions extends TerminateProcessTreeOptions {
  confirmTimeoutMs?: number;
}

type WaitableChild = Pick<
  ChildProcess,
  "pid" | "kill" | "once" | "exitCode" | "signalCode"
>;

function childHasExited(child: WaitableChild): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child: WaitableChild, timeoutMs: number): Promise<boolean> {
  if (childHasExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    timer.unref?.();
    child.once("exit", () => finish(true));
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(1, ms));
    timer.unref?.();
  });
}

/**
 * Terminate a child tree and wait for a bounded cleanup receipt. A boolean
 * result distinguishes confirmed cleanup from an issued signal whose
 * descendants could not be verified as gone.
 */
export async function terminateProcessTreeAndWait(
  child: WaitableChild,
  options: TerminateProcessTreeWaitOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const pid = child.pid;
  const confirmTimeoutMs = Math.max(50, options.confirmTimeoutMs ?? 2_000);
  if (platform === "win32" && childHasExited(child)) return true;

  if (platform === "win32") {
    if (typeof pid === "number" && pid > 0) {
      const spawner = options.spawnFn ?? spawn;
      const childExit = waitForChildExit(child, confirmTimeoutMs);
      const killerExit = await new Promise<"confirmed" | "failed">((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (value: "confirmed" | "failed"): void => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(value);
        };
        let killer: ChildProcess;
        try {
          killer = spawner("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
        } catch {
          finish("failed");
          return;
        }
        timer = setTimeout(() => finish("failed"), confirmTimeoutMs);
        timer.unref?.();
        killer.once("error", () => finish("failed"));
        killer.once("exit", (code) => finish(code === 0 ? "confirmed" : "failed"));
      });
      const exited = await childExit;
      if (killerExit === "confirmed" && exited) return true;
    }
    try {
      child.kill("SIGKILL");
    } catch {
      /* process may have exited while taskkill was starting */
    }
    return false;
  }

  const killProcess = options.processKillFn ?? ((targetPid: number, signal?: NodeJS.Signals | number) => {
    process.kill(targetPid, signal);
  });
  const groupExists = (): boolean => {
    if (typeof pid !== "number" || pid <= 0) return false;
    try {
      killProcess(-pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };
  const signalGroup = (signal: NodeJS.Signals): void => {
    if (typeof pid === "number" && pid > 0) {
      try {
        killProcess(-pid, signal);
        return;
      } catch {
        /* fall back to the root child below */
      }
    }
    try {
      child.kill(signal);
    } catch {
      /* process may already be gone */
    }
  };

  signalGroup("SIGTERM");
  const deadline = Date.now() + Math.max(1, options.sigkillDelayMs ?? 2_000);
  const groupGone = (): boolean =>
    typeof pid === "number" && pid > 0 ? !groupExists() : childHasExited(child);
  while (Date.now() < deadline) {
    if (groupGone()) return true;
    await delay(25);
  }
  signalGroup("SIGKILL");
  const confirmDeadline = Date.now() + confirmTimeoutMs;
  while (Date.now() < confirmDeadline) {
    if (groupGone()) return true;
    await delay(25);
  }
  return false;
}
