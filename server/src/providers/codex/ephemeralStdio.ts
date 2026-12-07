import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { resolveGatewayCodexBinary } from "../../codexTerminalPrereq.js";
import type { HostRow } from "../../db.js";
import { env } from "../../env.js";
import { RpcError, type Notification, type ServerRequest } from "../../rpc/transport.js";
import { prepareWindowsSpawn } from "../windowsShim.js";

export const DEFAULT_INIT_TIMEOUT_MS = 25_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
export const DEFAULT_GRACEFUL_EXIT_TIMEOUT_MS = 5_000;
const MAX_STDERR_CHARS = 8_192;

export type EphemeralCodexSpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env: Record<string, string | undefined>;
    stdio: ["pipe", "pipe", "pipe"];
    windowsHide: boolean;
  },
) => ChildProcessWithoutNullStreams;

export interface EphemeralSpawnConfig {
  spawnFn?: EphemeralCodexSpawnFn;
  codexBinOverride?: string | null;
  codexHomeOverride?: string | null;
  env?: Record<string, string>;
  gracefulExitTimeoutMs?: number;
  initTimeoutMs?: number;
}

export function forceKillProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null) return;
  const pid = child.pid;
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      });
      return;
    } catch {
      /* fall through to direct child.kill */
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
}

export class EphemeralStdioClient {
  private readonly decoder: readline.Interface;
  private readonly pending = new Map<
    number,
    { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private nextId = 1;
  private stderrTail = "";
  private shutdownPromise: Promise<void> | null = null;
  private exited = false;
  closed = false;

  onNotification?: (notification: Notification) => void;
  onServerRequest?: (request: ServerRequest) => void;
  onExit?: (error?: Error) => void;

  constructor(readonly child: ChildProcessWithoutNullStreams) {
    this.decoder = readline.createInterface({ input: child.stdout });
    this.decoder.on("line", (line) => this.handleLine(line));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_CHARS);
    });
    child.stdin.on("error", () => {
      /* handled by close/exit */
    });
    child.once("error", (error) => {
      this.exited = true;
      this.markClosed(error);
    });
    child.once("exit", (code, signal) => {
      this.exited = true;
      const tail = this.stderrTail.trim();
      const message = tail
        ? `codex app-server exited (code=${code}, signal=${signal ?? "none"}): ${tail.slice(-300)}`
        : `codex app-server exited (code=${code}, signal=${signal ?? "none"})`;
      this.markClosed(code === 0 ? undefined : new Error(message));
    });
  }

  private handleLine(raw: string): void {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        this.onServerRequest?.({
          id: message.id as number | string,
          method: message.method,
          params: (message.params as Record<string, unknown>) ?? {},
        });
      } else {
        this.onNotification?.({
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
    const err = message.error as { message?: string; code?: number; data?: unknown } | undefined;
    if (err) {
      entry.reject(new RpcError(entry.method, err.message || "rpc error", err.code ?? null, err.data));
    } else {
      entry.resolve(message.result);
    }
  }

  private send(payload: unknown): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      this.markClosed(error as Error);
    }
  }

  request<T = unknown>(method: string, params: unknown = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<T> {
    if (this.closed) return Promise.reject(new RpcError(method, "ephemeral transport closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new RpcError(method, `${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown = {}): void {
    this.send({ method, params });
  }

  respond(id: number | string, result: unknown): void {
    this.send({ id, result: result ?? null });
  }

  private markClosed(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    const reason = error?.message || "ephemeral codex app-server closed";
    for (const entry of this.pending.values()) {
      entry.reject(new RpcError(entry.method, reason));
    }
    this.pending.clear();
    try {
      this.decoder.close();
    } catch {
      /* ignore */
    }
    this.onExit?.(error);
  }

  /**
   * Gracefully shuts down the stdio app-server by closing stdin so Codex exits
   * cleanly and deletes `$CODEX_HOME/thread-writer-locks/<tid>.lock`, falling
   * back to force-killing the process tree only if the grace window expires.
   */
  shutdownGracefully(gracefulExitTimeoutMs = DEFAULT_GRACEFUL_EXIT_TIMEOUT_MS): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = new Promise<void>((resolve) => {
      if (this.exited || this.child.exitCode !== null) {
        this.markClosed();
        resolve();
        return;
      }
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        clearTimeout(killTimer);
        this.markClosed();
        resolve();
      };
      this.child.once("close", done);
      this.child.once("exit", done);

      const graceTimer = setTimeout(() => {
        forceKillProcessTree(this.child);
      }, Math.max(50, gracefulExitTimeoutMs));
      const killTimer = setTimeout(done, Math.max(50, gracefulExitTimeoutMs) + 2_000);

      try {
        this.child.stdin.end();
      } catch {
        forceKillProcessTree(this.child);
      }
    });
    return this.shutdownPromise;
  }
}

export async function spawnAndInitializeEphemeralClient(
  host: HostRow,
  cwd: string | null | undefined,
  runtime: EphemeralSpawnConfig,
): Promise<EphemeralStdioClient> {
  const explicitOverride = runtime.codexBinOverride?.trim();
  const binary =
    explicitOverride || resolveGatewayCodexBinary(host.config.codexBin || env.codexBin);
  if (!binary) {
    throw new Error("Codex CLI not found. Set CODEX_HUB_CODEX_BIN or install Codex CLI.");
  }
  const codexHome = runtime.codexHomeOverride ?? host.config.codexHome;
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    ...(codexHome ? { CODEX_HOME: codexHome } : {}),
    ...(runtime.env ?? {}),
  };
  let resolvedCwd: string | undefined;
  const candidateCwd = cwd?.trim();
  if (candidateCwd) {
    try {
      if (fs.statSync(candidateCwd).isDirectory()) resolvedCwd = candidateCwd;
    } catch {
      resolvedCwd = undefined;
    }
  }
  const spawnSpec = prepareWindowsSpawn(binary, ["app-server", "--stdio"]);
  const launcher: EphemeralCodexSpawnFn =
    runtime.spawnFn ??
    ((command, args, opts) =>
      spawn(command, [...args], {
        cwd: opts.cwd,
        env: opts.env,
        stdio: opts.stdio,
        shell: spawnSpec.shell,
        windowsHide: opts.windowsHide,
      }));
  const child = launcher(spawnSpec.command, spawnSpec.args, {
    cwd: resolvedCwd,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const client = new EphemeralStdioClient(child);
  try {
    await client.request(
      "initialize",
      {
        clientInfo: { name: "codex_hub", title: "codex-hub", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      },
      runtime.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS,
    );
    client.notify("initialized", {});
    return client;
  } catch (error) {
    await client.shutdownGracefully(runtime.gracefulExitTimeoutMs);
    throw error;
  }
}
