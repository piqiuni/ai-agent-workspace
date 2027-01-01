import crypto from "node:crypto";
import type { spawn } from "node:child_process";
import type { HostConfig, HostRow } from "../db.js";
import { env } from "../env.js";
import { resolveGatewayCodexBinary } from "../codexTerminalPrereq.js";
import { resolveSshCodexBinary, withSshCodexLookup } from "../provider-probe.js";
import {
  SSH_DIAGNOSTIC_MAX_CHARS,
  classifySshFailure,
  sshFailureMessage,
  type SshFailureKind,
} from "../sshFailure.js";
import { terminateProcessTree } from "../providers/processTree.js";
import { quote, remoteCommand, sshArgs, sshOptions } from "./ssh.js";
import { wrapRemoteShellCommand } from "./remotePathBootstrap.js";
import type { Transport, WebSocketTransport } from "./transport.js";
import {
  logManagedDiagnostic,
  managedCodexAppServerPort,
  managedDiagnosticCode,
} from "./host-remote-exec.js";

export interface HostConnectionRuntime {
  spawn: typeof spawn;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  availablePort: () => Promise<number>;
  createWebSocketTransport: (url: string, headers: Record<string, string>) => WebSocketTransport;
  /** Test hook for deterministic provider initialization deadlines. */
  initTimeoutMs?: number;
}

const SSH_CLEANUP_CONNECT_TIMEOUT_SECONDS = 15;
const REMOTE_TERM_WINDOW_SECONDS = 5;
const REMOTE_KILL_MARGIN_MS = 3_000;

/**
 * One cleanup attempt must be able to reach the host, deliver TERM, wait the
 * full TERM window, and still have room to KILL. A shorter local timeout would
 * abandon an SSH session that is still winding down remotely.
 */
export const MANAGED_REMOTE_CLEANUP_BUDGET_MS =
  (SSH_CLEANUP_CONNECT_TIMEOUT_SECONDS + REMOTE_TERM_WINDOW_SECONDS) * 1_000 +
  REMOTE_KILL_MARGIN_MS;

const MAX_REMOTE_CLEANUP_ATTEMPTS = 2;
const MAX_RETAINED_REMOTE_CLEANUPS = 4;

export interface ManagedRemoteCleanup {
  pidFile: string;
  tokenHash: string;
  attempts: number;
  lastAttemptAt: number | null;
}

export interface HostManagedProcessHooks {
  isDisposed: () => boolean;
  onManagedChildExited: () => void;
}

export class HostManagedProcessManager {
  private managedChildren = new Set<ReturnType<typeof spawn>>();
  private managedChildErrors = new Map<ReturnType<typeof spawn>, Error>();
  private managedChildStderr = new Map<ReturnType<typeof spawn>, string>();
  private managedChildFailureKinds = new Map<ReturnType<typeof spawn>, SshFailureKind>();
  private managedCleanup: Promise<void> | null = null;
  private managedToken: string | null = null;
  private managedTerminalUrl: string | null = null;
  /** Remote runtime identities that may still hold listeners. */
  remoteCleanups: ManagedRemoteCleanup[] = [];

  constructor(
    private readonly host: HostRow,
    private readonly runtime: HostConnectionRuntime,
    private readonly hooks: HostManagedProcessHooks,
  ) {}

  get pendingCleanup(): Promise<void> | null {
    return this.managedCleanup;
  }

  get token(): string | null {
    return this.managedToken;
  }

  get terminalUrl(): string | null {
    return this.managedTerminalUrl;
  }

  /**
   * The hub can own a local app-server. It shares `~/.codex` with the desktop
   * app (same threads, same history) but keeps its own writer lock namespace,
   * so read-only browsing never disturbs an open desktop conversation.
   */
  async openLocalManaged(config: HostConfig): Promise<Transport> {
    const port = managedCodexAppServerPort(this.host.id);
    // Explorer-launched Gateways only carry npm's `codex.cmd` shims on PATH,
    // which spawn() cannot run. Resolve the absolute executable up front and
    // keep the bare name out of spawn entirely.
    const bin = resolveGatewayCodexBinary(config.codexBin || env.codexBin);
    if (!bin) {
      throw new Error("Codex CLI not found. Set CODEX_HUB_CODEX_BIN or install Codex CLI.");
    }
    const token = crypto.randomBytes(32).toString("hex");
    this.managedToken = token;
    this.managedTerminalUrl = `ws://127.0.0.1:${port}`;
    const child = this.runtime.spawn(bin, [
      "app-server",
      "--listen", `ws://127.0.0.1:${port}`,
      "--ws-auth", "capability-token",
      "--ws-token-sha256", crypto.createHash("sha256").update(token).digest("hex"),
    ], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      ...(process.platform !== "win32" ? { detached: true } : {}),
      env: { ...process.env, ...(config.codexHome ? { CODEX_HOME: config.codexHome } : {}) },
    });
    this.trackManagedChild(child);
    const started = this.runtime.now();
    let lastReadyCode = "none";
    while (this.runtime.now() - started < 15_000) {
      await this.runtime.sleep(250);
      this.assertManagedChildRunning(child, "codex app-server");
      try {
        const response = await this.runtime.fetch(`http://127.0.0.1:${port}/readyz`);
        if (response.ok) return this.openManagedWebSocket(`ws://127.0.0.1:${port}`, token);
      } catch (error) {
        /* not ready yet */
        lastReadyCode = managedDiagnosticCode(error);
      }
    }
    logManagedDiagnostic(`managed_app_server_not_ready code=${lastReadyCode}`);
    throw new Error("managed Codex app-server did not become ready");
  }

  async openSshManaged(config: HostConfig): Promise<Transport> {
    const target = String(config.sshTarget || "").trim();
    if (!target) throw new Error("sshTarget is required for an ssh host");
    const remotePort = crypto.randomInt(20_000, 60_000);
    const localPort = await this.runtime.availablePort();
    if (this.hooks.isDisposed()) throw new Error("host connection was replaced");
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const runtimeId = crypto.randomBytes(16).toString("hex");
    const pidFile = `/tmp/ai-agent-workspace-codex-${runtimeId}.pid`;
    const bin = resolveSshCodexBinary({ ...this.host, config });
    const server = this.runtime.spawn("ssh", [
      ...sshArgs(config),
      wrapRemoteShellCommand(withSshCodexLookup(bin, remoteCommand(config, [
        "sh", "-c",
        `umask 077; (set -C; printf '%s\\n' "$$" > ${quote(pidFile)}) || exit 1; exec "$@"`,
        "ai-agent-workspace-codex",
        bin,
        "app-server",
        "--listen", `ws://127.0.0.1:${remotePort}`,
        "--ws-auth", "capability-token",
        "--ws-token-sha256", tokenHash,
      ]))),
    ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    this.trackManagedChild(server);
    this.retainRemoteCleanup({ pidFile, tokenHash, attempts: 0, lastAttemptAt: null });

    const tunnel = this.runtime.spawn("ssh", [
      ...sshOptions(config),
      "-N",
      "-o", "ExitOnForwardFailure=yes",
      "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
      "--", target,
    ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    this.trackManagedChild(tunnel);

    const url = `ws://127.0.0.1:${localPort}`;
    try {
      const started = this.runtime.now();
      let lastReadyCode = "none";
      while (this.runtime.now() - started < 15_000) {
        await this.runtime.sleep(250);
        this.assertManagedChildRunning(server, "remote Codex app-server SSH session");
        this.assertManagedChildRunning(tunnel, "SSH local forward");
        try {
          const response = await this.runtime.fetch(`http://127.0.0.1:${localPort}/readyz`, {
            signal: AbortSignal.timeout(500),
          });
          if (response.ok) {
            this.managedToken = token;
            this.managedTerminalUrl = url;
            return await this.openManagedWebSocket(url, token);
          }
        } catch (error) {
          /* wait for the remote listener and forward */
          lastReadyCode = managedDiagnosticCode(error);
        }
      }
      logManagedDiagnostic(`remote_app_server_not_ready code=${lastReadyCode}`);
      throw new Error("remote Codex app-server was not reachable through the SSH forward");
    } catch (error) {
      await this.stopManagedChildren();
      throw error;
    }
  }

  private async openManagedWebSocket(url: string, token: string): Promise<Transport> {
    const transport = this.runtime.createWebSocketTransport(url, { Authorization: `Bearer ${token}` });
    try {
      await transport.ready();
      return transport;
    } catch (error) {
      transport.close();
      throw error;
    }
  }

  private trackManagedChild(child: ReturnType<typeof spawn>): void {
    this.managedChildren.add(child);
    child.once("error", (error) => this.managedChildErrors.set(child, error));
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const current = this.managedChildStderr.get(child) ?? "";
      this.managedChildStderr.set(
        child,
        (current + String(chunk)).slice(-SSH_DIAGNOSTIC_MAX_CHARS),
      );
    });
    child.once("close", () => {
      const kind = classifySshFailure(this.managedChildStderr.get(child));
      this.managedChildStderr.delete(child);
      if (kind) this.managedChildFailureKinds.set(child, kind);
      if (!this.managedChildren.delete(child)) return;
      this.hooks.onManagedChildExited();
    });
  }

  private assertManagedChildRunning(child: ReturnType<typeof spawn>, label: string): void {
    if (this.hooks.isDisposed()) throw new Error("host connection was replaced");
    const error = this.managedChildErrors.get(child);
    if (error) throw new Error(`${label} failed: ${error.message}`);
    if (child.exitCode !== null || child.signalCode || child.killed) {
      const kind =
        this.managedChildFailureKinds.get(child) ??
        classifySshFailure(this.managedChildStderr.get(child));
      if (kind) throw new Error(sshFailureMessage(kind));
      throw new Error(`${label} exited with code ${child.exitCode}`);
    }
  }

  stopManagedChildren(): Promise<void> {
    if (this.managedCleanup) return this.managedCleanup;
    const children = [...this.managedChildren];
    const remoteCleanups = [...this.remoteCleanups];
    this.managedToken = null;
    this.managedTerminalUrl = null;
    const cleanup = (async () => {
      for (const child of [...children].reverse()) {
        if (child.exitCode !== null) continue;
        try {
          terminateProcessTree(child);
        } catch (error) {
          /* best-effort process cleanup */
          logManagedDiagnostic(`managed_child_kill_failed code=${managedDiagnosticCode(error)}`);
        }
      }
      await Promise.all(children.map((child) => new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(resolve, 2_000);
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      })));
      this.managedChildren.clear();
      this.managedChildErrors.clear();
      this.managedChildStderr.clear();
      this.managedChildFailureKinds.clear();
      if (this.host.config.kind === "ssh") {
        await Promise.all(remoteCleanups.map((entry) => this.cleanupRemote(entry)));
      }
    })();
    this.managedCleanup = cleanup.finally(() => {
      this.managedCleanup = null;
    });
    return this.managedCleanup;
  }

  /**
   * Keep the remote runtime identity until a cleanup attempt is confirmed. A
   * bounded number of retained identities prevents unbounded growth, but a
   * dropped identity is reported rather than silently forgotten.
   */
  private retainRemoteCleanup(entry: ManagedRemoteCleanup): void {
    if (this.remoteCleanups.some((current) => current.pidFile === entry.pidFile)) return;
    if (this.remoteCleanups.length >= MAX_RETAINED_REMOTE_CLEANUPS) {
      this.remoteCleanups.shift();
      logManagedDiagnostic(
        `dropping unconfirmed remote cleanup after ${MAX_RETAINED_REMOTE_CLEANUPS} retained identities`,
      );
    }
    this.remoteCleanups.push(entry);
  }

  private async cleanupRemote(entry: ManagedRemoteCleanup): Promise<void> {
    if (entry.attempts >= MAX_REMOTE_CLEANUP_ATTEMPTS) {
      // The identity stays retained for operator inspection; automatic retries
      // are exhausted so shutdown cannot keep extending its own budget.
      return;
    }
    entry.attempts += 1;
    entry.lastAttemptAt = this.runtime.now();
    const script = [
      `pid_file=${quote(entry.pidFile)}`,
      `expected=${quote(entry.tokenHash)}`,
      'if [ -r "$pid_file" ]; then',
      '  pid=$(cat "$pid_file")',
      '  case "$pid" in ""|*[!0-9]*) exit 0 ;; esac',
      '  args=$(ps -p "$pid" -o args= 2>/dev/null || true)',
      '  case "$args" in *"$expected"*)',
      '    kill -TERM "$pid" 2>/dev/null || true',
      '    for _ in 1 2 3 4 5; do',
      '      kill -0 "$pid" 2>/dev/null || break',
      '      sleep 1',
      '    done',
      '    args=$(ps -p "$pid" -o args= 2>/dev/null || true)',
      '    case "$args" in *"$expected"*) kill -KILL "$pid" 2>/dev/null || true ;; esac',
      '  ;; esac',
      '  rm -f -- "$pid_file"',
      'fi',
    ].join("\n");
    let confirmed = false;
    try {
      const cleanup = this.runtime.spawn("ssh", [
        ...sshArgs(this.host.config, SSH_CLEANUP_CONNECT_TIMEOUT_SECONDS),
        wrapRemoteShellCommand(remoteCommand(this.host.config, ["sh", "-c", script])),
      ], { stdio: "ignore", windowsHide: true });
      confirmed = await this.waitForRemoteCleanup(cleanup);
      if (!confirmed && cleanup.exitCode === null) {
        try {
          cleanup.kill();
        } catch (error) {
          /* the Gateway must not wait indefinitely for SSH cleanup */
          logManagedDiagnostic(`remote_cleanup_kill_failed code=${managedDiagnosticCode(error)}`);
        }
      }
    } catch (error) {
      logManagedDiagnostic(`remote_cleanup_start_failed code=${managedDiagnosticCode(error)}`);
    }
    if (confirmed) {
      this.remoteCleanups = this.remoteCleanups.filter(
        (current) => current.pidFile !== entry.pidFile,
      );
      return;
    }
    logManagedDiagnostic(
      `remote cleanup unconfirmed (attempt ${entry.attempts}/${MAX_REMOTE_CLEANUP_ATTEMPTS})`,
    );
  }

  private async waitForRemoteCleanup(
    cleanup: ReturnType<typeof spawn>,
  ): Promise<boolean> {
    if (cleanup.exitCode !== null) return cleanup.exitCode === 0;
    let closed = false;
    const markClosed = (): void => {
      closed = true;
    };
    cleanup.once("close", markClosed);
    cleanup.once("error", markClosed);
    const deadline = this.runtime.now() + MANAGED_REMOTE_CLEANUP_BUDGET_MS;
    while (!closed && cleanup.exitCode === null && this.runtime.now() < deadline) {
      await this.runtime.sleep(250);
    }
    cleanup.removeListener("close", markClosed);
    cleanup.removeListener("error", markClosed);
    return (closed || cleanup.exitCode !== null) && cleanup.exitCode === 0;
  }
}
