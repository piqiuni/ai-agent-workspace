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
