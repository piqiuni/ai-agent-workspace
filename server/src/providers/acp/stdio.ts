import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolveActiveAgyRelayEnv } from "../../accounts/relayStations.js";
import { quote, sshArgs } from "../../rpc/ssh.js";
import { wrapRemoteShellCommand } from "../../rpc/remotePathBootstrap.js";
import { prepareWindowsSpawn } from "../windowsShim.js";
import { terminateProcessTree } from "../processTree.js";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_LINE_BYTES,
  MAX_STDERR_BYTES,
  type AcpTransportOptions,
  type JsonRpcMessage,
  bounded,
} from "./types.js";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
}

/** One JSON-RPC 2.0 connection over newline-delimited stdio. */
export class AcpStdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly pendingResponseWrites = new Set<(success: boolean) => void>();
  private readonly listeners = new Set<(message: JsonRpcMessage) => void>();
  private nextRequestId = 1;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private closed = false;
  private fatalError: Error | null = null;

  constructor(options: AcpTransportOptions) {
    const { host, command, args, cwd } = options;
    if (host.kind === "ssh") {
      const remote = wrapRemoteShellCommand([command, ...args].map(quote).join(" "));
      this.child = spawn(
        "ssh",
        [...sshArgs(host), remote],
        {
          env: options.env ?? process.env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      );
    } else {
      const spawnSpec = prepareWindowsSpawn(command, args);
      const relayEnv = resolveActiveAgyRelayEnv();
      const baseEnv = options.env ?? process.env;
      const spawnEnv =
        Object.keys(relayEnv).length > 0 ? { ...baseEnv, ...relayEnv } : baseEnv;
      this.child = spawn(
        spawnSpec.command,
        spawnSpec.args,
        {
          cwd: cwd || undefined,
          env: spawnEnv,
          stdio: ["pipe", "pipe", "pipe"],
          shell: spawnSpec.shell,
          windowsHide: true,
          ...(process.platform !== "win32" ? { detached: true } : {}),
        },
      );
    }
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.readStdout(chunk));
    this.child.stdin.on("error", (error) => {
      if (!this.closed) this.fail(error);
    });
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrBuffer = bounded(this.stderrBuffer + chunk, MAX_STDERR_BYTES);
    });
    this.child.on("error", (error) => this.fail(error));
    this.child.on("exit", (code, signal) => {
      if (this.closed) return;
      this.fail(
        new Error(
          `ACP agent exited (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})`,
        ),
      );
    });
    this.child.on("close", (code, signal) => {
      if (this.closed) return;
      this.fail(
        new Error(
          `ACP agent closed (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})`,
        ),
      );
    });
  }

  get alive(): boolean {
    return !this.closed && this.fatalError === null;
  }

  get stderrSummary(): string | null {
    const value = this.stderrBuffer.trim();
    return value ? bounded(value, MAX_STDERR_BYTES) : null;
  }

  onMessage(listener: (message: JsonRpcMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(method: string, params: Record<string, unknown>): boolean {
    return this.write({ jsonrpc: "2.0", method, params });
  }

  respond(id: number | string, result: unknown): Promise<boolean> {
    return this.writeAndConfirm({ jsonrpc: "2.0", id, result });
  }

  respondError(id: number | string, code: number, message: string): boolean {
    return this.write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    if (!this.alive) {
      return Promise.reject(this.fatalError ?? new Error("ACP connection is closed"));
    }
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`ACP request timed out: ${method}`));
            }, timeoutMs)
          : null;
      this.pending.set(id, { resolve, reject, timer });
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(this.fatalError ?? new Error("ACP stdin write failed"));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.settleResponseWrites(false);
    this.rejectPending(new Error("ACP connection closed"));
    try {
      this.child.stdin.end();
    } catch {
      /* stdin may already be gone */
    }
    try {
      terminateProcessTree(this.child);
    } catch {
      /* best-effort process cleanup */
    }
  }

  private write(message: JsonRpcMessage): boolean {
    if (!this.alive) return false;
    if (
      this.child.stdin.destroyed ||
      this.child.stdin.writableEnded ||
      !this.child.stdin.writable
    ) {
      this.fail(new Error("ACP stdin is not writable"));
      return false;
    }
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error("ACP stdin write failed"));
      return false;
    }
  }

  private writeAndConfirm(message: JsonRpcMessage): Promise<boolean> {
    if (!this.alive) return Promise.resolve(false);
    if (
      this.child.stdin.destroyed ||
      this.child.stdin.writableEnded ||
      !this.child.stdin.writable
    ) {
      this.fail(new Error("ACP stdin is not writable"));
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const settle = (success: boolean): void => {
        if (settled) return;
        settled = true;
        this.pendingResponseWrites.delete(settle);
        resolve(success);
      };
      this.pendingResponseWrites.add(settle);
      try {
        this.child.stdin.write(
          `${JSON.stringify(message)}\n`,
          (error?: Error | null) => {
            if (error) {
              this.fail(
                error instanceof Error ? error : new Error("ACP stdin write failed"),
              );
              settle(false);
              return;
            }
            settle(true);
          },
        );
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error("ACP stdin write failed"));
        settle(false);
      }
    });
  }

  private readStdout(chunk: string): void {
    if (!this.alive) return;
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > MAX_LINE_BYTES) {
      this.stdoutBuffer = "";
      this.fail(new Error("ACP stdout frame exceeded the bounded line size"));
      return;
    }
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.trim()) this.consume(line);
      if (!this.alive) {
        this.stdoutBuffer = "";
        return;
      }
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private consume(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.fail(new Error("ACP stdout contained non-JSON data"));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.fail(new Error("ACP stdout contained a non-object JSON-RPC message"));
      return;
    }
    const message = parsed as JsonRpcMessage;
    if (
      typeof message.id === "number" &&
      this.pending.has(message.id) &&
      (message.result !== undefined || message.error !== undefined)
    ) {
      const pending = this.pending.get(message.id)!;
      this.pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new Error(
            `${message.error.message ?? "ACP request failed"}${
              message.error.code !== undefined ? ` (${message.error.code})` : ""
            }`,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    for (const listener of this.listeners) listener(message);
  }

  private fail(error: Error): void {
    if (this.fatalError || this.closed) return;
    this.fatalError = error;
    this.settleResponseWrites(false);
    this.rejectPending(error);
    try {
      terminateProcessTree(this.child);
    } catch {
      /* the child may already have exited */
    }
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private settleResponseWrites(success: boolean): void {
    const pending = [...this.pendingResponseWrites];
    this.pendingResponseWrites.clear();
    for (const settle of pending) settle(success);
  }
}
