import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import net from "node:net";
import type { HostConfig } from "../db.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import { prepareWindowsSpawn } from "../providers/windowsShim.js";
import {
  runFiniteProcess,
  type FiniteProcessLimits,
  type FiniteProcessResult,
  type FiniteProcessSpec,
} from "./finite-process.js";
import { remoteCommand, sshArgs } from "./ssh.js";
import {
  wrapRemoteDeadlineCommand,
  wrapRemoteShellCommand,
} from "./remotePathBootstrap.js";

export type RemoteAsyncResult = FiniteProcessResult;

export interface RemoteAsyncLimits extends FiniteProcessLimits {
  /** Skip POSIX PATH/nvm.sh bootstrap for fast self-contained commands (e.g. telemetry). */
  skipPathBootstrap?: boolean;
  /** Opt in to POSIX OpenSSH ControlMaster connection reuse. */
  controlMaster?: boolean;
}

export function logManagedDiagnostic(message: string): void {
  try {
    process.stderr.write(`[host-connection] ${message}\n`);
  } catch {
    /* diagnostics must never alter connection state */
  }
}

/** Error identity only: never include `message`, which may embed a path. */
export function managedDiagnosticCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code).slice(0, 40);
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name) return name.slice(0, 40);
  }
  return typeof error === "string" ? error.slice(0, 40) : "unknown";
}

export function managedCodexAppServerPort(hostId: string): number {
  return 20_000 + (
    parseInt(crypto.createHash("sha1").update(hostId).digest("hex").slice(0, 6), 16) % 20_000
  );
}

export function runRemote(
  config: HostConfig,
  command: string[],
  timeoutMs = 30_000,
): { ok: boolean; stdout: string; stderr: string; code: number | null } {
  ensureHostEnabled(config);
  if (config.kind !== "ssh") {
    const spec = prepareWindowsSpawn(command[0]!, command.slice(1));
    const result = spawnSync(spec.command, spec.args, {
      timeout: timeoutMs,
      encoding: "utf8",
      shell: spec.shell,
      windowsHide: true,
      env: { ...process.env, ...(config.codexHome ? { CODEX_HOME: config.codexHome } : {}) },
    });
    return {
      ok: result.status === 0,
      stdout: result.stdout || "",
      stderr: result.stderr || "",
      code: result.status,
    };
  }
  const remote = wrapRemoteShellCommand(remoteCommand(config, command));
  const result = spawnSync(
    "ssh",
    [
      ...sshArgs(config),
      config.platform === "win32"
        ? remote
        : wrapRemoteDeadlineCommand(remote, timeoutMs),
    ],
    { timeout: timeoutMs, encoding: "utf8", windowsHide: true },
  );
  return {
    ok: result.status === 0,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    code: result.status,
  };
}

function execRemoteSpecAsync(
  spec: FiniteProcessSpec,
  timeoutMs: number,
  signal?: AbortSignal,
  limits: RemoteAsyncLimits = {},
): Promise<RemoteAsyncResult> {
  return runFiniteProcess(spec, {
    timeoutMs,
    signal,
    limits,
  });
}

export async function runRemoteAsync(
  config: HostConfig,
  command: string[],
  timeoutMs = 30_000,
  connectTimeoutSeconds = 10,
  signal?: AbortSignal,
  limits: RemoteAsyncLimits = {},
): Promise<RemoteAsyncResult> {
  ensureHostEnabled(config);
  const remote =
    config.kind === "ssh"
      ? limits.skipPathBootstrap
        ? remoteCommand(config, command)
        : wrapRemoteShellCommand(remoteCommand(config, command))
      : "";
  const spec =
    config.kind === "ssh"
      ? {
          command: "ssh",
          args: [
            ...sshArgs(config, connectTimeoutSeconds, {
              controlMaster: Boolean(limits.controlMaster),
            }),
            config.platform === "win32"
              ? remote
              : wrapRemoteDeadlineCommand(remote, timeoutMs),
          ],
          shell: false,
          windowsHide: true,
        }
      : {
          ...prepareWindowsSpawn(command[0]!, command.slice(1)),
          windowsHide: true,
          env: { ...process.env, ...(config.codexHome ? { CODEX_HOME: config.codexHome } : {}) },
        };
  return execRemoteSpecAsync(spec, timeoutMs, signal, limits);
}

/**
 * Execute an already-bounded remote command over SSH without prepending the
 * POSIX PATH/nvm bootstrap wrapper. Used for Windows OpenSSH hosts whose
 * default shell is cmd.exe or PowerShell.
 */
export async function runRemoteRawAsync(
  config: HostConfig,
  rawSshCommand: string,
  timeoutMs = 30_000,
  connectTimeoutSeconds = 10,
  signal?: AbortSignal,
  limits: RemoteAsyncLimits = {},
  input?: string | Buffer,
): Promise<RemoteAsyncResult> {
  ensureHostEnabled(config);
  if (config.kind !== "ssh") {
    throw new Error("runRemoteRawAsync requires an ssh host");
  }
  const trimmed = rawSshCommand.trim();
  if (!trimmed || trimmed.includes("\u0000")) {
    throw new Error("raw SSH command is empty or invalid");
  }
  return execRemoteSpecAsync(
    {
      command: "ssh",
      args: [...sshArgs(config, connectTimeoutSeconds), trimmed],
      shell: false,
      windowsHide: true,
      ...(input !== undefined ? { input } : {}),
    },
    timeoutMs,
    signal,
    limits,
  );
}

/** Same as runRemote, but forwards a buffer to the remote stdin. */
export function runRemoteInput(
  config: HostConfig,
  command: string[],
  input: Buffer,
  timeoutMs = 60_000,
): { ok: boolean; stdout: string; stderr: string } {
  ensureHostEnabled(config);
  if (config.kind !== "ssh") {
    return { ok: false, stdout: "", stderr: "not an ssh host" };
  }
  const remote = wrapRemoteShellCommand(remoteCommand(config, command));
  const result = spawnSync(
    "ssh",
    [
      ...sshArgs(config),
      config.platform === "win32"
        ? remote
        : wrapRemoteDeadlineCommand(remote, timeoutMs),
    ],
    { timeout: timeoutMs, input, encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );
  return { ok: result.status === 0, stdout: result.stdout || "", stderr: result.stderr || "" };
}

export async function availableLoopbackPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("could not allocate a local SSH forward port");
  }
  const { port } = address;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  return port;
}
