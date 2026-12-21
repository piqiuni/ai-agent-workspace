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

export interface WindowsPinnedImageReaderOptions {
  dataDir?: string;
  /** Test-only observation hook; never serialized or logged. */
  onCompile?: () => void;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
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
  readyResolve?: (runtime: HostRuntime) => void;
  readyReject?: (error: Error) => void;
  pending?: PendingRequest;
}

export interface QueuedWork {
  generation: number;
  signal?: AbortSignal;
  state: "queued" | "running" | "settled";
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  detachAbort: () => void;
}
