import { spawn } from "node:child_process";
import type { HostConfig } from "../../db.js";
import { quote, remoteCommand, sshArgs } from "../../rpc/ssh.js";
import { sshChildEnvironment } from "./env.js";
import type {
  ClaudeTerminalSession,
  RemoteCleanupResult,
  RemoteCleanupStatus,
  RemoteTerminalIdentity,
} from "./types.js";

function cleanupResult(
  status: RemoteCleanupStatus,
  code: number | null,
  attempts = 0,
  timedOut = false,
): RemoteCleanupResult {
  return { status, code, attempts, timedOut };
}

/** Map cleanup exit codes without ever treating an unclear result as success. */
export function remoteCleanupStatus(
  code: number | null,
  timedOut = false,
): RemoteCleanupStatus {
  if (timedOut) return "failed";
  switch (code) {
    case 0:
      return "cleaned";
    case 10:
      return "pid_file_missing";
    case 11:
      return "pid_file_incomplete";
    case 12:
      // The PID file existed but its process is gone; nothing live remains.
      return "process_not_found";
    case 13:
      return "unverified";
    case 14:
      return "still_running";
    default:
      return "failed";
  }
}

function cleanupConfirmed(status: RemoteCleanupStatus): boolean {
  return status === "cleaned" || status === "process_not_found";
}

function cleanupScript(remote: RemoteTerminalIdentity): string {
  const marker = `--resume ${remote.nativeId}`;
  return [
    "set -u",
    `pid_file=${quote(remote.pidFile)}`,
    'if [ ! -e "$pid_file" ]; then exit 10; fi',
    'if [ ! -s "$pid_file" ]; then exit 11; fi',
    'pid=$(cat -- "$pid_file" 2>/dev/null) || exit 11',
    'case "$pid" in ""|*[!0-9]*) rm -f -- "$pid_file"; exit 11 ;; esac',
    'if [ ! -r "/proc/$pid/cmdline" ]; then rm -f -- "$pid_file"; exit 12; fi',
    'args=$(tr "\\0" " " < "/proc/$pid/cmdline" 2>/dev/null || true)',
    `case "$args" in *${quote(remote.binary)}*${quote(marker)}*)`,
    '  kill -TERM "$pid" 2>/dev/null || true',
    '  for _ in 1 2; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done',
    '  args=$(tr "\\0" " " < "/proc/$pid/cmdline" 2>/dev/null || true)',
    `  case "$args" in *${quote(remote.binary)}*${quote(marker)}*) kill -KILL "$pid" 2>/dev/null || true ;; esac`,
    '  if kill -0 "$pid" 2>/dev/null; then exit 14; fi',
    '  ;;',
    '*)',
    '  exit 13',
    '  ;;',
    'esac',
    'rm -f -- "$pid_file"',
  ].join("\n");
}

function runCleanupScript(
  config: HostConfig,
  script: string,
  timeoutMs: number,
): Promise<{ code: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let child: ReturnType<typeof spawn> | null = null;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill("SIGTERM");
      } catch {
        /* bounded cleanup */
      }
      finish(null);
      setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch {
          /* abandoned */
        }
      }, 1_000);
    }, timeoutMs);
    try {
      child = spawn(
        "ssh",
        [...sshArgs(config, 4), remoteCommand(config, ["sh", "-c", script])],
        {
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
          env: sshChildEnvironment(),
        },
      );
    } catch {
      finish(null);
      return;
    }
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code));
  });
}

/**
 * Precise cleanup of a remote Claude process. The PID comes from our own
 * no-clobber file, and the command line must still contain both the configured
 * executable and this native session ID before any signal is sent.
 *
 * "PID file missing" and "cleanup complete" stay distinct. A terminal closed
 * during startup gets a bounded handshake window for the PID file to appear.
 */
export async function cleanupRemote(
  session: ClaudeTerminalSession,
  options: { waitMs?: number } = {},
): Promise<RemoteCleanupResult> {
  const remote = session.remote;
  if (!remote) return cleanupResult("not_remote", 0);

  const previous = session.cleanup;
  if (previous) {
    const result = await previous;
    if (cleanupConfirmed(result.status)) return result;
  }

  const recentlyStarted = Date.now() - session.startedAt < 10_000;
  const waitMs = options.waitMs ?? (recentlyStarted ? 2_000 : 0);
  const deadline = Date.now() + waitMs;
  const operation = (async (): Promise<RemoteCleanupResult> => {
    const script = cleanupScript(remote);
    let attempts = 0;
    let result: RemoteCleanupResult;
    for (;;) {
      attempts += 1;
      // Stay inside the Gateway's shutdown grace period even when SSH is slow.
      const outcome = await runCleanupScript(session.host.config, script, 6_000);
      const status = remoteCleanupStatus(outcome.code, outcome.timedOut);
      result = cleanupResult(status, outcome.code, attempts, outcome.timedOut);
      if (cleanupConfirmed(status)) break;
      // During startup the PID file can appear before the shell execs Claude,
      // so an unverified command line is retryable inside the window too.
      if (
        status !== "pid_file_missing" &&
        status !== "pid_file_incomplete" &&
        status !== "unverified" &&
        status !== "still_running"
      ) {
        break;
      }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    session.lastCleanup = result;
    return result;
  })();

  session.cleanup = operation;
  try {
    return await operation;
  } finally {
    if (session.cleanup === operation) session.cleanup = null;
  }
}
