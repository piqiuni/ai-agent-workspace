import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import zlib from "node:zlib";
import { env } from "./env.js";

export class WindowsPinnedImageReaderUnavailableError extends Error {
  constructor() {
    super("Windows pinned image reader is unavailable");
    this.name = "WindowsPinnedImageReaderUnavailableError";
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

interface PendingRequest {
  id: number;
  maxBytes: number;
  resolve: (result: WindowsPinnedImageReaderResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface HostRuntime {
  child: ChildProcessWithoutNullStreams;
  executable: string;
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

let activeHost: HostRuntime | null = null;
let startingHost: Promise<HostRuntime> | null = null;
let requestTail: Promise<void> = Promise.resolve();
let nextRequestId = 1;
let exitHookInstalled = false;

function unavailable(): WindowsPinnedImageReaderUnavailableError {
  return new WindowsPinnedImageReaderUnavailableError();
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

function validBase64(value: unknown, maxLength: number): value is string {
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
    const runtime = activeHost;
    activeHost = null;
    if (runtime?.child.exitCode === null) {
      try {
        runtime.child.kill("SIGTERM");
      } catch {
        // Best-effort child cleanup during process exit.
      }
    }
  });
}

function startHost(options: WindowsPinnedImageReaderOptions): Promise<HostRuntime> {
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
    dead: false,
    ready: false,
    lineChunks: [],
    lineBytes: 0,
    stderrBytes: 0,
  };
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
    child.once("close", () => failHost(runtime));
  });
}

async function ensureHost(options: WindowsPinnedImageReaderOptions): Promise<HostRuntime> {
  if (activeHost && !activeHost.dead && activeHost.ready) return activeHost;
  if (startingHost) return startingHost;
  const starting = startHost(options)
    .then((runtime) => {
      activeHost = runtime;
      return runtime;
    })
    .finally(() => {
      if (startingHost === starting) startingHost = null;
    });
  startingHost = starting;
  return starting;
}

function enqueueExclusive<T>(task: () => Promise<T>): Promise<T> {
  const prior = requestTail;
  let release!: () => void;
  requestTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  return (async () => {
    await prior;
    try {
      return await task();
    } finally {
      release();
    }
  })();
}

async function requestHost(
  runtime: HostRuntime,
  root: string,
  target: string,
  maxBytes: number,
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
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw unavailable();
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
    }, timeoutMs);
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
  await removeLegacyWindowsPinnedImageCache(options);
  const runtime = await ensureHost(options);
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
    return {
      ok: false,
      stdout: "",
      stderr: "image read cancelled",
      code: null,
      timedOut: true,
    };
  }
  return enqueueExclusive(async () => {
    if (options.signal?.aborted) {
      return {
        ok: false,
        stdout: "",
        stderr: "image read cancelled",
        code: null,
        timedOut: true,
      };
    }
    await removeLegacyWindowsPinnedImageCache(options);
    const runtime = await ensureHost(options);
    return requestHost(runtime, root, target, maxBytes, options);
  });
}

export async function closeWindowsPinnedImageReaderHost(): Promise<void> {
  if (startingHost) {
    try {
      await startingHost;
    } catch {
      // A failed startup has no live process to close.
    }
  }
  const runtime = activeHost;
  activeHost = null;
  if (!runtime) return;
  runtime.dead = true;
  if (runtime.startupTimer) clearTimeout(runtime.startupTimer);
  const pending = runtime.pending;
  clearPending(runtime);
  pending?.resolve({
    ok: false,
    stdout: "",
    stderr: "image reader host closed",
    code: null,
    timedOut: true,
  });
  if (runtime.child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        runtime.child.kill("SIGKILL");
      } catch {
        // The host already exited.
      }
      resolve();
    }, 1_000);
    runtime.child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      runtime.child.stdin.end();
      runtime.child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}
