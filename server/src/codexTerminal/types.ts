import type { IPty } from "node-pty";
import { WebSocket } from "ws";
import type { HostRow } from "../db.js";
import type { HostPathRealPathRuntime } from "../hostPathRealPath.js";
import type { CodexVersionProbeResult } from "../codexTerminalPrereq.js";

export const MAX_INPUT_BYTES = 16 * 1024;
export const MAX_PENDING_INPUT_BYTES = 256 * 1024;
export const MAX_OUTPUT_BYTES = 512 * 1024;
export const MAX_TERMINAL_CWD_LENGTH = 4096;

export interface TerminalTarget {
  kind: "local" | "ssh";
  url: string;
  token: string;
  binary: string;
  serverVersion: string | null;
  codexHome?: string;
}

/** The subset of HostConnection the terminal preparation needs. */
export interface TerminalRequester {
  managedCodexTerminalTarget(): Promise<TerminalTarget>;
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  listPendingRequests(): Array<{ params: Record<string, unknown> }>;
  readonly connected?: boolean;
}

export interface TerminalLaunchOptions {
  /** Deterministic test seam; production always resolves the Hub connection. */
  connection?: TerminalRequester;
  /** Deterministic test seam for the Gateway TUI version probe. */
  probeVersion?: (binary: string) => CodexVersionProbeResult;
  /** Deterministic test seam for remote realpath verification. */
  realPathRuntime?: HostPathRealPathRuntime;
}

export interface TerminalSession {
  id: string;
  userId: string;
  host: HostRow;
  threadId: string;
  /** Local process cwd. Equal to `scopeCwd` on the Gateway host. */
  cwd: string;
  /** Verified thread/workspace root on the Host; remote-only for SSH. */
  scopeCwd: string;
  target: TerminalTarget;
  connection: TerminalRequester;
  process: IPty | null;
  output: string;
  socket: WebSocket | null;
  exited: { code: number; signal?: number } | null;
  inputTail: Promise<void>;
  pendingInputBytes: number;
  disconnectWatch: NodeJS.Timeout | null;
}

export interface CodexTerminalErrorResponse {
  status: number;
  body: Record<string, unknown>;
}

export function sessionKey(userId: string, hostId: string, threadId: string): string {
  return JSON.stringify([userId, hostId, threadId]);
}

export function sendTerminalFrame(
  socket: WebSocket | null,
  message: Record<string, unknown>,
): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

export function logTerminalDiagnostic(context: string, error: unknown): void {
  try {
    const detail =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`[codex-terminal] ${context}: ${detail}\n`);
  } catch {
    /* diagnostics must never turn a handled failure into an unhandled one */
  }
}
