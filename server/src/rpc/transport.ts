import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { WebSocket } from "ws";
import { classifyWebSocketFailure } from "../webSocketFailure.js";
import { wrapSshRemoteCommandArgs } from "./remotePathBootstrap.js";
import { prepareWindowsSpawn } from "../providers/windowsShim.js";

export interface Notification {
  method: string;
  params: Record<string, unknown>;
}

export interface ServerRequest {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
}

export interface TransportHandlers {
  onNotification?: (notification: Notification) => void;
  onServerRequest?: (request: ServerRequest) => void;
  onClose?: (error?: Error) => void;
}

export class RpcError extends Error {
  readonly method: string;
  readonly code: number | null;
  readonly data: unknown;

  constructor(method: string, message: string, code: number | null = null, data: unknown = null) {
    super(message);
    this.name = "RpcError";
    this.method = method;
    this.code = code;
    this.data = data;
  }
}

const DEFAULT_TIMEOUT_MS = 60_000;

export interface Transport {
  setHandlers(handlers: TransportHandlers): void;
  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T>;
  notify(method: string, params?: unknown): void;
  respond(id: number | string, result: unknown): void;
  respondError(id: number | string, code: number, message: string): void;
  close(): void;
  readonly closed: boolean;
}

abstract class BaseTransport implements Transport {
  protected handlers: TransportHandlers = {};
  protected nextId = 1;
  protected pending = new Map<
    number,
    { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  closed = false;

  setHandlers(handlers: TransportHandlers): void {
    this.handlers = handlers;
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new RpcError(method, "transport closed"));
    if (signal?.aborted) return Promise.reject(new RpcError(method, "request cancelled"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const cleanupAbort = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        cleanupAbort();
        reject(new RpcError(method, "request cancelled"));
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanupAbort();
        reject(new RpcError(method, `${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          cleanupAbort();
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          cleanupAbort();
          reject(error);
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.send({ id, method, params: params ?? {} });
    });
  }

  respond(id: number | string, result: unknown): void {
    this.send({ id, result: result ?? null });
  }

  notify(method: string, params: unknown = {}): void {
    this.send({ method, params });
  }

  respondError(id: number | string, code: number, message: string): void {
    this.send({ id, error: { code, message } });
  }

  protected abstract send(message: unknown): void;

  protected handleMessage(raw: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        this.handlers.onServerRequest?.({
          id: message.id as number | string,
          method: message.method,
          params: (message.params as Record<string, unknown>) ?? {},
        });
      } else {
        this.handlers.onNotification?.({
          method: message.method,
          params: (message.params as Record<string, unknown>) ?? {},
        });
      }
      return;
    }
    const id = Number(message.id);
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    const error = message.error as { message?: string; code?: number; data?: unknown } | undefined;
    if (error) {
      entry.reject(
        new RpcError(entry.method, error.message || "rpc error", error.code ?? null, error.data),
      );
    } else {
      entry.resolve(message.result);
    }
  }

  protected markClosed(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    const reason = error?.message || "connection closed before the request completed";
    for (const entry of this.pending.values()) {
      entry.reject(new RpcError(entry.method, reason));
    }
    this.pending.clear();
    this.handlers.onClose?.(error);
  }

  close(): void {
    this.markClosed();
  }
}

export interface ProcessSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Optional sanitized failure message derived from bounded stderr. */
  classifyFailure?: (stderr: string) => string | null;
}

export class StdioTransport extends BaseTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly decoder: readline.Interface;
  private stderrTail = "";

  constructor(spec: ProcessSpec) {
    super();
    const wrappedArgs = wrapSshRemoteCommandArgs(spec.command, spec.args);
    const spawnSpec = prepareWindowsSpawn(spec.command, wrappedArgs);
    this.child = spawn(spawnSpec.command, spawnSpec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(spec.env ?? {}) },
      cwd: spec.cwd,
      shell: spawnSpec.shell,
      windowsHide: true,
    });
    this.child.stdin.on("error", (error) => this.markClosed(error));
    this.decoder = readline.createInterface({ input: this.child.stdout });
    this.decoder.on("line", (line) => this.handleMessage(line));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      if (!spec.classifyFailure) return;
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-16_384);
    });
    this.child.on("error", (error) => this.markClosed(error));
    this.child.on("exit", (code, signal) => {
      if (!this.closed) {
        const classified = spec.classifyFailure?.(this.stderrTail);
        this.stderrTail = "";
        this.markClosed(
          new Error(classified ?? `app-server exited (code=${code}, signal=${signal ?? "none"})`),
        );
      }
    });
  }

  protected send(message: unknown): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.markClosed(error as Error);
    }
  }

  override close(): void {
    super.close();
    try {
      this.decoder.close();
    } catch {
      /* ignore */
    }
    try {
      this.child.kill();
    } catch {
      /* ignore */
    }
  }
}

export class WebSocketTransport extends BaseTransport {
  private readonly socket: WebSocket;
  private lastFailure: Error | null = null;

  constructor(url: string, headers?: Record<string, string>) {
    super();
    this.socket = new WebSocket(url, headers ? { headers } : undefined);
    this.socket.addEventListener("message", (event) => this.handleMessage(String(event.data)));
    this.socket.addEventListener("close", () => this.markClosed());
    this.socket.addEventListener("error", (event) => {
      const detail = String(
        (event as { message?: string; error?: { message?: string } }).message ??
          (event as { error?: { message?: string } }).error?.message ??
          "",
      );
      const classified = classifyWebSocketFailure(detail);
      const failure = new Error(classified ?? `websocket error at ${url}`);
      this.lastFailure = failure;
      this.markClosed(failure);
    });
    this.open = new Promise((resolve, reject) => {
      this.socket.addEventListener("open", () => resolve());
      this.socket.addEventListener("error", () =>
        reject(this.lastFailure ?? new Error(`cannot open ${url}`)),
      );
      this.socket.addEventListener("close", () =>
        reject(this.lastFailure ?? new Error(`closed before open: ${url}`)),
      );
    });
  }

  private readonly open: Promise<void>;

  async ready(): Promise<void> {
    await this.open;
  }

  protected send(message: unknown): void {
    if (this.closed) return;
    this.socket.send(JSON.stringify(message));
  }

  override close(): void {
    super.close();
    try {
      this.socket.close();
    } catch {
      /* ignore */
    }
  }
}
