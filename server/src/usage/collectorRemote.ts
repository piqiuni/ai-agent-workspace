import { spawn } from "node:child_process";
import type { HostConfig, HostRow } from "../db/hosts.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import { parseCodexRateLimits } from "../rollout.js";
import { remoteCommand, sshArgs } from "../rpc/ssh.js";
import {
  buildPowerShellStdinSshArgs,
  buildWindowsPythonStdinPayload,
  getCachedSshShellPlatform,
  looksLikeWindowsShellFailure,
  setCachedSshShellPlatform,
} from "../rpc/windowsSsh.js";
import { wrapRemoteShellCommand } from "../rpc/remotePathBootstrap.js";
import { sanitizeUsageText, workspaceLabelFromPath } from "./pricing.js";
import { buildCondaPathPrefix } from "./liveHostSpeedTailScript.js";
import { buildRemoteUsageSyncScript, REMOTE_USAGE_SYNC_SCRIPT } from "./remoteScript.js";
import {
  USAGE_PARSER_VERSION,
  type HostCollectionResult,
  type UsageCursorMap,
  type UsageLedgerUpsert,
  type UsageModelUsageSlice,
  type UsageQuotaUpsert,
  type UsageSyncWarning,
} from "./types.js";

export { REMOTE_USAGE_SYNC_SCRIPT };

export const REMOTE_USAGE_TIMEOUT_MS = 30_000;
const MAX_REMOTE_USAGE_STDOUT = 4 * 1024 * 1024;
const MAX_REMOTE_USAGE_STDERR = 64 * 1024;

export interface RemoteExecInputResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}

export type RemoteUsageRunner = (
  config: HostConfig,
  command: string[],
  stdinPayload: string,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<RemoteExecInputResult>;

export async function runRemoteInputAsync(
  config: HostConfig,
  command: string[],
  stdinPayload: string,
  timeoutMs = REMOTE_USAGE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<RemoteExecInputResult> {
  ensureHostEnabled(config);
  if (signal?.aborted) {
    return {
      ok: false,
      stdout: "",
      stderr: "remote usage scan cancelled",
      code: null,
      timedOut: true,
    };
  }
  const boundedTimeout = Math.min(Math.max(timeoutMs, 1_000), REMOTE_USAGE_TIMEOUT_MS);
  const rawWindows = config.kind === "ssh" && command[0] === "powershell.exe";
  const spec =
    config.kind === "ssh"
      ? {
          command: "ssh",
          args: [
            ...sshArgs(config, 10),
            rawWindows ? command.join(" ") : wrapRemoteShellCommand(remoteCommand(config, command)),
          ],
        }
      : { command: command[0]!, args: command.slice(1) };

  return new Promise<RemoteExecInputResult>((resolve) => {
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
          /* worker already exited */
        }
      }, 1_000);
    };

    try {
      child = spawn(spec.command, spec.args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      finish(null, error as Error);
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill("SIGTERM");
      } catch {
        /* bounded termination */
      }
      finish(null);
      setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch {
          /* already exited */
        }
      }, 1_000);
    }, boundedTimeout);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_REMOTE_USAGE_STDOUT) {
        stdout += chunk.toString("utf8");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_REMOTE_USAGE_STDERR) {
        stderr += chunk.toString("utf8");
      }
    });
    child.once("error", (error) => finish(null, error));
    child.once("close", (code) => finish(code));

    try {
      child.stdin?.end(stdinPayload, "utf8");
    } catch {
      /* remote may close early */
    }
  });
}

function toInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

function toOptInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

export async function collectRemoteSshUsage(
  host: HostRow,
  codexCursors: UsageCursorMap,
  claudeCursors: UsageCursorMap,
  runner: RemoteUsageRunner = runRemoteInputAsync,
  timeoutMs = REMOTE_USAGE_TIMEOUT_MS,
  signal?: AbortSignal,
  agyCursors: UsageCursorMap = {},
): Promise<HostCollectionResult> {
  const hostName = sanitizeUsageText(host.config.name, 80) || host.id;
  const codexHome = host.config.codexHome || "~/.codex";
  const claudeHome = host.config.claudeHome || "~/.claude";
  const agyHome = "~/.gemini/antigravity-cli/brain";
  const scriptPayload = buildRemoteUsageSyncScript(codexCursors, claudeCursors, agyCursors);
  const shCommand = `${buildCondaPathPrefix()} if command -v python3 >/dev/null 2>&1; then exec python3 -u - "$@"; else exec python -u - "$@"; fi`;
  const boundedMs = Math.min(timeoutMs, REMOTE_USAGE_TIMEOUT_MS);
  const runWindows = (): Promise<RemoteExecInputResult> =>
    runner(
      host.config,
      buildPowerShellStdinSshArgs(),
      buildWindowsPythonStdinPayload(scriptPayload, [codexHome, claudeHome, agyHome]),
      boundedMs,
      signal,
    );
  const platform = host.config.kind === "ssh" ? getCachedSshShellPlatform(host.config) : null;
  let result =
    platform === "win32"
      ? await runWindows()
      : await runner(
          host.config,
          ["sh", "-c", shCommand, "_", codexHome, claudeHome, agyHome],
          scriptPayload,
          boundedMs,
          signal,
        );
  if (host.config.kind === "ssh" && platform === null) {
    if (result.ok) setCachedSshShellPlatform(host.config, "posix");
    else if (looksLikeWindowsShellFailure(result)) {
      setCachedSshShellPlatform(host.config, "win32");
      result = await runWindows();
    }
  }

  if (!result.ok) {
    const warning: UsageSyncWarning = {
      hostId: host.id,
      hostName,
      code: result.timedOut ? "timeout" : "host_unreachable",
      message: result.timedOut
        ? "Remote usage summary timed out before completing"
        : "Unable to reach remote host for usage summary",
    };
    return { sessions: [], quotas: [], skippedUnchanged: 0, warnings: [warning] };
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(result.stdout) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("invalid remote usage payload");
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return {
      sessions: [],
      quotas: [],
      skippedUnchanged: 0,
      warnings: [
        {
          hostId: host.id,
          hostName,
          code: "partial_scan",
          message: "Remote usage summary returned malformed output",
        },
      ],
    };
  }

  const sessions: UsageLedgerUpsert[] = [];
  const rawSessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
  for (const entry of rawSessions) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const provider =
      rec.provider === "codex" || rec.provider === "claude-code" || rec.provider === "agy"
        ? rec.provider
        : null;
    const sessionId = typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
    if (!provider || !sessionId) continue;
    const model =
      typeof rec.model === "string" && rec.model.trim() ? rec.model.trim().slice(0, 128) : null;
    const models = Array.isArray(rec.models)
      ? rec.models
          .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
          .map((m) => m.trim().slice(0, 128))
      : model
        ? [model]
        : [];
    const modelUsage: UsageModelUsageSlice[] = Array.isArray(rec.modelUsage)
      ? rec.modelUsage
          .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object" && !Array.isArray(s)))
          .map((s) => ({
            model: typeof s.model === "string" && s.model.trim() ? s.model.trim().slice(0, 128) : "unknown",
            turnCount: toInt(s.turnCount),
            inputTokens: toInt(s.inputTokens),
            cachedInputTokens: toInt(s.cachedInputTokens),
            cacheWriteTokens: toInt(s.cacheWriteTokens),
            outputTokens: toInt(s.outputTokens),
            reasoningTokens: toInt(s.reasoningTokens),
            totalTokens: toInt(s.totalTokens),
          }))
          .filter((s) => s.totalTokens > 0)
          .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))
      : [];
    sessions.push({
      hostId: host.id,
      provider,
      sessionId,
      hostName,
      workspacePath: workspaceLabelFromPath(
        typeof rec.workspaceLabel === "string" ? rec.workspaceLabel : null,
      ),
      title: sanitizeUsageText(typeof rec.title === "string" ? rec.title : "", 160),
      model,
      models,
      modelUsage,
      parserVersion: USAGE_PARSER_VERSION,
      turnCount: toInt(rec.turnCount),
      inputTokens: toInt(rec.inputTokens),
      cachedInputTokens: toInt(rec.cachedInputTokens),
      cacheWriteTokens: toInt(rec.cacheWriteTokens),
      outputTokens: toInt(rec.outputTokens),
      reasoningTokens: toInt(rec.reasoningTokens),
      totalTokens: toInt(rec.totalTokens),
      nativeCostUsd: null,
      startedAt: toOptInt(rec.startedAt),
      lastActivityAt: toOptInt(rec.lastActivityAt) ?? Date.now(),
      sourceMtimeMs: toInt(rec.sourceMtimeMs),
      sourceSize: toInt(rec.sourceSize),
    });
  }

  const quotas: UsageQuotaUpsert[] = [];
  const rawQuotas = Array.isArray(parsed.quotas) ? parsed.quotas : [];
  for (const entry of rawQuotas) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const sampledAt = toOptInt(rec.sampledAt) ?? Date.now();
    const snapshot = parseCodexRateLimits(rec.raw ?? rec, sampledAt);
    if (!snapshot) continue;
    quotas.push({
      hostId: host.id,
      provider: "codex",
      snapshot,
      sampledAt: snapshot.sampledAt ?? sampledAt,
    });
  }

  const warnings: UsageSyncWarning[] = [];
  if (parsed.partial === true) {
    warnings.push({
      hostId: host.id,
      hostName,
      code: "partial_scan",
      message: "Remote usage scan reached bounded entry limit",
    });
  }

  return {
    sessions,
    quotas,
    skippedUnchanged: toInt(parsed.skippedUnchanged),
    warnings,
  };
}
