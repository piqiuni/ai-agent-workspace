import type { ChildProcessWithoutNullStreams } from "node:child_process";

export const MAX_WINDOWS_PINNED_IMAGE_QUEUE = 32;

export class WindowsPinnedImageReaderUnavailableError extends Error {
  constructor(
    readonly code: "busy" | "unavailable" = "unavailable",
    readonly queueLength = 0,
  ) {
    super(
      code === "busy"
        ? "Windows pinned image reader queue is busy"
        : "Windows pinned image reader is unavailable",
    );
    this.name = "WindowsPinnedImageReaderUnavailableError";
  }
}

export class WindowsPinnedImageReaderCancelledError extends Error {
  constructor() {
    super("Windows pinned image read cancelled");
    this.name = "AbortError";
  }
}

export class WindowsPinnedImageReaderTimedOutError extends Error {
  constructor() {
    super("Windows pinned image read timed out");
    this.name = "TimeoutError";
  }
}

export interface WindowsPinnedImageReaderOptions {
  dataDir?: string;
  /** Test-only observation hook; never serialized or logged. */
  onCompile?: () => void;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface WindowsPinnedImageReaderResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  stdoutOverflow?: boolean;
}

export interface PendingRequest {
  id: number;
  maxBytes: number;
  resolve: (result: WindowsPinnedImageReaderResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export interface HostRuntime {
  child: ChildProcessWithoutNullStreams;
  executable: string;
  generation: number;
  dead: boolean;
  ready: boolean;
  lineChunks: Buffer[];
  lineBytes: number;
  stderrBytes: number;
  startupTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
  readyResolve?: (runtime: HostRuntime) => void;
  readyReject?: (error: Error) => void;
  pending?: PendingRequest;
}

export interface QueuedWork {
  generation: number;
  deadlineAt: number;
  signal?: AbortSignal;
  state: "queued" | "running" | "settled";
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  detachAbort: () => void;
  timeoutTimer?: ReturnType<typeof setTimeout>;
}

export function validBase64(value: unknown, maxLength: number): value is string {
  if (
    typeof value !== "string" ||
    value.length > maxLength ||
    value.length % 4 !== 0
  ) {
    return false;
  }
  let padding = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 61) {
      padding += 1;
      if (padding > 2) return false;
      continue;
    }
    if (
      padding > 0 ||
      !(
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) ||
        code === 43 ||
        code === 47
      )
    ) {
      return false;
    }
  }
  return true;
}
