import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const WRITER_LOCKS_DIR = "thread-writer-locks";
const MAX_LOCK_READ_BYTES = 512;
const POSIX_PROBE_TIMEOUT_MS = 1_500;
const LOCK_BUSY_CODES = new Set(["EBUSY", "EACCES", "EPERM", "EAGAIN", "EWOULDBLOCK"]);

export type LocalCodexWriterLockReason =
  | "invalid_thread_id"
  | "hub_owned"
  | "no_lock_file"
  | "os_lock_busy"
  | "posix_flock_busy"
  | "lock_pid_alive"
  | "lock_content_present"
  | "stale_lock_file"
  | "unlocked";

export interface LocalCodexWriterLockInspection {
  externalBusy: boolean;
  lockPath: string | null;
  reason: LocalCodexWriterLockReason;
}

export type PosixLockProbeResult = "busy" | "free" | "unavailable";

export interface InspectLocalCodexExternalBusyOptions {
  hubOwned?: boolean;
  codexHome?: string | null;
  /** Test seam for platform-specific branch verification. */
  platform?: NodeJS.Platform;
  /** Test seam for POSIX advisory lock inspection. */
  probePosixLock?: (lockPath: string) => PosixLockProbeResult;
  /** Test seam for PID liveness checks when lock files carry PID metadata. */
  isPidAlive?: (pid: number) => boolean;
}

function expandHomeDir(raw: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

/**
 * Resolves the active local `CODEX_HOME` directory following Codex CLI rules:
 * explicit host config > `process.env.CODEX_HOME` > `~/.codex`.
 */
export function resolveCodexHome(codexHome?: string | null): string {
  const explicit = typeof codexHome === "string" ? codexHome.trim() : "";
  if (explicit) return path.resolve(expandHomeDir(explicit));
  const fromEnv = typeof process.env.CODEX_HOME === "string" ? process.env.CODEX_HOME.trim() : "";
  if (fromEnv) return path.resolve(expandHomeDir(fromEnv));
  return path.join(os.homedir(), ".codex");
}

function sanitizeThreadId(rawThreadId: string): string | null {
  const trimmed = String(rawThreadId ?? "").trim();
  if (
    !trimmed ||
    trimmed.length > 256 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function codexWriterLockPath(
  rawThreadId: string,
  codexHome?: string | null,
): string | null {
  const cleanId = sanitizeThreadId(rawThreadId);
  if (!cleanId) return null;
  return path.join(resolveCodexHome(codexHome), WRITER_LOCKS_DIR, `${cleanId}.lock`);
}

function extractPidFromLockContent(content: string): number | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { pid?: unknown };
      const pid = typeof parsed.pid === "number" ? parsed.pid : Number(parsed.pid);
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch {
      /* ignore non-JSON metadata */
    }
  }
  const match = /\bpid\s*[:=]\s*(\d+)\b/i.exec(trimmed);
  if (match) {
    const pid = Number.parseInt(match[1]!, 10);
    if (Number.isSafeInteger(pid) && pid > 0) return pid;
  }
  return null;
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

/**
 * Non-invasively probes an advisory POSIX `flock` lock using a non-blocking
 * shared lock (`LOCK_SH | LOCK_NB`). If an external writer holds an exclusive
 * `LOCK_EX`, the shared probe immediately fails without disturbing the writer.
 */
function defaultProbePosixLock(lockPath: string): PosixLockProbeResult {
  const flock = spawnSync("flock", ["-s", "-n", "-E", "75", lockPath, "true"], {
    timeout: POSIX_PROBE_TIMEOUT_MS,
    encoding: "utf8",
    windowsHide: true,
  });
  if (!flock.error) {
    if (flock.status === 0) return "free";
    if (flock.status === 75) return "busy";
  }

  const pyScript = [
    "import fcntl, sys",
    "try:",
    "    with open(sys.argv[1], 'rb') as f:",
    "        fcntl.flock(f.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)",
    "except BlockingIOError:",
    "    sys.exit(75)",
    "except OSError:",
    "    sys.exit(76)",
    "sys.exit(0)",
  ].join("\n");
  const py = spawnSync("python3", ["-c", pyScript, lockPath], {
    timeout: POSIX_PROBE_TIMEOUT_MS,
    encoding: "utf8",
    windowsHide: true,
  });
  if (!py.error) {
    if (py.status === 0) return "free";
    if (py.status === 75) return "busy";
  }
  return "unavailable";
}

/**
 * Read-only inspection of `$CODEX_HOME/thread-writer-locks/<rawThreadId>.lock`
 * to determine whether an external Codex process (such as Paseo, Desktop, or
 * native CLI) actively holds the OS writer lock for this thread.
 */
export function inspectLocalCodexExternalBusy(
  rawThreadId: string,
  options: InspectLocalCodexExternalBusyOptions = {},
): LocalCodexWriterLockInspection {
  const lockPath = codexWriterLockPath(rawThreadId, options.codexHome);
  if (!lockPath) {
    return { externalBusy: false, lockPath: null, reason: "invalid_thread_id" };
  }
  if (options.hubOwned) {
    return { externalBusy: false, lockPath, reason: "hub_owned" };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code && LOCK_BUSY_CODES.has(code)) {
      return { externalBusy: true, lockPath, reason: "os_lock_busy" };
    }
    return { externalBusy: false, lockPath, reason: "no_lock_file" };
  }
  if (!stat.isFile()) {
    return { externalBusy: false, lockPath, reason: "no_lock_file" };
  }

  let fd: number | null = null;
  let content = "";
  try {
    fd = fs.openSync(lockPath, "r");
    const buffer = Buffer.alloc(MAX_LOCK_READ_BYTES);
    // On Windows, codex app-server holds a mandatory LockFileEx byte-range lock
    // on the 0-byte lock file: openSync("r") succeeds, while readSync() fails
    // immediately with EBUSY as long as the writer process is alive.
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead > 0) {
      content = buffer.toString("utf8", 0, bytesRead).trim();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { externalBusy: false, lockPath, reason: "no_lock_file" };
    }
    if (code && LOCK_BUSY_CODES.has(code)) {
      return { externalBusy: true, lockPath, reason: "os_lock_busy" };
    }
    return { externalBusy: false, lockPath, reason: "unlocked" };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best-effort descriptor close */
      }
    }
  }

  const checkPid = options.isPidAlive ?? defaultIsPidAlive;
  if (content) {
    const pid = extractPidFromLockContent(content);
    if (pid !== null) {
      if (checkPid(pid)) {
        return { externalBusy: true, lockPath, reason: "lock_pid_alive" };
      }
      return { externalBusy: false, lockPath, reason: "stale_lock_file" };
    }
    return { externalBusy: true, lockPath, reason: "lock_content_present" };
  }

  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    const probe = (options.probePosixLock ?? defaultProbePosixLock)(lockPath);
    if (probe === "busy") {
      return { externalBusy: true, lockPath, reason: "posix_flock_busy" };
    }
    if (probe === "free") {
      return { externalBusy: false, lockPath, reason: "stale_lock_file" };
    }
  }

  return { externalBusy: false, lockPath, reason: "stale_lock_file" };
}
