import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import type { HostConfig, HostRow } from "../../db.js";
import { resolveProviderBinary } from "../../providerBinaries.js";
import {
  inspectLocalAgyBusyState,
  LocalAgySessionError,
  setLocalAgyHubTurnActive,
} from "../../sessions/localAgySessions.js";
import { recordSpeedEvent } from "../../usage/speedTracker.js";

const SAFE_CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;
const MAX_PROMPT_CHARS = 20_000;
const MAX_STDERR_CHARS = 4_000;
const SPAWN_GRACE_MS = 180;

export type LocalAgyResumeErrorCode =
  | "validation_failed"
  | "not_found"
  | "session_busy_external"
  | "conflict"
  | "upstream_failed";

export class LocalAgyResumeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: LocalAgyResumeErrorCode,
  ) {
    super(message);
    this.name = "LocalAgyResumeError";
  }
}

export interface ActiveLocalAgyTurn {
  conversationId: string;
  userId: string;
  hostId: string;
  startedAt: number;
  child: ChildProcessWithoutNullStreams;
  interrupted: boolean;
}

/** Process-level per-session concurrency mutex for local AGY direct resume turns. */
export const activeLocalAgyTurns = new Map<string, ActiveLocalAgyTurn>();

export function isLocalAgyResumeActive(rawConversationId: string): boolean {
  const cid = normalizeConversationId(rawConversationId);
  return cid ? activeLocalAgyTurns.has(cid) : false;
}

export function normalizeConversationId(raw: string): string | null {
  const stripped = raw.startsWith("agy:") ? raw.slice("agy:".length) : raw;
  const trimmed = stripped.trim();
  if (!trimmed || trimmed.includes("..") || !SAFE_CONV_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export interface LocalAgyResumeCommandSpec {
  command: string;
  args: string[];
  cwd: string | undefined;
  shell: boolean;
}

export interface BuildLocalAgyResumeCommandOptions {
  hostConfig: HostConfig;
  conversationId: string;
  cwd?: string | null;
  model?: string | null;
  effort?: string | null;
  mode?: string | null;
  binaryOverride?: string | null;
}

/**
 * Builds the exact CLI invocation for resuming a native local AGY conversation
 * non-interactively with streaming JSON output. The user prompt is delivered via
 * stdin so multiline text and Windows shell metacharacters are always safe.
 */
export function buildLocalAgyResumeCommand(
  options: BuildLocalAgyResumeCommandOptions,
): LocalAgyResumeCommandSpec {
  const cid = normalizeConversationId(options.conversationId);
  if (!cid) {
    throw new LocalAgyResumeError("invalid AGY conversation id", 400, "validation_failed");
  }
  const binary = (options.binaryOverride?.trim() || resolveProviderBinary(options.hostConfig, "agy") || "").trim();
  if (!binary) {
    throw new LocalAgyResumeError(
      "AGY CLI was not found on this local host",
      409,
      "conflict",
    );
  }

  const args: string[] = [
    "--resume",
    cid,
    "--print",
    "--output-format",
    "stream-json",
  ];

  const model = options.model?.trim();
  if (model && model.length <= 128 && !/[\u0000-\u001f]/.test(model)) {
    args.push("--model", model);
  }
  const effort = options.effort?.trim().toLowerCase();
  if (effort && ["low", "medium", "high", "xhigh", "max"].includes(effort)) {
    args.push("--effort", effort);
  }
  const mode = options.mode?.trim().toLowerCase();
  if (mode && ["accept-edits", "auto", "plan"].includes(mode)) {
    args.push("--mode", mode);
  }

  let cwd: string | undefined;
  const candidateCwd = options.cwd?.trim();
  if (candidateCwd) {
    try {
      if (fs.statSync(candidateCwd).isDirectory()) cwd = candidateCwd;
    } catch {
      cwd = undefined;
    }
  }

  const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(binary);
  return { command: binary, args, cwd, shell };
}

export type LocalAgySpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    stdio: ["pipe", "pipe", "pipe"];
    windowsHide: boolean;
    shell?: boolean;
  },
) => ChildProcessWithoutNullStreams;

export interface SendLocalAgyResumeOptions {
  userId: string;
  host: HostRow;
  conversationId: string;
  text: string;
  model?: string | null;
  effort?: string | null;
  mode?: string | null;
  brainDir?: string;
  paseoDir?: string;
  binaryOverride?: string | null;
  spawnFn?: LocalAgySpawnFn;
  now?: number;
}

export interface SendLocalAgyResumeResult {
  ok: true;
  mode: "resume";
  conversationId: string;
  pid: number | null;
}

function estimateStreamJsonDeltaTokens(rawLine: string): number {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed[0] !== "{") return 0;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const outTokens = typeof obj.output_tokens === "number" ? obj.output_tokens : 0;
    if (outTokens > 0) return outTokens;
    const step = obj.step_update && typeof obj.step_update === "object"
      ? (obj.step_update as Record<string, unknown>)
      : null;
    const chunk =
      typeof step?.text_delta === "string"
        ? step.text_delta
        : typeof obj.delta === "string"
          ? obj.delta
          : typeof obj.text === "string"
            ? obj.text
            : "";
    return chunk ? Math.max(1, Math.ceil(chunk.length / 4)) : 0;
  } catch {
    return 0;
  }
}

/**
 * Resumes an idle native local AGY conversation directly via `agy --resume`.
 * Protects against concurrent turns with an in-process mutex and detects
 * external process activity (e.g. Paseo or terminal) before launching.
 */
export async function sendLocalAgyResumeMessage(
  options: SendLocalAgyResumeOptions,
): Promise<SendLocalAgyResumeResult> {
  if (options.host.config.kind !== "local") {
    throw new LocalAgyResumeError(
      "Direct AGY resume is only available on local hosts",
      409,
      "conflict",
    );
  }
  const cid = normalizeConversationId(options.conversationId);
  if (!cid) {
    throw new LocalAgyResumeError("invalid AGY conversation id", 400, "validation_failed");
  }
  const trimmed = options.text.trim();
  if (!trimmed) {
    throw new LocalAgyResumeError("message is empty", 400, "validation_failed");
  }
  if (trimmed.length > MAX_PROMPT_CHARS) {
    throw new LocalAgyResumeError("message is too long", 400, "validation_failed");
  }

  if (activeLocalAgyTurns.has(cid)) {
    throw new LocalAgyResumeError(
      "AGY is still answering; wait for the turn to finish",
      409,
      "conflict",
    );
  }

  let inspection;
  try {
    inspection = inspectLocalAgyBusyState(cid, {
      brainDir: options.brainDir,
      paseoDir: options.paseoDir,
      now: options.now,
    });
  } catch (error) {
    if (error instanceof LocalAgySessionError) {
      throw new LocalAgyResumeError(error.message, error.status, error.code);
    }
    throw error;
  }

  if (inspection.externalBusy) {
    throw new LocalAgyResumeError(
      "This AGY conversation is currently busy in an external process (such as Paseo or terminal). Live-follow mode is active; try again once it finishes.",
      409,
      "session_busy_external",
    );
  }

  const spec = buildLocalAgyResumeCommand({
    hostConfig: options.host.config,
    conversationId: cid,
    cwd: inspection.cwd,
    model: options.model,
    effort: options.effort,
    mode: options.mode,
    binaryOverride: options.binaryOverride,
  });

  const launcher: LocalAgySpawnFn =
    options.spawnFn ??
    ((command, args, spawnOpts) =>
      spawn(command, [...args], {
        cwd: spawnOpts.cwd,
        stdio: spawnOpts.stdio,
        windowsHide: spawnOpts.windowsHide,
        shell: spawnOpts.shell,
      }));

  const child = launcher(spec.command, spec.args, {
    cwd: spec.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: spec.shell,
  });

  const turn: ActiveLocalAgyTurn = {
    conversationId: cid,
    userId: options.userId,
    hostId: options.host.id,
    startedAt: Date.now(),
    child,
    interrupted: false,
  };
  activeLocalAgyTurns.set(cid, turn);
  setLocalAgyHubTurnActive(cid, true);
  recordSpeedEvent({
    userId: options.userId,
    hostId: options.host.id,
    hostName: options.host.config.name,
    provider: "agy",
    sessionId: `agy:${cid}`,
    active: true,
  });

  let stdoutCarry = "";
  let stderrBuf = "";
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    if (activeLocalAgyTurns.get(cid) === turn) {
      activeLocalAgyTurns.delete(cid);
    }
    setLocalAgyHubTurnActive(cid, false);
    recordSpeedEvent({
      userId: options.userId,
      hostId: options.host.id,
      hostName: options.host.config.name,
      provider: "agy",
      sessionId: `agy:${cid}`,
      active: false,
    });
  };

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutCarry += chunk;
    let nl = stdoutCarry.indexOf("\n");
    while (nl >= 0) {
      const line = stdoutCarry.slice(0, nl);
      stdoutCarry = stdoutCarry.slice(nl + 1);
      const delta = estimateStreamJsonDeltaTokens(line);
      if (delta > 0) {
        recordSpeedEvent({
          userId: options.userId,
          hostId: options.host.id,
          hostName: options.host.config.name,
          provider: "agy",
          sessionId: `agy:${cid}`,
          deltaOutputTokens: delta,
          active: true,
        });
      }
      nl = stdoutCarry.indexOf("\n");
    }
  });
  child.stderr.on("data", (chunk: string) => {
    stderrBuf = (stderrBuf + chunk).slice(-MAX_STDERR_CHARS);
  });
  child.stdin.on("error", () => {
    /* handled via error/close events */
  });

  const startupCheck = new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => finish(), SPAWN_GRACE_MS);

    child.once("error", (err) => {
      release();
      const detail = err.message || "Failed to launch AGY CLI";
      finish(new LocalAgyResumeError(detail, 502, "upstream_failed"));
    });
    child.once("close", (code, signal) => {
      release();
      if (!settled && code !== 0 && !turn.interrupted) {
        const msg = stderrBuf.trim() || `AGY CLI exited (${signal ?? code ?? "unknown"})`;
        finish(new LocalAgyResumeError(msg.slice(0, 400), 502, "upstream_failed"));
        return;
      }
      finish();
    });
  });

  try {
    child.stdin.write(`${trimmed}\n`);
    child.stdin.end();
  } catch {
    /* child error listener handles broken stdin */
  }

  await startupCheck;
  return {
    ok: true,
    mode: "resume",
    conversationId: cid,
    pid: child.pid ?? null,
  };
}

export function interruptLocalAgyResume(rawConversationId: string): { ok: boolean } {
  const cid = normalizeConversationId(rawConversationId);
  if (!cid) return { ok: false };
  const turn = activeLocalAgyTurns.get(cid);
  if (!turn) return { ok: false };
  turn.interrupted = true;
  try {
    turn.child.kill();
  } catch {
    /* process may have already exited */
  }
  activeLocalAgyTurns.delete(cid);
  setLocalAgyHubTurnActive(cid, false);
  return { ok: true };
}

export function closeAllLocalAgyResumeTurns(): void {
  for (const [cid, turn] of activeLocalAgyTurns.entries()) {
    turn.interrupted = true;
    try {
      turn.child.kill();
    } catch {
      /* ignore shutdown errors */
    }
    activeLocalAgyTurns.delete(cid);
    setLocalAgyHubTurnActive(cid, false);
  }
}
