import type { WebSocket } from "ws";
import type { readClaudeTranscript } from "../../claude.js";
import type { authorizedTerminalCwd } from "../../codexTerminal.js";
import type { HostRow } from "../../db.js";

export const MAX_INPUT_BYTES = 16 * 1024;
export const MAX_PENDING_INPUT_BYTES = 256 * 1024;
export const MAX_OUTPUT_BYTES = 512 * 1024;
export const MAX_REMOTE_STDERR_BYTES = 8 * 1024;
export const CLAUDE_SESSION_PREFIX = "claude:";

export class ClaudeTerminalError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "ClaudeTerminalError";
    this.status = status;
    this.code = code;
  }
}

export interface ClaudeTerminalSession {
  id: string;
  userId: string;
  host: HostRow;
  sessionId: string;
  nativeId: string;
  cwd: string;
  binary: string;
  configDir: string;
  process: ClaudeTerminalProcess | null;
  output: string;
  socket: WebSocket | null;
  exited: { code: number; signal?: number } | null;
  pendingInputBytes: number;
  remote: RemoteTerminalIdentity | null;
  cleanup: Promise<RemoteCleanupResult> | null;
  relaunching: Promise<void> | null;
  startedAt: number;
  lastCleanup?: RemoteCleanupResult;
}

/** The small surface shared by a Gateway ConPTY child and an SSH `-tt` stream. */
export interface ClaudeTerminalProcess {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface RemoteTerminalIdentity {
  pidFile: string;
  binary: string;
  nativeId: string;
}

export type RemoteCleanupStatus =
  | "not_remote"
  | "cleaned"
  | "process_not_found"
  | "pid_file_missing"
  | "pid_file_incomplete"
  | "unverified"
  | "still_running"
  | "failed";

export interface RemoteCleanupResult {
  status: RemoteCleanupStatus;
  code: number | null;
  attempts: number;
  timedOut: boolean;
}

export interface ClaudeTerminalInputReceipt {
  type: "input-ack" | "input-error";
  id: string;
  error?: string;
}

export interface ClaudeTerminalLaunch {
  nativeId: string;
  cwd: string;
  binary: string;
  configDir: string;
}

export interface ClaudeTerminalPreparationRuntime {
  /** Test seam; never replaces the Host's transcript binding in production. */
  readTranscript?: typeof readClaudeTranscript;
  authorizeCwd?: typeof authorizedTerminalCwd;
}

export interface ClaudeTerminalRuntime extends ClaudeTerminalPreparationRuntime {
  /** Test seam for the PTY/SSH spawn; production uses the default launchers. */
  launch?: (session: ClaudeTerminalSession) => void;
}
