import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { env } from "./env.js";

export const MAX_WINDOWS_PINNED_IMAGE_QUEUE = 32;
export const DEFAULT_IDLE_HOST_TTL_MS = 3 * 60 * 1000;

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
  idleTimeoutMs?: number;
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

export function sameWindowsPath(left: string, right: string): boolean {
  return (
    path.resolve(left).replaceAll("/", "\\").toLowerCase() ===
    path.resolve(right).replaceAll("/", "\\").toLowerCase()
  );
}

export function resolveIdleTimeoutMs(options: WindowsPinnedImageReaderOptions): number {
  if (options.idleTimeoutMs !== undefined) {
    return Number.isSafeInteger(options.idleTimeoutMs) && options.idleTimeoutMs >= 0
      ? options.idleTimeoutMs
      : DEFAULT_IDLE_HOST_TTL_MS;
  }
  const raw = process.env.SOVREL_WINDOWS_IMAGE_HOST_IDLE_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_IDLE_HOST_TTL_MS;
}

export function clearIdleTimer(runtime: HostRuntime): void {
  if (runtime.idleTimer) {
    clearTimeout(runtime.idleTimer);
    runtime.idleTimer = undefined;
  }
}

export async function removeLegacyWindowsPinnedImageCache(
  options: WindowsPinnedImageReaderOptions,
): Promise<void> {
  const dataDir = path.resolve(options.dataDir ?? env.dataDir);
  const legacy = path.join(
    dataDir,
    "native-helpers",
    "win32-pinned-image-reader",
  );
  try {
    const stat = await fs.promises.lstat(legacy);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      await fs.promises.rm(legacy, { force: true });
      return;
    }
    const real = await fs.promises.realpath(legacy);
    if (!sameWindowsPath(real, legacy)) return;
    await fs.promises.rm(legacy, { recursive: true, force: true });
    try {
      await fs.promises.rmdir(path.dirname(legacy));
    } catch {
      // The parent may contain other native helpers from another feature.
    }
  } catch {
    // Missing or intentionally untrusted legacy cache is ignored.
  }
}
