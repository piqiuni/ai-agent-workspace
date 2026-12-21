import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import { isClaudeNativeId, localClaudeHome, type ClaudeSessionSummary } from "../../claude/shared.js";
import type { HostConfig, HostRow } from "../../db.js";
import { resolveProviderBinary } from "../../providerBinaries.js";
import type { SessionImageAttachment } from "../../sessions/imagePayload.js";
import type { SessionUsage, TranscriptTurn } from "../../sessions/types.js";
import { prepareWindowsSpawn } from "../windowsShim.js";

const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const ALLOWED_CLAUDE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const ALLOWED_CLAUDE_PERMISSION_MODES = new Set([
  "acceptEdits",
  "auto",
  "bypassPermissions",
  "default",
  "dontAsk",
  "plan",
]);

export const CLAUDE_HUB_GRACE_WINDOW_MS = 12_000;

export type LocalClaudeResumeErrorCode =
  | "validation_failed"
  | "not_found"
  | "session_busy_external"
  | "conflict"
  | "upstream_failed"
  | "image_input_unsupported"
  | "unsupported_media_type"
  | "media_too_large"
  | "media_too_many"
  | "media_empty"
  | "media_not_found"
  | "media_unreadable"
  | "invalid_image"
  | "image_reader_busy";

export class LocalClaudeResumeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: LocalClaudeResumeErrorCode,
  ) {
    super(message);
    this.name = "LocalClaudeResumeError";
  }
}

export interface ActiveLocalClaudeTurn {
  nativeId: string;
  sessionId: string;
  turnId: string;
  userId: string;
  hostId: string;
  startedAt: number;
  child: ChildProcessWithoutNullStreams;
  interrupted: boolean;
  turn: TranscriptTurn;
  model: string | null;
  usage: SessionUsage | null;
  terminate: () => void;
  release: () => void;
}

export interface PendingLocalClaudeSession {
  nativeId: string;
  userId: string;
  hostId: string;
  cwd: string;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
  createdAt: number;
  updatedAt: number;
  title: string;
}

export type ClaudeStreamListener = (event: string, data: unknown) => void;

export interface LocalClaudeResumeCommandSpec {
  command: string;
  args: string[];
  cwd: string | undefined;
  shell: boolean;
  env: NodeJS.ProcessEnv;
}

export interface BuildLocalClaudeResumeCommandOptions {
  hostConfig: HostConfig;
  sessionId?: string | null;
  newSession?: boolean;
  /** Resume the parent with Claude's native `--fork-session` flag. */
  forkSession?: boolean;
  /** When false, pass `--no-session-persistence` for an ephemeral side chat. */
  persistSession?: boolean;
  /** Use Claude Code's structured stream-json stdin protocol (required for images). */
  streamJsonInput?: boolean;
  cwd?: string | null;
  model?: string | null;
  effort?: string | null;
  permissionMode?: string | null;
  binaryOverride?: string | null;
}

export type LocalClaudeSpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    stdio: ["pipe", "pipe", "pipe"];
    windowsHide: boolean;
    shell?: boolean;
    detached?: boolean;
  },
) => ChildProcessWithoutNullStreams;

export interface SendLocalClaudeResumeOptions {
  userId: string;
  host: HostRow;
  sessionId?: string | null;
  newSession?: boolean;
  /** Treat `sessionId` as the parent and create a native Claude fork. */
  forkSession?: boolean;
  /** Omit Claude's transcript persistence when false. */
  persistSession?: boolean;
  cwd?: string | null;
  text: string;
  images?: readonly SessionImageAttachment[];
  model?: string | null;
  effort?: string | null;
  permissionMode?: string | null;
  paseoDir?: string;
  binaryOverride?: string | null;
  spawnFn?: LocalClaudeSpawnFn;
  killTreeFn?: (child: ChildProcessWithoutNullStreams, pid: number | undefined) => void;
  spawnGraceMs?: number;
  now?: number;
  signal?: AbortSignal;
}

export interface SendLocalClaudeResumeResult {
  ok: true;
  mode: "resume" | "create";
  sessionId: string;
  nativeId: string;
  turnId: string;
  pid: number | null;
}

export const activeLocalClaudeTurns = new Map<string, ActiveLocalClaudeTurn>();
export const pendingLocalClaudeSessions = new Map<string, PendingLocalClaudeSession>();
export const recentClaudeHubEndedAt = new Map<string, number>();
const streamListeners = new Map<string, Set<ClaudeStreamListener>>();

export function normalizeClaudeSessionId(raw: string): string | null {
  const stripped = raw.startsWith("claude:") ? raw.slice("claude:".length) : raw;
  const trimmed = stripped.trim();
  if (!trimmed || !isClaudeNativeId(trimmed)) return null;
  return trimmed;
}

export function isLocalClaudeResumeActive(rawSessionId: string): boolean {
  const id = normalizeClaudeSessionId(rawSessionId);
  return id ? activeLocalClaudeTurns.has(id) : false;
}

export function isWithinLocalClaudeHubGrace(rawSessionId: string, now = Date.now()): boolean {
  const id = normalizeClaudeSessionId(rawSessionId);
  if (!id) return false;
  const endedAt = recentClaudeHubEndedAt.get(id);
  if (endedAt === undefined) return false;
  if (now - endedAt < CLAUDE_HUB_GRACE_WINDOW_MS) return true;
  recentClaudeHubEndedAt.delete(id);
  return false;
}

export function getPendingLocalClaudeSession(rawSessionId: string): PendingLocalClaudeSession | null {
  const id = normalizeClaudeSessionId(rawSessionId);
  return id ? (pendingLocalClaudeSessions.get(id) ?? null) : null;
}

export function subscribeLocalClaudeStream(
  rawSessionId: string,
  listener: ClaudeStreamListener,
): () => void {
  const id = normalizeClaudeSessionId(rawSessionId);
  if (!id) return () => {};
  let set = streamListeners.get(id);
  if (!set) {
    set = new Set();
    streamListeners.set(id, set);
  }
  set.add(listener);
  return () => {
    const current = streamListeners.get(id);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) streamListeners.delete(id);
  };
}

export function emitClaudeStream(nativeId: string, event: string, data: unknown): void {
  const set = streamListeners.get(nativeId);
  if (!set) return;
  for (const listener of set) {
    try {
      listener(event, data);
    } catch {
      /* ignore listener errors */
    }
  }
}

export function mapGenericPermissionToClaudeMode(permission: string): string | null {
  if (permission === "readonly") return "plan";
  if (permission === "workspace") return "acceptEdits";
  if (permission === "full") return "bypassPermissions";
  if (permission === "default") return "default";
  return ALLOWED_CLAUDE_PERMISSION_MODES.has(permission) ? permission : null;
}

export function buildPendingClaudeSummary(pending: PendingLocalClaudeSession): ClaudeSessionSummary {
  const active = activeLocalClaudeTurns.get(pending.nativeId);
  return {
    id: `claude:${pending.nativeId}`,
    nativeId: pending.nativeId,
    provider: "claude-code",
    title: pending.title,
    cwd: pending.cwd,
    nativeProjectId: null,
    projectId: null,
    source: "claude-code",
    updatedAt: pending.updatedAt,
    createdAt: pending.createdAt,
    status: active ? "running" : "idle",
    model: active?.model ?? pending.model,
    reasoningEffort: pending.effort,
    preview: null,
    liveOwner: active ? "hub" : null,
    ownership: active ? "hub-owned" : "native-external",
    rolloutPath: null,
    lastTurnStatus: active?.turn.status ?? null,
  };
}

export function buildLocalClaudeResumeCommand(
  options: BuildLocalClaudeResumeCommandOptions,
): LocalClaudeResumeCommandSpec {
  const binary = (
    options.binaryOverride?.trim() ||
    resolveProviderBinary(options.hostConfig, "claude-code") ||
    ""
  ).trim();
  if (!binary) {
    throw new LocalClaudeResumeError(
      "Claude Code CLI was not found on this local host",
      409,
      "conflict",
    );
  }

  let rawId: string | null = null;
  if (options.sessionId !== undefined && options.sessionId !== null && String(options.sessionId).trim()) {
    rawId = normalizeClaudeSessionId(String(options.sessionId));
    if (!rawId) {
      throw new LocalClaudeResumeError("invalid Claude Code session id", 400, "validation_failed");
    }
  }

  const args: string[] = [];
  if (rawId && !options.newSession) {
    args.push("--resume", rawId);
    if (options.forkSession) args.push("--fork-session");
  }
  args.push("-p", "--output-format", "stream-json", "--include-partial-messages", "--verbose");
  if (options.streamJsonInput) args.push("--input-format", "stream-json");
  if (options.persistSession === false) args.push("--no-session-persistence");
  if (rawId && options.newSession) args.push("--session-id", rawId);

  const model = options.model?.trim();
  if (model) {
    if (!SAFE_MODEL_RE.test(model)) {
      throw new LocalClaudeResumeError("invalid Claude model", 400, "validation_failed");
    }
    args.push("--model", model);
  }
  const effort = options.effort?.trim().toLowerCase();
  if (effort) {
    if (!ALLOWED_CLAUDE_EFFORTS.has(effort)) {
      throw new LocalClaudeResumeError("invalid Claude effort", 400, "validation_failed");
    }
    args.push("--effort", effort);
  }
  const permissionMode = options.permissionMode?.trim();
  if (permissionMode) {
    if (!ALLOWED_CLAUDE_PERMISSION_MODES.has(permissionMode)) {
      throw new LocalClaudeResumeError("invalid Claude permissionMode", 400, "validation_failed");
    }
    args.push("--permission-mode", permissionMode);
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

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.hostConfig.claudeHome?.trim()) {
    env.CLAUDE_CONFIG_DIR = localClaudeHome(options.hostConfig.claudeHome.trim());
  }
  if (process.platform === "win32" && /\.(cmd|bat|ps1)$/i.test(binary)) {
    const unwrapped = prepareWindowsSpawn(binary, args);
    return {
      command: unwrapped.command,
      args: unwrapped.args,
      cwd,
      shell: unwrapped.shell,
      env,
    };
  }
  const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(binary);
  return { command: binary, args, cwd, shell, env };
}
