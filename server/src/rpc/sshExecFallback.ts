import type { HostConnection } from "./host-connection.js";
import { runRemoteAsync } from "./host-remote-exec.js";

const SANDBOX_ERROR_RE =
  /bwrap|bubblewrap|user namespace|create new namespace|operation not permitted|sandbox/i;

const sshCommandExecFallbackHosts = new Set<string>();

function shellQuote(value: string): string {
  return value.replace(/'/g, `'\\''`);
}

export function isCommandExecSandboxError(stderr?: string | null): boolean {
  if (!stderr) return false;
  return SANDBOX_ERROR_RE.test(stderr);
}

export function hostPrefersDirectSshExec(hostId: string): boolean {
  return sshCommandExecFallbackHosts.has(hostId);
}

export function markHostDirectSshExec(hostId: string): void {
  sshCommandExecFallbackHosts.add(hostId);
}

export function clearHostDirectSshExec(hostId?: string): void {
  if (!hostId) {
    sshCommandExecFallbackHosts.clear();
    return;
  }
  sshCommandExecFallbackHosts.delete(hostId);
}

export interface RemoteShellFallbackOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  stdoutLimitBytes?: number;
  cwd?: string;
  skipPathBootstrap?: boolean;
}

export interface RemoteShellFallbackResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  via: "rpc" | "ssh";
  stdoutOverflow?: boolean;
  cleanup?: "not_needed" | "confirmed" | "unconfirmed";
}

function wrapWithCwd(script: string, cwd?: string): string {
  const trimmed = cwd?.trim();
  if (!trimmed) return script;
  return `cd -- '${shellQuote(trimmed)}' && ${script}`;
}

async function runViaDirectSsh(
  connection: HostConnection,
  script: string,
  options: RemoteShellFallbackOptions,
): Promise<RemoteShellFallbackResult> {
  const wrapped = wrapWithCwd(script, options.cwd);
  const res = await runRemoteAsync(
    connection.host.config,
    ["/bin/sh", "-c", wrapped],
    options.timeoutMs,
    undefined,
    options.signal,
    {
      stdoutLimitBytes: options.stdoutLimitBytes,
      skipPathBootstrap: options.skipPathBootstrap ?? true,
    },
  );
  const exitCode = res.code ?? (res.ok ? 0 : 1);
  return {
    ok: res.ok,
    exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    via: "ssh",
    ...(res.stdoutOverflow ? { stdoutOverflow: true } : {}),
    ...(res.cleanup ? { cleanup: res.cleanup } : {}),
  };
}

function boundRpcStdout(
  value: string,
  limitBytes: number | undefined,
): { stdout: string; overflow: boolean } {
  if (limitBytes === undefined) return { stdout: value, overflow: false };
  if (!Number.isSafeInteger(limitBytes) || limitBytes <= 0) {
    throw new RangeError("stdoutLimitBytes must be a positive safe integer");
  }
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= limitBytes) return { stdout: value, overflow: false };
  return {
    stdout: bytes.subarray(0, limitBytes).toString("utf8"),
    overflow: true,
  };
}

/**
 * Executes a shell snippet on a remote host via `command/exec`, falling back
 * to direct SSH when the remote app-server sandbox (e.g. `bwrap` inside an
 * unprivileged Linux container) rejects execution. Hosts that hit a sandbox
 * error are memoized so subsequent rollout stats avoid wasted RPC hops.
 */
export async function execRemoteShellWithSshFallback(
  connection: HostConnection,
  script: string,
  options: RemoteShellFallbackOptions,
): Promise<RemoteShellFallbackResult> {
  options.signal?.throwIfAborted();
  const isSsh = connection.host.config.kind === "ssh";
  if (isSsh && hostPrefersDirectSshExec(connection.host.id)) {
    return await runViaDirectSsh(connection, script, options);
  }

  let rpcError: unknown = null;
  let rpcResult: { exitCode?: number; stdout?: string; stderr?: string } | null = null;
  try {
    rpcResult = await connection.request<{
      exitCode?: number;
      stdout?: string;
      stderr?: string;
    }>(
      "command/exec",
      {
        command: ["/bin/sh", "-c", script],
        ...(options.cwd ? { cwd: options.cwd } : {}),
      },
      options.timeoutMs,
      options.signal,
    );
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    rpcError = error;
  }

  if (rpcResult !== null) {
    const exitCode = rpcResult.exitCode ?? 0;
    const bounded = boundRpcStdout(
      String(rpcResult.stdout ?? ""),
      options.stdoutLimitBytes,
    );
    const stdout = bounded.stdout;
    const stderr = String(rpcResult.stderr ?? "");
    const sandboxFailure = exitCode !== 0 && isCommandExecSandboxError(stderr);
    const shouldFallback =
      isSsh && (sandboxFailure || (exitCode !== 0 && !stdout.trim()));
    if (!shouldFallback) {
      return {
        ok: exitCode === 0,
        exitCode,
        stdout,
        stderr,
        via: "rpc",
        ...(bounded.overflow ? { stdoutOverflow: true } : {}),
      };
    }
    if (sandboxFailure) markHostDirectSshExec(connection.host.id);
    const sshRes = await runViaDirectSsh(connection, script, options);
    return sshRes;
  }

  if (!isSsh) {
    throw rpcError;
  }
  const errMsg = rpcError instanceof Error ? rpcError.message : String(rpcError ?? "");
  if (isCommandExecSandboxError(errMsg)) {
    markHostDirectSshExec(connection.host.id);
  }
  return await runViaDirectSsh(connection, script, options);
}
