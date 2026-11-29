import { spawn } from "node:child_process";
import net from "node:net";
import type { HostConfig } from "../db.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import type { HostConnectionRuntime } from "./host-connection.js";
import { sshOptions } from "./ssh.js";

type ManagedChild = ReturnType<typeof spawn>;

/**
 * Only the process-specific parts of the Host runtime are relevant here. A
 * service forward must not borrow the app-server transport lifecycle.
 */
export type SshForwardRuntime = Pick<HostConnectionRuntime, "spawn" | "availablePort"> & {
  /**
   * Test seam for the local listener probe. Production uses a loopback TCP
   * probe; fixtures can provide a deterministic readiness implementation.
   */
  waitForPort?: (port: number, timeoutMs: number) => Promise<void>;
};

export interface SshForwardLease {
  readonly hostId: string;
  readonly remotePort: number;
  readonly localPort: number;
  readonly url: string;
  readonly alive: boolean;
  release(): void;
}

export interface SshForwardExit {
  hostId: string;
  remotePort: number;
  localPort: number;
  reason: "exited" | "error" | "stopped";
  code: number | null;
  signal: string | null;
}

interface ForwardEntry {
  key: string;
  hostId: string;
  remotePort: number;
  localPort: number | null;
  child: ManagedChild | null;
  refs: number;
  alive: boolean;
  reported: boolean;
  started: Promise<void>;
}

/**
 * Owns `ssh -N -L` processes for remote service ports. One process serves every
 * browser tunnel for the same Host and remote port; the SSH process exits only
 * when the last lease is released or the Host connection is torn down.
 */
export class SshForwardManager {
  private readonly runtime: SshForwardRuntime;
  private readonly closeTimeoutMs: number;
  private readonly readyTimeoutMs: number;
  private readonly entries = new Map<string, ForwardEntry>();
  private readonly listeners = new Set<(event: SshForwardExit) => void>();
  private closed = false;

  constructor(
    runtime: SshForwardRuntime,
    options: { closeTimeoutMs?: number; readyTimeoutMs?: number } = {},
  ) {
    this.runtime = runtime;
    this.closeTimeoutMs = options.closeTimeoutMs ?? 2_000;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 5_000;
  }

  subscribe(listener: (event: SshForwardExit) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  async acquire(hostId: string, config: HostConfig, remotePort: number): Promise<SshForwardLease> {
    if (this.closed) throw new Error("ssh forward manager is closed");
    ensureHostEnabled(config);
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65_535) {
      throw new Error("remote service port must be between 1 and 65535");
    }
    const key = `${hostId}:${remotePort}`;
    let entry = this.entries.get(key);
    if (entry && entry.alive) {
      entry.refs += 1;
    } else {
      if (entry) this.entries.delete(key);
      entry = this.createEntry(key, hostId, remotePort, config);
    }

    try {
      await entry.started;
    } catch (error) {
      entry.refs = Math.max(0, entry.refs - 1);
      await this.stopEntry(entry, "stopped");
      throw error;
    }

    if (!entry.alive || entry.localPort === null || this.entries.get(key) !== entry) {
      entry.refs = Math.max(0, entry.refs - 1);
      throw new Error("ssh forward closed before it became available");
    }

    let released = false;
    const owner = this;
    return {
      hostId,
      remotePort,
      localPort: entry.localPort,
      url: `ws://127.0.0.1:${entry.localPort}`,
      get alive() {
        return entry.alive && owner.entries.get(key) === entry;
      },
      release: () => {
        if (released) return;
        released = true;
        entry.refs = Math.max(0, entry.refs - 1);
        if (entry.refs === 0) void this.stopEntry(entry, "stopped");
      },
    };
  }

  /** Disabled Hosts and config replacements drop their forwards without retry. */
  async closeHost(hostId: string): Promise<void> {
    const entries = [...this.entries.values()].filter((entry) => entry.hostId === hostId);
    await Promise.all(entries.map((entry) => this.stopEntry(entry, "stopped")));
  }

  /** Gateway shutdown: every tunnel process belongs to this manager. */
  async closeAll(): Promise<void> {
    this.closed = true;
    const entries = [...this.entries.values()];
    await Promise.all(entries.map((entry) => this.stopEntry(entry, "stopped")));
  }

  private createEntry(
    key: string,
    hostId: string,
    remotePort: number,
    config: HostConfig,
  ): ForwardEntry {
    const entry: ForwardEntry = {
      key,
      hostId,
      remotePort,
      localPort: null,
      child: null,
      refs: 1,
      alive: true,
      reported: false,
      started: Promise.resolve(),
    };
    entry.started = this.start(entry, config);
    this.entries.set(key, entry);
    return entry;
  }

  private async start(entry: ForwardEntry, config: HostConfig): Promise<void> {
    const target = String(config.sshTarget || "").trim();
    if (!target) throw new Error("sshTarget is required for an ssh host");
    const localPort = await this.runtime.availablePort();
    if (this.entries.get(entry.key) !== entry || !entry.alive || entry.refs <= 0) {
      throw new Error("ssh forward was closed before it started");
    }

    const child = this.runtime.spawn("ssh", [
      ...sshOptions(config),
      "-N",
      "-o", "ExitOnForwardFailure=yes",
      "-L", `127.0.0.1:${localPort}:127.0.0.1:${entry.remotePort}`,
      "--", target,
    ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    entry.localPort = localPort;
    entry.child = child;
    child.stderr?.on("data", () => {
      /* SSH diagnostics stay out of the API response and logs. */
    });
    child.once("error", () => this.settleExit(entry, child, "error", null, null));
    child.once("close", (code, signal) =>
      this.settleExit(entry, child, "exited", code, signal));
    await this.waitForReady(entry, localPort);
  }

  private async waitForReady(entry: ForwardEntry, localPort: number): Promise<void> {
    const child = entry.child;
    if (!child) throw new Error("ssh forward process was not created");
    if (child.exitCode !== null || !entry.alive) {
      throw new Error("ssh forward exited before becoming ready");
    }

    let closed = false;
    let onClose: (() => void) | null = null;
    const exited = new Promise<never>((_, reject) => {
      onClose = () => {
        closed = true;
        reject(new Error("ssh forward exited before becoming ready"));
      };
      child.once("close", onClose);
    });
    const probe = this.runtime.waitForPort
      ? this.runtime.waitForPort(localPort, this.readyTimeoutMs)
      : waitForLoopbackPort(localPort, this.readyTimeoutMs);
    try {
      await Promise.race([probe, exited]);
    } finally {
      if (!closed && onClose) child.removeListener("close", onClose);
    }
  }

  /**
   * An unexpected forward exit is local to that tunnel. HostConnection status
   * and the app-server transport are deliberately untouched; a bound service
   * WebSocket learns about it only through the exit listener.
   */
  private settleExit(
    entry: ForwardEntry,
    child: ManagedChild,
    reason: "exited" | "error",
    code: number | null,
    signal: string | null,
  ): void {
    if (entry.child !== child) return;
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    entry.alive = false;
    if (entry.reported) return;
    entry.reported = true;
    if (entry.localPort !== null) {
      this.emit({
        hostId: entry.hostId,
        remotePort: entry.remotePort,
        localPort: entry.localPort,
        reason,
        code,
        signal,
      });
    }
  }

  private async stopEntry(entry: ForwardEntry, reason: "stopped"): Promise<void> {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    entry.alive = false;
    entry.refs = 0;
    if (!entry.reported) {
      entry.reported = true;
      if (entry.localPort !== null) {
        this.emit({
          hostId: entry.hostId,
          remotePort: entry.remotePort,
          localPort: entry.localPort,
          reason,
          code: null,
          signal: null,
        });
      }
    }

    const child = entry.child;
    if (!child) return;
    if (child.exitCode === null) {
      try {
        child.kill();
      } catch {
        /* best-effort process cleanup */
      }
    }
    await this.waitForClose(child);
  }

  private waitForClose(child: ManagedChild): Promise<void> {
    if (child.exitCode !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.closeTimeoutMs);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private emit(event: SshForwardExit): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* a tunnel cleanup failure must not block the manager */
      }
    }
  }
}

function waitForLoopbackPort(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let retryTimer: NodeJS.Timeout | null = null;

    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (error) reject(error);
      else resolve();
    };

    const attempt = (): void => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        finish(new Error(`ssh forward listener was not ready on port ${port}`));
        return;
      }
      const socket = net.createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => {
        socket.destroy();
        finish();
      });
      socket.once("error", () => {
        socket.destroy();
        if (!settled) {
          retryTimer = setTimeout(attempt, Math.min(50, Math.max(10, remaining)));
        }
      });
    };

    attempt();
  });
}
