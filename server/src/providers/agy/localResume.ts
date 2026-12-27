import crypto from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import { resolveActiveAgyRelayEnv } from "../../accounts/relayStations.js";
import { recordTurnFailure, type HostConfig, type HostRow } from "../../db.js";
import { resolveProviderBinary } from "../../providerBinaries.js";
import type { SessionImageAttachment } from "../../sessions/imagePayload.js";
import {
  emitLocalAgyTurnError,
  inspectLocalAgyBusyState,
  LocalAgySessionError,
  setLocalAgyHubTurnActive,
} from "../../sessions/localAgySessions.js";
import { recordSpeedEvent } from "../../usage/speedTracker.js";
import { notifySessionUsageChanged } from "../../usage/sync.js";
import { terminateProcessTree } from "../processTree.js";
import { prepareWindowsSpawn } from "../windowsShim.js";

const SAFE_CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const ALLOWED_AGY_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
const ALLOWED_AGY_MODES = new Set(["accept-edits", "auto", "plan"]);
const MAX_PROMPT_CHARS = 200_000;
/**
 * Windows CreateProcess / cmd.exe has a hard command-line limit (8191 chars for
 * cmd.exe). Prompts longer than this threshold — or any invocation that must go
 * through a Windows `.cmd`/`.bat` shell wrapper — use `--input-format=stream-json`
 * over stdin so multiline/special characters and long prompts never break or
 * truncate.
 */
export const MAX_INLINE_PRINT_PROMPT_CHARS = 3_500;
const MAX_STDERR_CHARS = 4_000;
const SPAWN_GRACE_MS = 180;

export type LocalAgyResumeErrorCode =
  | "validation_failed"
  | "not_found"
  | "session_busy_external"
  | "conflict"
  | "upstream_failed"
  | "image_input_unsupported";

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
  turnId: string;
  userId: string;
  hostId: string;
  startedAt: number;
  child: ChildProcessWithoutNullStreams;
  interrupted: boolean;
  terminate: () => void;
  release: () => void;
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
  deliveryMode: "arg" | "stream-json";
  stdinPayload: string | null;
}

export interface BuildLocalAgyResumeCommandOptions {
  hostConfig: HostConfig;
  conversationId: string;
  prompt?: string | null;
  cwd?: string | null;
  model?: string | null;
  effort?: string | null;
  mode?: string | null;
  binaryOverride?: string | null;
}

/**
 * Builds the exact CLI invocation for resuming a native local AGY conversation
 * non-interactively with streaming JSON output.
 *
 * `agy` parses `--print` as a string-valued Go flag (`--print=<prompt>`), so
 * all option flags (`--output-format`, `--resume`, `--model`, `--effort`,
 * `--mode`) MUST come first with `=` values and NEVER follow a bare `--print`.
 * Short prompts on direct binaries attach via `--print=<prompt>`; long prompts
 * or Windows `.cmd`/`.bat` shims switch to `--input-format=stream-json` over
 * stdin to avoid Windows 8191-char command-line limits and shell escaping bugs.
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
    "--output-format=stream-json",
    `--resume=${cid}`,
  ];

  const model = options.model?.trim();
  if (model) {
    if (!SAFE_MODEL_RE.test(model)) {
      throw new LocalAgyResumeError("invalid AGY model", 400, "validation_failed");
    }
    args.push(`--model=${model}`);
  }
  const effort = options.effort?.trim().toLowerCase();
  if (effort) {
    if (!ALLOWED_AGY_EFFORTS.has(effort)) {
      throw new LocalAgyResumeError("invalid AGY effort", 400, "validation_failed");
    }
    args.push(`--effort=${effort}`);
  }
  const mode = options.mode?.trim().toLowerCase();
  if (mode) {
    if (!ALLOWED_AGY_MODES.has(mode)) {
      throw new LocalAgyResumeError("invalid AGY mode", 400, "validation_failed");
    }
    args.push(`--mode=${mode}`);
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

  const shimProbe =
    process.platform === "win32" && /\.(cmd|bat|ps1)$/i.test(binary)
      ? prepareWindowsSpawn(binary, [])
      : null;
  const shell = shimProbe
    ? shimProbe.shell
    : process.platform === "win32" && /\.(cmd|bat)$/i.test(binary);
  const prompt = typeof options.prompt === "string" ? options.prompt.trim() : "";
  const canPassInlineArg =
    prompt.length > 0 &&
    !shell &&
    prompt.length <= MAX_INLINE_PRINT_PROMPT_CHARS &&
    !prompt.includes("\0");

  let deliveryMode: "arg" | "stream-json";
  let stdinPayload: string | null;
  if (canPassInlineArg) {
    args.push(`--print=${prompt}`);
    deliveryMode = "arg";
    stdinPayload = null;
  } else {
    args.push("--input-format=stream-json");
    deliveryMode = "stream-json";
    stdinPayload = prompt
      ? `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`
      : null;
  }

  return {
    command: shimProbe ? shimProbe.command : binary,
    args: shimProbe ? [...shimProbe.args, ...args] : args,
    cwd,
    shell,
    deliveryMode,
    stdinPayload,
  };
}

export type LocalAgySpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdio: ["pipe", "pipe", "pipe"];
    windowsHide: boolean;
    shell?: boolean;
    detached?: boolean;
  },
) => ChildProcessWithoutNullStreams;

export interface SendLocalAgyResumeOptions {
  userId: string;
  host: HostRow;
  conversationId: string;
  text: string;
  images?: readonly SessionImageAttachment[];
  model?: string | null;
  effort?: string | null;
  mode?: string | null;
  brainDir?: string;
  paseoDir?: string;
  binaryOverride?: string | null;
  spawnFn?: LocalAgySpawnFn;
  killTreeFn?: (child: ChildProcessWithoutNullStreams, pid: number | undefined) => void;
  spawnGraceMs?: number;
  now?: number;
}

export interface SendLocalAgyResumeResult {
  ok: true;
  mode: "resume";
  conversationId: string;
  pid: number | null;
}

function extractNestedText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => extractNestedText(item)).join("");
  if (!value || typeof value !== "object") return "";
  const rec = value as Record<string, unknown>;
  if (typeof rec.text === "string") return rec.text;
  if (typeof rec.thinking === "string") return rec.thinking;
  if (typeof rec.text_delta === "string") return rec.text_delta;
  if (typeof rec.thinking_delta === "string") return rec.thinking_delta;
  if (typeof rec.delta === "string") return rec.delta;
  if (rec.delta && typeof rec.delta === "object") return extractNestedText(rec.delta);
  if (rec.content !== undefined) return extractNestedText(rec.content);
  return "";
}

function parseAgyStreamSpeedEvent(rawLine: string): {
  deltaOutputTokens: number;
  cumulativeOutputTokens?: number;
  cumulativeTotalTokens?: number;
  model?: string | null;
} | null {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const step =
      obj.step_update && typeof obj.step_update === "object"
        ? (obj.step_update as Record<string, unknown>)
        : null;
    const message =
      obj.message && typeof obj.message === "object"
        ? (obj.message as Record<string, unknown>)
        : null;
    const eventObj =
      obj.event && typeof obj.event === "object"
        ? (obj.event as Record<string, unknown>)
        : null;
    const planner =
      (obj.planner_response ?? obj.plannerResponse) && typeof (obj.planner_response ?? obj.plannerResponse) === "object"
        ? ((obj.planner_response ?? obj.plannerResponse) as Record<string, unknown>)
        : null;
    const usage =
      ((obj.usage ?? obj.token_usage ?? obj.tokenUsage ?? planner?.usage ?? (obj.response as Record<string, unknown> | undefined)?.usage) as
        | Record<string, unknown>
        | undefined) ?? null;

    const modelRaw = obj.model ?? message?.model ?? planner?.model ?? step?.model;
    const model = typeof modelRaw === "string" && modelRaw.trim() ? modelRaw.trim() : null;

    const outRaw =
      usage?.output_tokens ?? usage?.outputTokens ?? obj.output_tokens ?? obj.outputTokens ?? planner?.output_tokens;
    const totalRaw =
      usage?.total_tokens ?? usage?.totalTokens ?? obj.total_tokens ?? obj.totalTokens ?? planner?.total_tokens;
    const outTokens = typeof outRaw === "number" && Number.isFinite(outRaw) && outRaw > 0 ? Math.round(outRaw) : 0;
    const totalTokens =
      typeof totalRaw === "number" && Number.isFinite(totalRaw) && totalRaw > 0 ? Math.round(totalRaw) : 0;

    if (outTokens > 0 || totalTokens > 0) {
      return {
        deltaOutputTokens: 0,
        ...(outTokens > 0 ? { cumulativeOutputTokens: outTokens } : {}),
        ...(totalTokens > 0 ? { cumulativeTotalTokens: totalTokens } : {}),
        model,
      };
    }

    const chunk =
      extractNestedText(step?.text_delta ?? step?.thinking_delta ?? step?.thinking ?? step?.text) ||
      extractNestedText(eventObj?.delta ?? eventObj?.text) ||
      extractNestedText(obj.delta) ||
      extractNestedText(planner?.text ?? planner?.thinking) ||
      extractNestedText(message?.content) ||
      (typeof obj.thinking === "string" ? obj.thinking : "") ||
      (typeof obj.text === "string" ? obj.text : "");

    return chunk ? { deltaOutputTokens: Math.max(1, Math.ceil(chunk.length / 4)), model } : null;
  } catch {
    return null;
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
  if ((options.images?.length ?? 0) > 0) {
    throw new LocalAgyResumeError(
      "Native AGY resume does not accept image attachments; use an ACP session",
      409,
      "image_input_unsupported",
    );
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
    prompt: trimmed,
    cwd: inspection.cwd,
    model: options.model,
    effort: options.effort,
    mode: options.mode,
    binaryOverride: options.binaryOverride,
  });

  const usingDefaultSpawn = !options.spawnFn;
  const spawnSpec = usingDefaultSpawn
    ? prepareWindowsSpawn(spec.command, spec.args)
    : { command: spec.command, args: spec.args, shell: spec.shell, windowsHide: true };

  const launcher: LocalAgySpawnFn =
    options.spawnFn ??
    ((command, args, spawnOpts) =>
      spawn(command, [...args], {
        cwd: spawnOpts.cwd,
        env: spawnOpts.env,
        stdio: spawnOpts.stdio,
        windowsHide: spawnOpts.windowsHide,
        shell: spawnOpts.shell,
        detached: spawnOpts.detached,
      }));

  const relayEnv = resolveActiveAgyRelayEnv();
  const spawnEnv =
    Object.keys(relayEnv).length > 0 ? { ...process.env, ...relayEnv } : process.env;

  const child = launcher(spawnSpec.command, spawnSpec.args, {
    cwd: spec.cwd,
    env: spawnEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: spawnSpec.shell,
    detached: process.platform !== "win32",
  });

  const turnId = `agy-resume-${crypto.randomUUID()}`;
  let stdoutCarry = "";
  let stderrBuf = "";
  let released = false;
  const terminate = (): void => {
    if (options.killTreeFn) {
      options.killTreeFn(child, child.pid);
    } else if (usingDefaultSpawn) {
      terminateProcessTree(child);
    } else {
      child.kill();
    }
  };
  const turn: ActiveLocalAgyTurn = {
    conversationId: cid,
    turnId,
    userId: options.userId,
    hostId: options.host.id,
    startedAt: Date.now(),
    child,
    interrupted: false,
    terminate,
    release: () => {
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
        model: options.model ?? null,
        active: false,
      });
      void notifySessionUsageChanged({
        userId: options.userId,
        hostId: options.host.id,
        provider: "agy",
        sessionId: `agy:${cid}`,
      });
    },
  };
  const release = turn.release;
  activeLocalAgyTurns.set(cid, turn);
  setLocalAgyHubTurnActive(cid, true);
  recordSpeedEvent({
    userId: options.userId,
    hostId: options.host.id,
    hostName: options.host.config.name,
    provider: "agy",
    sessionId: `agy:${cid}`,
    model: options.model ?? null,
    active: true,
    lifecycle: true,
    activeReason: "thinking",
  });

  const reportPostGraceFailure = (message: string, errorCode: string): void => {
    const at = Date.now();
    const boundedMsg = message.slice(0, 400);
    emitLocalAgyTurnError({
      conversationId: cid,
      code: errorCode,
      message: boundedMsg,
      at,
    });
    try {
      recordTurnFailure({
        userId: options.userId,
        hostId: options.host.id,
        threadId: `agy:${cid}`,
        turnId: turn.turnId,
        errorCode,
        error: boundedMsg,
        at,
      });
    } catch {
      /* ignore DB persistence failure in isolated unit tests without persisted host rows */
    }
  };

  const handleStreamLine = (line: string): void => {
    const parsed = parseAgyStreamSpeedEvent(line);
    if (!parsed) return;
    recordSpeedEvent({
      userId: options.userId,
      hostId: options.host.id,
      hostName: options.host.config.name,
      provider: "agy",
      sessionId: `agy:${cid}`,
      model: parsed.model ?? options.model ?? null,
      ...(parsed.deltaOutputTokens > 0 ? { deltaOutputTokens: parsed.deltaOutputTokens } : {}),
      ...(parsed.cumulativeOutputTokens !== undefined
        ? { cumulativeOutputTokens: parsed.cumulativeOutputTokens }
        : {}),
      ...(parsed.cumulativeTotalTokens !== undefined
        ? { cumulativeTotalTokens: parsed.cumulativeTotalTokens }
        : {}),
      active: true,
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
      handleStreamLine(line);
      nl = stdoutCarry.indexOf("\n");
    }
  });
  child.stderr.on("data", (chunk: string) => {
    stderrBuf = (stderrBuf + chunk).slice(-MAX_STDERR_CHARS);
  });
  child.stdin.on("error", () => {
    /* handled via error/close events */
  });

  const graceMs = Math.max(10, options.spawnGraceMs ?? SPAWN_GRACE_MS);
  const startupCheck = new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => finish(), graceMs);

    child.once("error", (err) => {
      release();
      const detail = err.message || "Failed to launch AGY CLI";
      if (settled && !turn.interrupted) {
        reportPostGraceFailure(detail, "agy_process_error");
      }
      finish(new LocalAgyResumeError(detail, 502, "upstream_failed"));
    });
    child.once("close", (code, signal) => {
      if (stdoutCarry.trim()) {
        handleStreamLine(stdoutCarry);
        stdoutCarry = "";
      }
      release();
      if (code !== 0 && !turn.interrupted) {
        const msg = (stderrBuf.trim() || `AGY CLI exited (${signal ?? code ?? "unknown"})`).slice(0, 400);
        if (!settled) {
          finish(new LocalAgyResumeError(msg, 502, "upstream_failed"));
          return;
        }
        reportPostGraceFailure(msg, signal ? `signal_${signal}` : `exit_${code ?? "unknown"}`);
      }
      finish();
    });
  });

  try {
    if (spec.stdinPayload) {
      child.stdin.write(spec.stdinPayload);
    }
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
    turn.terminate();
  } catch {
    /* process may have already exited */
  }
  return { ok: true };
}

export function closeAllLocalAgyResumeTurns(): void {
  for (const turn of activeLocalAgyTurns.values()) {
    turn.interrupted = true;
    try {
      turn.terminate();
    } catch {
      /* ignore shutdown errors */
    }
    turn.release();
  }
}
