import { setTimeout as delay } from "node:timers/promises";

import type { HostRow } from "../../db.js";

export type CodexRuntimePermission = "default" | "readonly" | "workspace" | "full";

export type CodexCommandRunnerReasonCode =
  | "runner_pipe_unavailable"
  | "runner_timeout"
  | "sandbox_setup_failed"
  | "runner_exit_failed"
  | "runner_output_missing"
  | "runner_request_failed";

export interface CodexAppServerRequester {
  request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
}

interface CommandExecResponse {
  exitCode?: unknown;
  stdout?: unknown;
  stderr?: unknown;
}

const PROBE_MARKER = "SOVREL_COMMAND_RUNNER_OK";
const DEFAULT_PREFLIGHT_TIMEOUT_MS = 20_000;

export function codexSandboxPolicyForPermission(
  permission: CodexRuntimePermission,
): Record<string, unknown> | undefined {
  if (permission === "readonly") return { type: "readOnly" };
  if (permission === "workspace") {
    return { type: "workspaceWrite", networkAccess: false };
  }
  return undefined;
}

export function codexRuntimePermissionFromPolicy(
  sandbox: unknown,
  sandboxPolicy?: Record<string, unknown> | null,
): CodexRuntimePermission {
  const policyType = sandboxPolicy?.type;
  if (sandbox === "danger-full-access" || policyType === "dangerFullAccess") return "full";
  if (sandbox === "workspace-write" || policyType === "workspaceWrite") return "workspace";
  if (sandbox === "read-only" || policyType === "readOnly") return "readonly";
  return "default";
}

export class CodexCommandRunnerUnavailableError extends Error {
  readonly status = 409;
  readonly code = "command_runner_unavailable";
  readonly retryable = true;

  constructor(
    readonly permissionMode: Exclude<CodexRuntimePermission, "full">,
    readonly reasonCode: CodexCommandRunnerReasonCode,
    readonly elapsedMs: number,
  ) {
    super(describeFailure(permissionMode, reasonCode));
    this.name = "CodexCommandRunnerUnavailableError";
  }

  toHttpBody(): Record<string, unknown> {
    return {
      error: this.message,
      code: this.code,
      permissionMode: this.permissionMode,
      reasonCode: this.reasonCode,
      retryable: this.retryable,
      elapsedMs: this.elapsedMs,
    };
  }
}

export interface CodexCommandRunnerPreflightOptions {
  request: CodexAppServerRequester;
  host: HostRow;
  permission: CodexRuntimePermission;
  cwd?: string | null;
  timeoutMs?: number;
  retryDelayMs?: number;
}

/**
 * Exercises the exact command runner used by a constrained Codex turn without
 * creating a thread or consuming model tokens. A successful result is scoped
 * to the app-server connection that executed it; callers must not persist it.
 */
export async function preflightCodexCommandRunner(
  options: CodexCommandRunnerPreflightOptions,
): Promise<void> {
  if (options.permission === "full") return;

  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_PREFLIGHT_TIMEOUT_MS;
  const retryDelayMs =
    Number.isSafeInteger(options.retryDelayMs) && (options.retryDelayMs ?? -1) >= 0
      ? options.retryDelayMs!
      : 250;
  const probe = probeCommand(options.host);
  const sandboxPolicy = codexSandboxPolicyForPermission(options.permission);
  let result: CommandExecResponse | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      result = await options.request.request<CommandExecResponse>(
        "command/exec",
        {
          command: probe.command,
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(sandboxPolicy ? { sandboxPolicy } : {}),
        },
        timeoutMs,
      );
      break;
    } catch (error) {
      if (error instanceof CodexCommandRunnerUnavailableError) throw error;
      const reason = classifyFailure(
        error instanceof Error ? error.message : String(error),
        "runner_request_failed",
      );
      if (attempt === 0 && reason === "runner_timeout") {
        await delay(retryDelayMs);
        continue;
      }
      throw new CodexCommandRunnerUnavailableError(
        options.permission,
        reason,
        Date.now() - startedAt,
      );
    }
  }
  if (!result) {
    throw new CodexCommandRunnerUnavailableError(
      options.permission,
      "runner_request_failed",
      Date.now() - startedAt,
    );
  }

  const exitCode =
    result?.exitCode === undefined
      ? 0
      : typeof result.exitCode === "number"
        ? result.exitCode
        : Number.NaN;
  const stdout = typeof result?.stdout === "string" ? result.stdout : "";
  const stderr = typeof result?.stderr === "string" ? result.stderr : "";
  if (!Number.isInteger(exitCode) || exitCode !== 0) {
    throw new CodexCommandRunnerUnavailableError(
      options.permission,
      classifyFailure(stderr, "runner_exit_failed"),
      Date.now() - startedAt,
    );
  }
  if (
    (probe.expectedOutput !== null && !stdout.includes(probe.expectedOutput))
    || (probe.expectedOutput === null && stdout.trim().length === 0)
  ) {
    throw new CodexCommandRunnerUnavailableError(
      options.permission,
      "runner_output_missing",
      Date.now() - startedAt,
    );
  }
}

function probeCommand(host: HostRow): {
  command: string[];
  expectedOutput: string | null;
} {
  const platform =
    host.config.kind === "local"
      ? (process.platform === "win32" ? "win32" : "posix")
      : host.config.platform;
  if (platform === "win32") {
    return {
      command: ["cmd.exe", "/d", "/s", "/c", `echo ${PROBE_MARKER}`],
      expectedOutput: PROBE_MARKER,
    };
  }
  if (platform === "posix") {
    return {
      command: ["/bin/sh", "-c", `printf '%s' '${PROBE_MARKER}'`],
      expectedOutput: PROBE_MARKER,
    };
  }
  return { command: ["whoami"], expectedOutput: null };
}

function classifyFailure(
  message: string,
  fallback: "runner_exit_failed" | "runner_request_failed",
): CodexCommandRunnerReasonCode {
  if (/pipe-in|runner pipe|pipe unavailable/i.test(message)) {
    return "runner_pipe_unavailable";
  }
  if (/timed?\s*out|timeout/i.test(message)) return "runner_timeout";
  if (
    /sandbox|bubblewrap|bwrap|user namespace|create new namespace|operation not permitted|sandbox setup/i
      .test(message)
  ) {
    return "sandbox_setup_failed";
  }
  return message.trim() ? fallback : "runner_request_failed";
}

function describeFailure(
  permission: Exclude<CodexRuntimePermission, "full">,
  reason: CodexCommandRunnerReasonCode,
): string {
  const detail =
    reason === "runner_pipe_unavailable"
      ? "the command runner pipe could not be reached"
      : reason === "runner_timeout"
        ? "the command runner did not settle within the preflight timeout"
        : reason === "sandbox_setup_failed"
          ? "the sandbox runner could not be prepared"
          : reason === "runner_exit_failed"
            ? "the command runner exited unsuccessfully"
            : reason === "runner_output_missing"
              ? "the command runner returned without its expected probe output"
              : "the command runner request failed";
  return (
    `Permission mode "${permission}" is unavailable because ${detail} `
    + `(${reason}). No prompt was sent and the permission mode was not changed.`
  );
}
