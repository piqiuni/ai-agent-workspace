import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import type { HostConfig } from "../db.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import { prepareWindowsSpawn } from "../providers/windowsShim.js";
import { remoteCommand, sshArgs } from "./ssh.js";
import { wrapRemoteShellCommand } from "./remotePathBootstrap.js";

const MAX_REMOTE_STDOUT = 512 * 1024;
const MAX_REMOTE_STDERR = 64 * 1024;

export interface RemoteAsyncResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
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
  const result = spawnSync(
    "ssh",
    [...sshArgs(config), wrapRemoteShellCommand(remoteCommand(config, command))],
    { timeout: timeoutMs, encoding: "utf8", windowsHide: true },
  );
  return {
    ok: result.status === 0,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    code: result.status,
  };
}

/**
 * Non-blocking variant of runRemote for read-only probes. Telemetry must not
 * freeze the Gateway's event loop for a full SSH connect budget, so this
 * collects output asynchronously and keeps the connection timeout separate
 * from the overall command deadline.
 */
export async function runRemoteAsync(
  config: HostConfig,
  command: string[],
  timeoutMs = 30_000,
  connectTimeoutSeconds = 10,
  signal?: AbortSignal,
): Promise<RemoteAsyncResult> {
  ensureHostEnabled(config);
  if (signal?.aborted) {
    return { ok: false, stdout: "", stderr: "remote command cancelled", code: null, timedOut: true };
  }
  const spec =
    config.kind === "ssh"
      ? {
          command: "ssh",
          args: [
            ...sshArgs(config, connectTimeoutSeconds),
            wrapRemoteShellCommand(remoteCommand(config, command)),
          ],
          shell: false,
          windowsHide: true,
        }
      : prepareWindowsSpawn(command[0]!, command.slice(1));

  return new Promise<RemoteAsyncResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn> | null = null;

    const finish = (code: number | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        ok: !error && !timedOut && code === 0,
        stdout,
        stderr: error ? error.message : stderr,
        code,
        timedOut,
      });
    };
    const onAbort = (): void => {
      timedOut = true;
      try {
        child?.kill("SIGTERM");
      } catch {
        /* best-effort cancellation */
      }
      finish(null);
      setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch {
          /* the probe was already abandoned */
        }
      }, 1_000);
    };

    try {
      child = spawn(spec.command, spec.args, {
        stdio: ["ignore", "pipe", "pipe"],
        shell: spec.shell,
        windowsHide: true,
        env: config.kind === "ssh"
          ? undefined
          : { ...process.env, ...(config.codexHome ? { CODEX_HOME: config.codexHome } : {}) },
      });
    } catch (error) {
      resolve({
        ok: false,
        stdout: "",
        stderr: (error as Error).message,
        code: null,
        timedOut: false,
      });
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill("SIGTERM");
      } catch (error) {
        /* best-effort bounded probe */
        logManagedDiagnostic(`probe_sigterm_failed code=${managedDiagnosticCode(error)}`);
      }
      finish(null);
      setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch (error) {
          /* the probe was already abandoned */
          logManagedDiagnostic(`probe_sigkill_failed code=${managedDiagnosticCode(error)}`);
        }
      }, 1_000);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_REMOTE_STDOUT) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_REMOTE_STDERR) stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => finish(null, error));
    child.once("close", (code) => finish(code));
  });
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
  const result = spawnSync(
    "ssh",
    [...sshArgs(config), wrapRemoteShellCommand(remoteCommand(config, command))],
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
