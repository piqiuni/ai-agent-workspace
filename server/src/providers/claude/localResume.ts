import crypto from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import type { ClaudeSessionSummary } from "../../claude/shared.js";
import { recordTurnFailure, type HostRow } from "../../db.js";
import {
  ImageAttachmentError,
  prepareImagePayloads,
  type PreparedImagePayload,
} from "../../sessions/imagePayload.js";
import type { TranscriptTurn } from "../../sessions/types.js";
import { recordSpeedEvent } from "../../usage/speedTracker.js";
import { notifySessionUsageChanged } from "../../usage/sync.js";
import { terminateProcessTree } from "../processTree.js";
import { prepareWindowsSpawn } from "../windowsShim.js";
import {
  createClaudeStreamLineProcessor,
  inspectLocalClaudeSessionOccupancy,
} from "./streamParser.js";
import {
  activeLocalClaudeTurns,
  buildLocalClaudeResumeCommand,
  buildPendingClaudeSummary,
  emitClaudeStream,
  isWithinLocalClaudeHubGrace,
  LocalClaudeResumeError,
  type LocalClaudeResumeErrorCode,
  normalizeClaudeSessionId,
  pendingLocalClaudeSessions,
  recentClaudeHubEndedAt,
  type ActiveLocalClaudeTurn,
  type LocalClaudeSpawnFn,
  type PendingLocalClaudeSession,
  type SendLocalClaudeResumeOptions,
  type SendLocalClaudeResumeResult,
} from "./resumeTypes.js";

export * from "./resumeTypes.js";
export {
  CLAUDE_EXTERNAL_ACTIVE_WINDOW_MS,
  inspectLocalClaudeSessionOccupancy,
  parseClaudeStreamJsonLine,
  type LocalClaudeFileInspection,
  type ParsedClaudeStreamEvent,
} from "./streamParser.js";

const MAX_PROMPT_CHARS = 200_000;
const MAX_STDERR_CHARS = 4_000;
const SPAWN_GRACE_MS = 180;

export function buildClaudeStreamInput(
  text: string,
  images: readonly PreparedImagePayload[],
): string {
  const content: unknown[] = [];
  if (text.trim()) content.push({ type: "text", text });
  for (const image of images) {
    content.push({
      type: "image",
      source: {
        type: "base64",
        media_type: image.mimeType,
        data: image.base64,
      },
    });
  }
  return `${JSON.stringify({
    type: "user",
    message: { role: "user", content },
  })}\n`;
}

export async function createLocalClaudeSession(options: {
  userId: string;
  host: HostRow;
  cwd: string;
  model?: string | null;
  effort?: string | null;
  permissionMode?: string | null;
  initialPrompt?: string | null;
  binaryOverride?: string | null;
  spawnFn?: LocalClaudeSpawnFn;
}): Promise<{ sessionId: string; nativeId: string; session: ClaudeSessionSummary }> {
  if (options.host.config.kind !== "local") {
    throw new LocalClaudeResumeError(
      "Claude Code turn-resume creation is only available on local hosts",
      409,
      "conflict",
    );
  }
  const nativeId = crypto.randomUUID();
  buildLocalClaudeResumeCommand({
    hostConfig: options.host.config,
    sessionId: nativeId,
    newSession: true,
    cwd: options.cwd,
    model: options.model,
    effort: options.effort,
    permissionMode: options.permissionMode,
    binaryOverride: options.binaryOverride,
  });

  const now = Date.now();
  const baseName = path.basename(options.cwd.replace(/[\\/]+$/, "")) || "session";
  const pending: PendingLocalClaudeSession = {
    nativeId,
    userId: options.userId,
    hostId: options.host.id,
    cwd: options.cwd,
    model: options.model?.trim() || null,
    effort: options.effort?.trim() || null,
    permissionMode: options.permissionMode?.trim() || null,
    createdAt: now,
    updatedAt: now,
    title: options.initialPrompt?.trim().slice(0, 80) || `Claude · ${baseName}`,
  };
  pendingLocalClaudeSessions.set(nativeId, pending);

  if (options.initialPrompt?.trim()) {
    await sendLocalClaudeResumeMessage({
      userId: options.userId,
      host: options.host,
      sessionId: nativeId,
      newSession: true,
      cwd: options.cwd,
      text: options.initialPrompt,
      model: pending.model,
      effort: pending.effort,
      permissionMode: pending.permissionMode,
      binaryOverride: options.binaryOverride,
      spawnFn: options.spawnFn,
    });
  }

  return { sessionId: `claude:${nativeId}`, nativeId, session: buildPendingClaudeSummary(pending) };
}

export async function sendLocalClaudeResumeMessage(
  options: SendLocalClaudeResumeOptions,
): Promise<SendLocalClaudeResumeResult> {
  if (options.host.config.kind !== "local") {
    throw new LocalClaudeResumeError(
      "Direct Claude Code turn-resume is only available on local hosts",
      409,
      "conflict",
    );
  }
  const trimmed = options.text.trim();
  const requestedImages = options.images ?? [];
  if (!trimmed && requestedImages.length === 0) {
    throw new LocalClaudeResumeError("message is empty", 400, "validation_failed");
  }
  if (trimmed.length > MAX_PROMPT_CHARS) {
    throw new LocalClaudeResumeError("message is too long", 400, "validation_failed");
  }

  const parentNativeId = options.sessionId
    ? normalizeClaudeSessionId(options.sessionId)
    : null;
  if (options.sessionId && !parentNativeId) {
    throw new LocalClaudeResumeError("invalid Claude Code session id", 400, "validation_failed");
  }
  const nativeId = options.forkSession
    ? crypto.randomUUID()
    : parentNativeId ?? crypto.randomUUID();
  if (activeLocalClaudeTurns.has(nativeId)) {
    throw new LocalClaudeResumeError(
      "Claude Code is still answering; wait for the turn to finish",
      409,
      "conflict",
    );
  }

  const claudeHome = options.host.config.claudeHome || "~/.claude";
  const now = options.now ?? Date.now();
  const pending = pendingLocalClaudeSessions.get(nativeId) ?? null;
  const occupancy = inspectLocalClaudeSessionOccupancy({
    claudeHome,
    rawId: options.forkSession ? parentNativeId ?? nativeId : nativeId,
    inHubGrace: isWithinLocalClaudeHubGrace(nativeId, now),
    paseoDir: options.paseoDir,
    now,
  });

  if (options.forkSession && parentNativeId && activeLocalClaudeTurns.has(parentNativeId)) {
    throw new LocalClaudeResumeError(
      "Wait for the parent Claude Code turn to finish before starting a side chat.",
      409,
      "conflict",
    );
  }
  if (occupancy.externalBusy) {
    throw new LocalClaudeResumeError(
      "This Claude Code session is currently busy in an external process. Try again once it finishes.",
      409,
      "session_busy_external",
    );
  }
  const isCreate =
    !options.forkSession &&
    (Boolean(options.newSession) || (!occupancy.exists && Boolean(pending)));
  if (!isCreate && !occupancy.exists) {
    throw new LocalClaudeResumeError("Claude Code session not found", 404, "not_found");
  }

  let preparedImages: PreparedImagePayload[] = [];
  if (requestedImages.length > 0) {
    try {
      preparedImages = await prepareImagePayloads(
        options.host,
        requestedImages,
        "claude",
        {},
        options.signal,
      );
    } catch (error) {
      if (error instanceof ImageAttachmentError) {
        throw new LocalClaudeResumeError(
          error.message,
          error.status,
          error.code as LocalClaudeResumeErrorCode,
        );
      }
      throw error;
    }
  }

  if (options.forkSession) {
    pendingLocalClaudeSessions.set(nativeId, {
      nativeId,
      userId: options.userId,
      hostId: options.host.id,
      cwd: options.cwd ?? occupancy.cwd ?? "",
      model: options.model?.trim() || null,
      effort: options.effort?.trim() || null,
      permissionMode: options.permissionMode?.trim() || null,
      createdAt: now,
      updatedAt: now,
      title: "Claude · side chat",
    });
  }

  const spec = buildLocalClaudeResumeCommand({
    hostConfig: options.host.config,
    sessionId: options.forkSession
      ? parentNativeId
      : isCreate && !options.sessionId
        ? null
        : nativeId,
    newSession: isCreate,
    forkSession: options.forkSession === true,
    persistSession: options.persistSession !== false,
    cwd: options.cwd ?? occupancy.cwd ?? pending?.cwd ?? null,
    model: options.model ?? pending?.model ?? null,
    effort: options.effort ?? pending?.effort ?? null,
    permissionMode: options.permissionMode ?? pending?.permissionMode ?? null,
    streamJsonInput: preparedImages.length > 0,
    binaryOverride: options.binaryOverride,
  });

  const usingDefaultSpawn = !options.spawnFn;
  const spawnSpec = usingDefaultSpawn
    ? prepareWindowsSpawn(spec.command, spec.args)
    : { command: spec.command, args: spec.args, shell: spec.shell, windowsHide: true };
  const launcher: LocalClaudeSpawnFn =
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

  const child = launcher(spawnSpec.command, spawnSpec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: spawnSpec.shell,
    detached: process.platform !== "win32",
  });

  const sessionId = `claude:${nativeId}`;
  const turnId = `claude-turn-${crypto.randomUUID()}`;
  const startedAt = Date.now();
  const turnState: TranscriptTurn = {
    id: turnId,
    status: "running",
    startedAt,
    completedAt: null,
    durationMs: null,
    error: null,
    items: [
      {
        id: `${turnId}:user`,
        type: "userMessage",
        text: trimmed || null,
        media: preparedImages.map((image) => image.media),
        raw: null,
      },
    ],
  };

  let stdoutCarry = "";
  let stderrBuf = "";
  let released = false;
  let resolvedNativeId: string | null = null;
  let initSettled = false;
  let resolveInit: (() => void) | null = null;
  const initWait = options.forkSession
    ? new Promise<void>((resolve) => {
        resolveInit = resolve;
      })
    : Promise.resolve();

  const turn: ActiveLocalClaudeTurn = {
    nativeId,
    sessionId,
    turnId,
    userId: options.userId,
    hostId: options.host.id,
    startedAt,
    child,
    interrupted: false,
    turn: turnState,
    model: options.model ?? pending?.model ?? null,
    usage: null,
    terminate: () => {
      if (options.killTreeFn) options.killTreeFn(child, child.pid);
      else if (usingDefaultSpawn) terminateProcessTree(child);
      else child.kill();
    },
    release: () => {
      if (released) return;
      released = true;
      const releasedId = turn.nativeId;
      if (activeLocalClaudeTurns.get(releasedId) === turn) {
        activeLocalClaudeTurns.delete(releasedId);
      }
      if (activeLocalClaudeTurns.get(nativeId) === turn) {
        activeLocalClaudeTurns.delete(nativeId);
      }
      recentClaudeHubEndedAt.set(releasedId, Date.now());
      if (turnState.status === "running") {
        turnState.status = turn.interrupted ? "cancelled" : "completed";
        turnState.completedAt = Date.now();
        turnState.durationMs = Math.max(0, turnState.completedAt - startedAt);
      }
      recordSpeedEvent({
        userId: options.userId,
        hostId: options.host.id,
        hostName: options.host.config.name,
        provider: "claude-code",
        sessionId: turn.sessionId,
        model: turn.model,
        active: false,
      });
      notifySessionUsageChanged({
        userId: options.userId,
        hostId: options.host.id,
        provider: "claude-code",
        sessionId: turn.sessionId,
      });
      emitClaudeStream(releasedId, "patch", { turns: [turnState] });
      emitClaudeStream(releasedId, "status", {
        threadId: turn.sessionId,
        status: "idle",
      });
    },
  };

  activeLocalClaudeTurns.set(nativeId, turn);
  recentClaudeHubEndedAt.delete(nativeId);
  emitClaudeStream(nativeId, "status", { threadId: sessionId, status: "running" });
  emitClaudeStream(nativeId, "patch", { turns: [turnState] });
  recordSpeedEvent({
    userId: options.userId,
    hostId: options.host.id,
    hostName: options.host.config.name,
    provider: "claude-code",
    sessionId,
    model: turn.model,
    active: true,
    lifecycle: true,
    activeReason: "thinking",
  });

  const reportFailure = (message: string, errorCode: string): void => {
    const at = Date.now();
    const bounded = message.slice(0, 400);
    turnState.status = "failed";
    turnState.error = bounded;
    turnState.completedAt = at;
    turnState.durationMs = Math.max(0, at - startedAt);
    emitClaudeStream(nativeId, "warning", { message: bounded, code: errorCode, threadId: sessionId, at });
    emitClaudeStream(nativeId, "error", { message: bounded, code: errorCode, threadId: sessionId, at });
    try {
      recordTurnFailure({
        userId: options.userId,
        hostId: options.host.id,
        threadId: sessionId,
        turnId,
        errorCode,
        error: bounded,
        at,
      });
    } catch {
      /* ignore DB persistence errors in isolated unit tests */
    }
  };

  const processLine = createClaudeStreamLineProcessor({
    nativeId,
    sessionId,
    turnId,
    userId: options.userId,
    hostId: options.host.id,
    hostName: options.host.config.name,
    turnState,
    getModel: () => turn.model,
    setModel: (model) => { turn.model = model; },
    setUsage: (usage) => { turn.usage = usage; },
    emit: (event, data) => emitClaudeStream(nativeId, event, data),
    reportFailure,
    onInit: (reportedId) => {
      const resolved = normalizeClaudeSessionId(reportedId);
      if (!resolved || resolvedNativeId) return;
      resolvedNativeId = resolved;
      if (activeLocalClaudeTurns.get(nativeId) === turn) {
        activeLocalClaudeTurns.delete(nativeId);
      }
      turn.nativeId = resolved;
      turn.sessionId = `claude:${resolved}`;
      activeLocalClaudeTurns.set(resolved, turn);
      const pendingEntry = pendingLocalClaudeSessions.get(nativeId);
      if (pendingEntry) {
        pendingEntry.nativeId = resolved;
        pendingEntry.updatedAt = Date.now();
        pendingLocalClaudeSessions.set(resolved, pendingEntry);
        pendingLocalClaudeSessions.delete(nativeId);
      }
      emitClaudeStream(resolved, "patch", { turns: [turnState] });
      emitClaudeStream(resolved, "status", {
        threadId: `claude:${resolved}`,
        status: "running",
      });
      if (!initSettled) {
        initSettled = true;
        resolveInit?.();
      }
    },
  });

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutCarry += chunk;
    let nl = stdoutCarry.indexOf("\n");
    while (nl >= 0) {
      processLine(stdoutCarry.slice(0, nl));
      stdoutCarry = stdoutCarry.slice(nl + 1);
      nl = stdoutCarry.indexOf("\n");
    }
  });
  child.stderr.on("data", (chunk: string) => {
    stderrBuf = (stderrBuf + chunk).slice(-MAX_STDERR_CHARS);
  });
  child.stdin.on("error", () => { /* handled via error/close */ });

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
      const detail = err.message || "Failed to launch Claude Code CLI";
      if (settled && !turn.interrupted) reportFailure(detail, "claude_process_error");
      turn.release();
      finish(new LocalClaudeResumeError(detail, 502, "upstream_failed"));
    });
    child.once("close", (code, signal) => {
      if (code !== 0 && !turn.interrupted) {
        const msg = (stderrBuf.trim() || `Claude Code exited (${signal ?? code ?? "unknown"})`).slice(0, 400);
        if (!settled) {
          turn.release();
          finish(new LocalClaudeResumeError(msg, 502, "upstream_failed"));
          return;
        }
        reportFailure(msg, signal ? `signal_${signal}` : `exit_${code ?? "unknown"}`);
      } else if (code === 0 && pendingLocalClaudeSessions.has(turn.nativeId)) {
        pendingLocalClaudeSessions.delete(turn.nativeId);
      }
      turn.release();
    if (!initSettled) {
      initSettled = true;
      resolveInit?.();
    }
      finish();
    });
  });

  try {
    child.stdin.write(
      preparedImages.length > 0
        ? buildClaudeStreamInput(trimmed, preparedImages)
        : `${trimmed}\n`,
    );
    child.stdin.end();
  } catch {
    /* child error listener handles broken stdin */
  }

  await startupCheck;
  if (options.forkSession) {
    const initTimer = setTimeout(() => {
      if (!initSettled) {
        initSettled = true;
        resolveInit?.();
      }
    }, Math.max(1_000, options.spawnGraceMs ?? 4_000));
    try {
      await initWait;
    } finally {
      clearTimeout(initTimer);
    }
    if (!resolvedNativeId) {
      turn.interrupted = true;
      turn.terminate();
      turn.release();
      throw new LocalClaudeResumeError(
        "Claude Code did not report a forked session ID",
        502,
        "upstream_failed",
      );
    }
  }
  const reportedNativeId = resolvedNativeId ?? nativeId;
  return {
    ok: true,
    mode: options.forkSession ? "resume" : isCreate ? "create" : "resume",
    sessionId: `claude:${reportedNativeId}`,
    nativeId: reportedNativeId,
    turnId,
    pid: child.pid ?? null,
  };
}

export function interruptLocalClaudeResume(rawSessionId: string): { ok: boolean } {
  const id = normalizeClaudeSessionId(rawSessionId);
  if (!id) return { ok: false };
  const turn = activeLocalClaudeTurns.get(id);
  if (!turn) return { ok: false };
  turn.interrupted = true;
  try {
    turn.terminate();
  } catch {
    /* process may have already exited */
  }
  return { ok: true };
}

export function closeAllLocalClaudeResumeTurns(): void {
  for (const turn of activeLocalClaudeTurns.values()) {
    turn.interrupted = true;
    try {
      turn.terminate();
    } catch {
      /* ignore */
    }
    turn.release();
  }
  pendingLocalClaudeSessions.clear();
}
