import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";

/**
 * Optional private local IPC listener (Windows named pipe or POSIX 0600 Unix
 * domain socket) running alongside the existing HTTP loopback/TCP listener.
 * Opt-in strictly via `SOVREL_LOCAL_IPC=1`; preserves full Express auth parity.
 */
export const LOCAL_IPC_ENV_FLAG = "SOVREL_LOCAL_IPC";
export const LOCAL_IPC_PATH_ENV = "SOVREL_LOCAL_IPC_PATH";
export const MAX_UNIX_SOCKET_PATH_BYTES = 100;
export const DEFAULT_STALE_PROBE_TIMEOUT_MS = 500;

const WINDOWS_PIPE_PREFIX = "\\\\.\\pipe\\";
const WINDOWS_PIPE_NAME_RE = /^sovrel-[a-z0-9][a-z0-9._-]{3,72}$/;

export type LocalIpcTransportKind = "named-pipe" | "unix-socket";
export type LocalIpcPermissions = "0600" | "user-default-dacl";

export type LocalIpcErrorCode =
  | "local_ipc_path_invalid"
  | "local_ipc_path_too_long"
  | "local_ipc_path_unsafe"
  | "local_ipc_dir_unsafe"
  | "local_ipc_already_in_use"
  | "local_ipc_probe_failed"
  | "local_ipc_probe_timeout"
  | "local_ipc_bind_failed";

export class LocalIpcError extends Error {
  readonly code: LocalIpcErrorCode;

  constructor(code: LocalIpcErrorCode, message: string) {
    super(message);
    this.name = "LocalIpcError";
    this.code = code;
  }
}

export interface LocalIpcPublicStatus {
  enabled: boolean;
  listening: boolean;
  transportKind: LocalIpcTransportKind | null;
  permissions: LocalIpcPermissions | null;
  endpointHash: string | null;
  startedAt: number | null;
}

export interface ResolveLocalIpcPathOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  explicitPath?: string;
  dataDir?: string;
  runtimeDir?: string;
  userIdentity?: string;
  scope?: string;
}

export interface StartLocalIpcOptions extends ResolveLocalIpcPathOptions {
  probeTimeoutMs?: number;
  onUpgrade?: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void;
}

export interface LocalIpcHandle {
  readonly transportKind: LocalIpcTransportKind;
  readonly permissions: LocalIpcPermissions;
  readonly endpoint: string;
  readonly endpointHash: string;
  readonly startedAt: number;
  readonly server: http.Server;
  status(): LocalIpcPublicStatus;
  close(): Promise<void>;
}

let activeStatus: LocalIpcPublicStatus = {
  enabled: false,
  listening: false,
  transportKind: null,
  permissions: null,
  endpointHash: null,
  startedAt: null,
};

export function getLocalIpcStatus(): LocalIpcPublicStatus {
  return { ...activeStatus };
}

export function isLocalIpcEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LOCAL_IPC_ENV_FLAG]?.trim() === "1";
}

export function hashEndpoint(endpoint: string): string {
  return crypto.createHash("sha256").update(endpoint, "utf8").digest("hex").slice(0, 12);
}

function defaultUserIdentity(): string {
  if (typeof process.getuid === "function") {
    return `uid:${process.getuid()}`;
  }
  const domain = process.env.USERDOMAIN?.trim() || "local";
  let username = process.env.USERNAME?.trim() || "";
  if (!username) {
    try {
      username = os.userInfo().username;
    } catch {
      username = "user";
    }
  }
  return `win:${domain.toLowerCase()}:${username.toLowerCase()}`;
}

export function computeLocalIpcUserHash(
  identity = defaultUserIdentity(),
  scope = "",
): string {
  const input = scope ? `${identity}\0${scope}` : identity;
  return crypto.createHash("sha256").update(input, "utf8").digest("hex").slice(0, 16);
}

export function validateWindowsNamedPipePath(pipePath: string): string {
  if (!pipePath || /[\u0000-\u001f\u007f]/.test(pipePath)) {
    throw new LocalIpcError("local_ipc_path_invalid", "named pipe path is invalid");
  }
  if (!pipePath.startsWith(WINDOWS_PIPE_PREFIX)) {
    throw new LocalIpcError(
      "local_ipc_path_invalid",
      "named pipe path must start with the local pipe prefix",
    );
  }
  const pipeName = pipePath.slice(WINDOWS_PIPE_PREFIX.length);
  if (!WINDOWS_PIPE_NAME_RE.test(pipeName) || pipeName.includes("..")) {
    throw new LocalIpcError(
      "local_ipc_path_invalid",
      "named pipe name must match sovrel-[a-z0-9][a-z0-9._-]{3,72}",
    );
  }
  return pipePath;
}

export function validateUnixSocketPath(socketPath: string): string {
  if (!socketPath || /[\u0000-\u001f\u007f]/.test(socketPath)) {
    throw new LocalIpcError("local_ipc_path_invalid", "unix socket path is invalid");
  }
  if (!socketPath.startsWith("/")) {
    throw new LocalIpcError("local_ipc_path_invalid", "unix socket path must be absolute");
  }
  const segments = socketPath.split("/");
  if (segments.includes("..")) {
    throw new LocalIpcError("local_ipc_path_invalid", "unix socket path cannot traverse parents");
  }
  if (!socketPath.endsWith(".sock")) {
    throw new LocalIpcError("local_ipc_path_invalid", "unix socket path must end with .sock");
  }
  if (Buffer.byteLength(socketPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new LocalIpcError(
      "local_ipc_path_too_long",
      `unix socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} bytes`,
    );
  }
  return socketPath;
}

function isOwnedPrivateDir(dirPath: string): boolean {
  try {
    const stat = fs.lstatSync(dirPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      return false;
    }
    return (stat.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

export function resolveLocalIpcPath(
  options: ResolveLocalIpcPathOptions = {},
): { transportKind: LocalIpcTransportKind; endpoint: string; permissions: LocalIpcPermissions } {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const explicit = (options.explicitPath ?? env[LOCAL_IPC_PATH_ENV] ?? "").trim();
  const userHash = computeLocalIpcUserHash(
    options.userIdentity,
    options.scope ?? (options.dataDir ? path.resolve(options.dataDir) : ""),
  );

  if (platform === "win32") {
    const raw = explicit || `${WINDOWS_PIPE_PREFIX}sovrel-${userHash}`;
    return {
      transportKind: "named-pipe",
      endpoint: validateWindowsNamedPipePath(raw),
      permissions: "user-default-dacl",
    };
  }

  if (explicit) {
    return {
      transportKind: "unix-socket",
      endpoint: validateUnixSocketPath(explicit),
      permissions: "0600",
    };
  }

  const shortHash = userHash.slice(0, 12);
  const candidates: string[] = [];
  if (options.runtimeDir) {
    candidates.push(path.posix.join(options.runtimeDir, `sovrel-ipc-${shortHash}`, "sovrel.sock"));
  }
  const xdg = env.XDG_RUNTIME_DIR?.trim();
  if (xdg && xdg.startsWith("/") && (platform !== process.platform || isOwnedPrivateDir(xdg))) {
    candidates.push(path.posix.join(xdg, `sovrel-ipc-${shortHash}`, "sovrel.sock"));
  }
  if (options.dataDir) {
    candidates.push(path.posix.join(options.dataDir, `sovrel-ipc-${shortHash}`, "sovrel.sock"));
  }
  candidates.push(path.posix.join(os.tmpdir(), `sovrel-ipc-${shortHash}`, "sovrel.sock"));

  for (const candidate of candidates) {
    const normalized = candidate.replace(/\\/g, "/");
    try {
      return {
        transportKind: "unix-socket",
        endpoint: validateUnixSocketPath(normalized),
        permissions: "0600",
      };
    } catch {
      /* try next shorter candidate */
    }
  }
  throw new LocalIpcError(
    "local_ipc_path_too_long",
    "could not derive a unix socket path within platform limits",
  );
}

function assertSafeUnixSocketDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new LocalIpcError("local_ipc_dir_unsafe", "unix socket directory is not a regular dir");
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new LocalIpcError("local_ipc_dir_unsafe", "unix socket directory is owned by another user");
  }
  const isSticky = (stat.mode & 0o1000) !== 0;
  if (!isSticky && (stat.mode & 0o022) !== 0) {
    throw new LocalIpcError("local_ipc_dir_unsafe", "unix socket directory is writable by others");
  }
}

function probeUnixSocketActive(
  socketPath: string,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new LocalIpcError("local_ipc_probe_timeout", "unix socket probe timed out"));
    }, timeoutMs);
    timer.unref?.();

    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") {
        resolve(false);
        return;
      }
      reject(new LocalIpcError("local_ipc_probe_failed", "unix socket probe failed"));
    });
  });
}

/**
 * Ensures the Unix socket directory is private and removes stale socket files
 * only after proving no live daemon accepts connections on them. Symlinks and
 * regular files are rejected fail-closed and never deleted.
 *
 * Callers supplying an explicit POSIX `SOVREL_LOCAL_IPC_PATH` should place it
 * inside an owner-only `0o700` directory (not a shared sticky dir like `/tmp`)
 * to avoid any brief `listen()` -> `chmod(0o600)` window.
 */
export async function prepareUnixSocketPath(
  socketPath: string,
  probeTimeoutMs = DEFAULT_STALE_PROBE_TIMEOUT_MS,
): Promise<void> {
  validateUnixSocketPath(socketPath);
  assertSafeUnixSocketDir(path.dirname(socketPath));

  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new LocalIpcError("local_ipc_path_unsafe", "cannot inspect unix socket path");
  }

  if (stat.isSymbolicLink() || !stat.isSocket()) {
    throw new LocalIpcError(
      "local_ipc_path_unsafe",
      "refusing to replace non-socket or symlink path",
    );
  }

  const active = await probeUnixSocketActive(socketPath, probeTimeoutMs);
  if (active) {
    throw new LocalIpcError("local_ipc_already_in_use", "local ipc socket is already active");
  }
  try {
    fs.unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new LocalIpcError("local_ipc_path_unsafe", "failed to remove stale unix socket");
    }
  }
}

export function cleanupOwnedUnixSocket(socketPath: string, ownedIno: number | null): void {
  if (ownedIno === null) return;
  try {
    const stat = fs.lstatSync(socketPath);
    if (stat.isSocket() && !stat.isSymbolicLink() && stat.ino === ownedIno) {
      fs.unlinkSync(socketPath);
    }
  } catch {
    /* already removed or inaccessible during shutdown */
  }
}

export async function startLocalIpcServer(
  handler: http.RequestListener,
  options: StartLocalIpcOptions = {},
): Promise<LocalIpcHandle> {
  const resolved = resolveLocalIpcPath(options);
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_STALE_PROBE_TIMEOUT_MS;
  if (resolved.transportKind === "unix-socket") {
    await prepareUnixSocketPath(resolved.endpoint, probeTimeoutMs);
  }

  const server = http.createServer(handler);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  if (options.onUpgrade) {
    server.on("upgrade", options.onUpgrade);
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      const code: LocalIpcErrorCode =
        error.code === "EADDRINUSE" ? "local_ipc_already_in_use" : "local_ipc_bind_failed";
      reject(new LocalIpcError(code, `local ipc bind failed: ${error.code ?? "error"}`));
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(resolved.endpoint);
  });

  let ownedIno: number | null = null;
  if (resolved.transportKind === "unix-socket") {
    try {
      fs.chmodSync(resolved.endpoint, 0o600);
      ownedIno = fs.lstatSync(resolved.endpoint).ino;
    } catch {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new LocalIpcError("local_ipc_bind_failed", "failed to enforce 0600 socket permissions");
    }
  }

  const endpointHash = hashEndpoint(resolved.endpoint);
  const startedAt = Date.now();
  let listening = true;
  let closePromise: Promise<void> | null = null;

  const currentStatus = (): LocalIpcPublicStatus => ({
    enabled: true,
    listening,
    transportKind: resolved.transportKind,
    permissions: resolved.permissions,
    endpointHash,
    startedAt,
  });

  activeStatus = currentStatus();

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      listening = false;
      activeStatus = currentStatus();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          server.closeAllConnections?.();
        }, 500);
        timer.unref?.();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (resolved.transportKind === "unix-socket") {
        cleanupOwnedUnixSocket(resolved.endpoint, ownedIno);
      }
      ownedIno = null;
    })();
    return closePromise;
  };

  return {
    transportKind: resolved.transportKind,
    permissions: resolved.permissions,
    endpoint: resolved.endpoint,
    endpointHash,
    startedAt,
    server,
    status: currentStatus,
    close,
  };
}
