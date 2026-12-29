import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import zlib from "node:zlib";
import { env } from "./env.js";
import {
  MAX_WINDOWS_PINNED_IMAGE_QUEUE,
  WindowsPinnedImageReaderCancelledError,
  WindowsPinnedImageReaderTimedOutError,
  WindowsPinnedImageReaderUnavailableError,
  validBase64,
  type HostRuntime,
  type PendingRequest,
  type QueuedWork,
  type WindowsPinnedImageReaderOptions,
  type WindowsPinnedImageReaderResult,
} from "./windowsPinnedImageReaderTypes.js";

export {
  MAX_WINDOWS_PINNED_IMAGE_QUEUE,
  WindowsPinnedImageReaderUnavailableError,
} from "./windowsPinnedImageReaderTypes.js";
export type {
  WindowsPinnedImageReaderOptions,
  WindowsPinnedImageReaderResult,
} from "./windowsPinnedImageReaderTypes.js";

const WINDOWS_PINNED_IMAGE_READER_SOURCE = (() => {
  const trustedSha256 =
    "a7c157a607d9d669e8708724d695edd119023710fd846d7d0d5bbbb4b06aea67";
  const candidates = [
    path.join(import.meta.dirname, "windowsPinnedImageReader.cs"),
    path.resolve(import.meta.dirname, "..", "src", "windowsPinnedImageReader.cs"),
  ];
  for (const candidate of candidates) {
    try {
      const source = fs
        .readFileSync(candidate, "utf8")
        .replace(/\r\n/g, "\n");
      const digest = crypto.createHash("sha256").update(source, "utf8").digest("hex");
      if (digest !== trustedSha256) continue;
      return source;
    } catch {
      // Try the source-tree fallback when running compiled JS in-repo.
    }
  }
  throw new WindowsPinnedImageReaderUnavailableError();
})();

const HOST_PROTOCOL = "sovrel-windows-image-reader-v1";
const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_IDLE_HOST_TTL_MS = 3 * 60 * 1000;
const READY_LINE_LIMIT_BYTES = 64 * 1024;
const RESPONSE_OVERHEAD_BYTES = 520 * 1024;
const MAX_REQUEST_LINE_BYTES = 256 * 1024;

const HOST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$typeDefinition = @'",
  WINDOWS_PINNED_IMAGE_READER_SOURCE,
  "'@",
  "Add-Type -TypeDefinition $typeDefinition -Language CSharp",
  "[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)",
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
  "[Console]::Out.WriteLine('{\"ready\":true,\"protocol\":\"sovrel-windows-image-reader-v1\"}')",
  "[Console]::Out.Flush()",
  "while ($true) {",
  "  $line = [Console]::In.ReadLine()",
  "  if ($null -eq $line) { break }",
  "  $id = 0",
  "  try {",
  "    $request = $line | ConvertFrom-Json",
  "    $id = [long]$request.id",
  "    $maxBytes = [long]$request.maxBytes",
  "    if ($id -le 0 -or $maxBytes -le 0) { throw 'invalid request' }",
  "    $result = [SovrelWindowsPinnedImageReader]::Read([string]$request.root, [string]$request.target, $maxBytes)",
  "    if ([int]$result.Code -eq 0) {",
  "      $response = [ordered]@{ id = $id; code = 0; rootB64 = $result.RootB64; targetB64 = $result.TargetB64; dataB64 = $result.DataB64 }",
  "    } else {",
  "      $response = [ordered]@{ id = $id; code = [int]$result.Code; rootB64 = $null; targetB64 = $null; dataB64 = $null }",
  "    }",
  "  } catch {",
  "    $response = [ordered]@{ id = $id; code = 11; rootB64 = $null; targetB64 = $null; dataB64 = $null }",
  "  }",
  "  [Console]::Out.WriteLine(($response | ConvertTo-Json -Compress -Depth 3))",
  "  [Console]::Out.Flush()",
  "}",
].join("\n");

function encodedHostCommand(): string {
  const compressed = zlib
    .gzipSync(Buffer.from(HOST_SCRIPT, "utf8"), { level: 9 })
    .toString("base64");
  const bootstrap = [
    "$ErrorActionPreference = 'Stop'",
    `$payload = [Convert]::FromBase64String('${compressed}')`,
    "$stream = [IO.MemoryStream]::new($payload)",
    "$gzip = [IO.Compression.GZipStream]::new($stream, [IO.Compression.CompressionMode]::Decompress)",
    "$reader = [IO.StreamReader]::new($gzip, [Text.Encoding]::UTF8, $true)",
    "$script = $reader.ReadToEnd()",
    "$reader.Dispose(); $gzip.Dispose(); $stream.Dispose()",
    "Invoke-Expression $script",
  ].join("\n");
  return Buffer.from(bootstrap, "utf16le").toString("base64");
}

const ENCODED_HOST_COMMAND = encodedHostCommand();

let activeHost: HostRuntime | null = null;
let startingHost: Promise<HostRuntime> | null = null;
let startingHostGeneration = 0;
const liveHosts = new Set<HostRuntime>();
const workQueue: QueuedWork[] = [];
let activeWork: QueuedWork | null = null;
let lifecycleGeneration = 0;
let closing = false;
let closingPromise: Promise<void> | null = null;
let nextRequestId = 1;
let exitHookInstalled = false;

function resolveIdleTimeoutMs(options: WindowsPinnedImageReaderOptions): number {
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

function clearIdleTimer(runtime: HostRuntime): void {
  if (runtime.idleTimer) {
    clearTimeout(runtime.idleTimer);
    runtime.idleTimer = undefined;
  }
}

function scheduleIdleShutdown(
  runtime: HostRuntime,
  options: WindowsPinnedImageReaderOptions,
): void {
  clearIdleTimer(runtime);
  const ttlMs = resolveIdleTimeoutMs(options);
  if (ttlMs <= 0 || runtime.dead || closing || activeWork || workQueue.length > 0) {
    return;
  }
  runtime.idleTimer = setTimeout(() => {
    runtime.idleTimer = undefined;
    if (
      closing ||
      runtime.dead ||
      runtime !== activeHost ||
      activeWork !== null ||
      workQueue.length > 0 ||
      runtime.pending
    ) {
      return;
    }
    runtime.dead = true;
    activeHost = null;
    void terminateHostRuntime(runtime);
  }, ttlMs);
  runtime.idleTimer.unref?.();
}

function unavailable(): WindowsPinnedImageReaderUnavailableError {
  return new WindowsPinnedImageReaderUnavailableError();
}

function busy(): WindowsPinnedImageReaderUnavailableError {
  return new WindowsPinnedImageReaderUnavailableError(
    "busy",
    workQueue.length,
  );
}

function cancelledError(): WindowsPinnedImageReaderCancelledError {
  return new WindowsPinnedImageReaderCancelledError();
}

function timedOutError(): WindowsPinnedImageReaderTimedOutError {
  return new WindowsPinnedImageReaderTimedOutError();
}

function cancelledResult(message = "image read cancelled"): WindowsPinnedImageReaderResult {
  return {
    ok: false,
    stdout: "",
    stderr: message,
    code: null,
    timedOut: true,
  };
}

function sameWindowsPath(left: string, right: string): boolean {
  return (
    path.resolve(left).replaceAll("/", "\\").toLowerCase() ===
    path.resolve(right).replaceAll("/", "\\").toLowerCase()
  );
}

function verifiedSystemPowerShell(): string | null {
  const roots = [process.env.SystemRoot, process.env.WINDIR].filter(
    (value): value is string => Boolean(value),
  );
  for (const root of new Set(roots)) {
    const expected = path.resolve(
      root,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    try {
      const real =
        typeof fs.realpathSync.native === "function"
          ? fs.realpathSync.native(expected)
          : fs.realpathSync(expected);
      const stat = fs.statSync(real);
      if (sameWindowsPath(real, expected) && stat.isFile() && stat.size > 0) {
        return real;
      }
    } catch {
      // Try the next system-root spelling.
    }
  }
  return null;
}

function responseLimitBytes(maxBytes: number): number {
  return 4 * Math.ceil(maxBytes / 3) + RESPONSE_OVERHEAD_BYTES;
}

function resultForError(code: number): WindowsPinnedImageReaderResult {
  return {
    ok: false,
    stdout: "",
    stderr: "",
    code,
    timedOut: false,
  };
}

function clearPending(runtime: HostRuntime): void {
  const pending = runtime.pending;
  if (!pending) return;
  runtime.pending = undefined;
  clearTimeout(pending.timer);
  if (pending.signal && pending.onAbort) {
    pending.signal.removeEventListener("abort", pending.onAbort);
  }
}

function failHost(runtime: HostRuntime, error?: Error): void {
  if (runtime.dead) return;
  runtime.dead = true;
  if (runtime.startupTimer) clearTimeout(runtime.startupTimer);
  if (activeHost === runtime) activeHost = null;
  runtime.readyReject?.(error ?? unavailable());
  runtime.readyReject = undefined;
  runtime.readyResolve = undefined;
  const pending = runtime.pending;
  clearPending(runtime);
  pending?.reject(error ?? unavailable());
  if (runtime.child.exitCode === null) {
    try {
      runtime.child.kill("SIGTERM");
    } catch {
      // The process may already be gone.
    }
  }
}

function handleHostLine(runtime: HostRuntime, line: string): void {
  let message: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw unavailable();
    }
    message = parsed as Record<string, unknown>;
  } catch {
    failHost(runtime);
    return;
  }

  if (!runtime.ready) {
    if (message.ready !== true || message.protocol !== HOST_PROTOCOL) {
      failHost(runtime);
      return;
    }
    runtime.ready = true;
    if (runtime.startupTimer) clearTimeout(runtime.startupTimer);
    const resolve = runtime.readyResolve;
    runtime.readyResolve = undefined;
    runtime.readyReject = undefined;
    resolve?.(runtime);
    return;
  }

  const pending = runtime.pending;
  if (!pending || message.id !== pending.id) {
    failHost(runtime);
    return;
  }
  const code = message.code;
  if (!Number.isSafeInteger(code) || (code as number) < 0 || (code as number) > 127) {
    failHost(runtime);
    return;
  }
  clearPending(runtime);
  if (code !== 0) {
    pending.resolve(resultForError(code as number));
    return;
  }

  const maxDataLength = 4 * Math.ceil(pending.maxBytes / 3);
  const maxPathLength = 256 * 1024;
  if (
    !validBase64(message.rootB64, maxPathLength) ||
    !validBase64(message.targetB64, maxPathLength) ||
    !validBase64(message.dataB64, maxDataLength)
  ) {
    pending.reject(unavailable());
    failHost(runtime);
    return;
  }
  pending.resolve({
    ok: true,
    stdout: `SOVREL_IMAGE_READ_V1\n${message.rootB64}\n${message.targetB64}\n${message.dataB64}\n`,
    stderr: "",
    code: 0,
    timedOut: false,
  });
}

function handleHostChunk(runtime: HostRuntime, chunk: Buffer): void {
  if (runtime.dead) return;
  let offset = 0;
  while (offset < chunk.length) {
    const newline = chunk.indexOf(0x0a, offset);
    const end = newline === -1 ? chunk.length : newline;
    if (end > offset) {
      const part = chunk.subarray(offset, end);
      runtime.lineChunks.push(part);
      runtime.lineBytes += part.length;
    }
    const limit = runtime.pending
      ? responseLimitBytes(runtime.pending.maxBytes)
      : READY_LINE_LIMIT_BYTES;
    if (runtime.lineBytes > limit) {
      failHost(runtime);
      return;
    }
    if (newline === -1) return;
    const line = Buffer.concat(runtime.lineChunks, runtime.lineBytes).toString("utf8");
    runtime.lineChunks = [];
    runtime.lineBytes = 0;
    handleHostLine(runtime, line);
    if (runtime.dead) return;
    offset = newline + 1;
  }
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const runtime of liveHosts) {
      if (runtime.child.exitCode === null) {
        try {
          runtime.child.kill("SIGTERM");
        } catch {
          // Best-effort child cleanup during process exit.
        }
      }
    }
  });
}

function startHost(
  options: WindowsPinnedImageReaderOptions,
  generation: number,
): Promise<HostRuntime> {
  if (closing || generation !== lifecycleGeneration) {
    return Promise.reject(unavailable());
  }
  const executable = verifiedSystemPowerShell();
  if (!executable) return Promise.reject(unavailable());
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  if (!Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs <= 0) {
    return Promise.reject(unavailable());
  }

  let child: ChildProcessWithoutNullStreams;
  try {
    options.onCompile?.();
    child = spawn(
      executable,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        ENCODED_HOST_COMMAND,
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      },
    );
  } catch {
    return Promise.reject(unavailable());
  }
  installExitHook();

  const runtime: HostRuntime = {
    child,
    executable,
    generation,
    dead: false,
    ready: false,
    lineChunks: [],
    lineBytes: 0,
    stderrBytes: 0,
  };
  liveHosts.add(runtime);
  return new Promise<HostRuntime>((resolve, reject) => {
    runtime.readyResolve = resolve;
    runtime.readyReject = reject;
    runtime.startupTimer = setTimeout(() => failHost(runtime), startupTimeoutMs);
    child.stdout.on("data", (chunk: Buffer) => handleHostChunk(runtime, chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      runtime.stderrBytes = Math.min(
        64 * 1024,
        runtime.stderrBytes + chunk.length,
      );
    });
    child.once("error", () => failHost(runtime));
    child.once("close", () => {
      liveHosts.delete(runtime);
      failHost(runtime);
    });
  });
}

async function ensureHost(
  options: WindowsPinnedImageReaderOptions,
  expectedGeneration: number,
): Promise<HostRuntime> {
  if (closing || expectedGeneration !== lifecycleGeneration) throw unavailable();
  if (
    activeHost &&
    !activeHost.dead &&
    activeHost.ready &&
    activeHost.generation === expectedGeneration
  ) {
    clearIdleTimer(activeHost);
    return activeHost;
  }
  if (startingHost && startingHostGeneration === expectedGeneration) {
    const runtime = await startingHost;
    if (closing || expectedGeneration !== lifecycleGeneration) throw unavailable();
    return runtime;
  }
  const starting = startHost(options, expectedGeneration)
    .then((runtime) => {
      if (closing || expectedGeneration !== lifecycleGeneration) {
        failHost(runtime);
        throw unavailable();
      }
      activeHost = runtime;
      return runtime;
    })
    .finally(() => {
      if (startingHost === starting) startingHost = null;
    });
  startingHost = starting;
  startingHostGeneration = expectedGeneration;
  return starting;
}

function settleWork(entry: QueuedWork, error?: Error, value?: unknown): void {
  if (entry.state === "settled") return;
  entry.state = "settled";
  if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
  entry.detachAbort();
  if (error) entry.reject(error);
  else entry.resolve(value);
}

function drainWorkQueue(): void {
  if (closing || activeWork) return;
  const entry = workQueue.shift();
  if (!entry) return;
  if (entry.state !== "queued") {
    drainWorkQueue();
    return;
  }
  entry.state = "running";
  activeWork = entry;
  void (async () => {
    try {
      if (closing || entry.generation !== lifecycleGeneration) {
        throw unavailable();
      }
      if (Date.now() >= entry.deadlineAt) throw timedOutError();
      const value = await entry.task();
      settleWork(entry, undefined, value);
    } catch (error) {
      settleWork(
        entry,
        error instanceof Error ? error : unavailable(),
      );
    } finally {
      if (activeWork === entry) activeWork = null;
      if (!closing) drainWorkQueue();
    }
  })();
}

function enqueueFenced<T>(
  task: (generation: number, deadlineAt: number) => Promise<T>,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<T> {
  if (closing) return Promise.reject(unavailable());
  if (signal?.aborted) return Promise.reject(cancelledError());
  if (workQueue.length >= MAX_WINDOWS_PINNED_IMAGE_QUEUE) {
    return Promise.reject(busy());
  }
  const generation = lifecycleGeneration;
  const deadlineAt = timeoutMs === undefined ? Number.MAX_SAFE_INTEGER : Date.now() + timeoutMs;
  return new Promise<T>((resolve, reject) => {
    const entry: QueuedWork = {
      generation,
      deadlineAt,
      ...(signal ? { signal } : {}),
      state: "queued",
      task: () => task(generation, deadlineAt),
      resolve: (value) => resolve(value as T),
      reject,
      detachAbort: () => undefined,
    };
    if (signal) {
      const onAbort = (): void => {
        if (entry.state === "settled") return;
        if (entry.state === "queued") {
          const index = workQueue.indexOf(entry);
          if (index >= 0) workQueue.splice(index, 1);
          settleWork(entry, cancelledError());
        } else if (entry.state === "running") {
          settleWork(entry, cancelledError());
          invalidateHostGeneration(entry.generation);
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.detachAbort = () => signal.removeEventListener("abort", onAbort);
    }
    if (timeoutMs !== undefined) {
      entry.timeoutTimer = setTimeout(() => {
        if (entry.state === "settled") return;
        const wasRunning = entry.state === "running";
        if (!wasRunning) {
          const index = workQueue.indexOf(entry);
          if (index >= 0) workQueue.splice(index, 1);
        }
        settleWork(entry, timedOutError());
        if (wasRunning) invalidateHostGeneration(entry.generation);
      }, timeoutMs);
    }
    workQueue.push(entry);
    drainWorkQueue();
  });
}

async function requestHost(
  runtime: HostRuntime,
  root: string,
  target: string,
  maxBytes: number,
  deadlineAt: number,
  options: WindowsPinnedImageReaderOptions,
): Promise<WindowsPinnedImageReaderResult> {
  if (options.signal?.aborted) {
    return {
      ok: false,
      stdout: "",
      stderr: "image read cancelled",
      code: null,
      timedOut: true,
    };
  }
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) throw timedOutError();
  const id = nextRequestId;
  nextRequestId = nextRequestId >= Number.MAX_SAFE_INTEGER ? 1 : nextRequestId + 1;
  const line = `${JSON.stringify({ id, root, target, maxBytes })}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_REQUEST_LINE_BYTES) throw unavailable();

  return new Promise<WindowsPinnedImageReaderResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = runtime.pending;
      if (!pending || pending.id !== id) return;
      clearPending(runtime);
      pending.resolve({
        ok: false,
        stdout: "",
        stderr: "",
        code: null,
        timedOut: true,
      });
      failHost(runtime);
    }, remainingMs);
    const pending: PendingRequest = {
      id,
      maxBytes,
      resolve,
      reject,
      timer,
      ...(options.signal ? { signal: options.signal } : {}),
    };
    if (options.signal) {
      pending.onAbort = () => {
        if (runtime.pending?.id !== id) return;
        clearPending(runtime);
        resolve({
          ok: false,
          stdout: "",
          stderr: "image read cancelled",
          code: null,
          timedOut: true,
        });
        failHost(runtime);
      };
      options.signal.addEventListener("abort", pending.onAbort, { once: true });
    }
    runtime.pending = pending;
    runtime.child.stdin.write(line, (error) => {
      if (error) failHost(runtime);
    });
  });
}

async function removeLegacyWindowsPinnedImageCache(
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

export async function prewarmWindowsPinnedImageReader(
  options: WindowsPinnedImageReaderOptions = {},
): Promise<string> {
  if (process.platform !== "win32") throw unavailable();
  if (closing) throw unavailable();
  if (options.signal?.aborted) throw cancelledError();
  const generation = lifecycleGeneration;
  await removeLegacyWindowsPinnedImageCache(options);
  if (closing || generation !== lifecycleGeneration) throw unavailable();
  if (options.signal?.aborted) throw cancelledError();
  const runtime = await ensureHost(options, generation);
  if (closing || generation !== lifecycleGeneration) throw unavailable();
  if (options.signal?.aborted) throw cancelledError();
  scheduleIdleShutdown(runtime, options);
  return runtime.executable;
}

export async function runWindowsPinnedImageReader(
  root: string,
  target: string,
  maxBytes: number,
  options: WindowsPinnedImageReaderOptions = {},
): Promise<WindowsPinnedImageReaderResult> {
  if (process.platform !== "win32" || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw unavailable();
  }
  if (options.signal?.aborted) {
    return cancelledResult();
  }
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw unavailable();
  try {
    return await enqueueFenced(async (generation, deadlineAt) => {
      if (closing || generation !== lifecycleGeneration) throw unavailable();
      if (options.signal?.aborted) return cancelledResult();
      if (Date.now() >= deadlineAt) throw timedOutError();
      await removeLegacyWindowsPinnedImageCache(options);
      if (closing || generation !== lifecycleGeneration) throw unavailable();
      if (options.signal?.aborted) return cancelledResult();
      if (Date.now() >= deadlineAt) throw timedOutError();
      const runtime = await ensureHost(options, generation);
      if (closing || generation !== lifecycleGeneration) throw unavailable();
      if (options.signal?.aborted) return cancelledResult();
      if (Date.now() >= deadlineAt) throw timedOutError();
      try {
        return await requestHost(
          runtime,
          root,
          target,
          maxBytes,
          deadlineAt,
          options,
        );
      } finally {
        scheduleIdleShutdown(runtime, options);
      }
    }, options.signal, timeoutMs);
  } catch (error) {
    if (error instanceof WindowsPinnedImageReaderCancelledError) {
      return cancelledResult();
    }
    if (error instanceof WindowsPinnedImageReaderTimedOutError) {
      return cancelledResult("image read timed out");
    }
    throw error;
  }
}

export function windowsPinnedImageReaderQueueLength(): number {
  return workQueue.length;
}

async function terminateHostRuntime(runtime: HostRuntime): Promise<void> {
  if (runtime.child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(waitTimer);
      resolve();
    };
    runtime.child.once("close", finish);
    const killTimer = setTimeout(() => {
      try {
        runtime.child.kill("SIGKILL");
      } catch {
        // The child has already exited.
      }
    }, 1_000);
    const waitTimer = setTimeout(finish, 1_500);
    try {
      runtime.child.stdin.end();
      runtime.child.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

function invalidateHostGeneration(generation: number): void {
  const hosts = [...liveHosts].filter(
    (runtime) => runtime.generation === generation,
  );
  if (activeHost?.generation === generation) activeHost = null;
  if (startingHost && startingHostGeneration === generation) {
    startingHost = null;
  }
  for (const runtime of hosts) {
    runtime.dead = true;
    clearIdleTimer(runtime);
    if (runtime.startupTimer) clearTimeout(runtime.startupTimer);
    const readyReject = runtime.readyReject;
    runtime.readyReject = undefined;
    runtime.readyResolve = undefined;
    readyReject?.(unavailable());
    const pending = runtime.pending;
    clearPending(runtime);
    pending?.reject(unavailable());
  }
  if (hosts.length > 0) {
    void Promise.all(hosts.map(terminateHostRuntime));
  }
}

export async function closeWindowsPinnedImageReaderHost(): Promise<void> {
  if (closingPromise) return closingPromise;
  closing = true;
  lifecycleGeneration += 1;

  for (const entry of workQueue.splice(0)) {
    settleWork(entry, unavailable());
  }
  if (activeWork) {
    settleWork(activeWork, unavailable());
  }

  const hosts = [...liveHosts];
  activeHost = null;
  startingHost = null;
  for (const runtime of hosts) {
    runtime.dead = true;
    clearIdleTimer(runtime);
    if (runtime.startupTimer) clearTimeout(runtime.startupTimer);
    const readyReject = runtime.readyReject;
    runtime.readyReject = undefined;
    runtime.readyResolve = undefined;
    readyReject?.(unavailable());
    const pending = runtime.pending;
    clearPending(runtime);
    pending?.reject(unavailable());
  }

  const closingWork: Promise<void> = Promise.all(
    hosts.map(terminateHostRuntime),
  )
    .then(() => undefined)
    .finally(() => {
      closing = false;
      closingPromise = null;
      drainWorkQueue();
    });
  closingPromise = closingWork;
  return closingWork;
}
