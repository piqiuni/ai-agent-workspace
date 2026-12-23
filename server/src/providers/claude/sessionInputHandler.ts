import { getUserClaudeResumeMode } from "../../db.js";
import { captureTurnCheckpointSafe, checkpointLabelFromText } from "../../git/checkpoints.js";
import type {
  ClaudeSessionInputContext,
  ClaudeSessionInputHandler,
} from "../../mobile/composer/sessionInputTypes.js";
import {
  getPendingLocalClaudeSession,
  interruptLocalClaudeResume,
  LocalClaudeResumeError,
  mapGenericPermissionToClaudeMode,
  sendLocalClaudeResumeMessage,
} from "./localResume.js";

export interface LocalClaudeSessionInputHandlerDeps {
  readonly sendMessage?: typeof sendLocalClaudeResumeMessage;
  readonly interrupt?: typeof interruptLocalClaudeResume;
  readonly resumeMode?: typeof getUserClaudeResumeMode;
}

function assertTurnResumeAvailable(
  context: ClaudeSessionInputContext,
  resumeMode: typeof getUserClaudeResumeMode,
): void {
  if (context.host.config.kind !== "local") {
    throw new LocalClaudeResumeError(
      "Direct Claude Code turn-resume is only available on local hosts",
      409,
      "conflict",
    );
  }
  if (resumeMode(context.userId) === "pty-only") {
    throw new LocalClaudeResumeError(
      "Claude Code is configured in pty-only mode; use the native terminal or switch claude_resume_mode to turn-resume",
      409,
      "conflict",
    );
  }
}

function permissionModeFromBody(body: Record<string, unknown>): string | null {
  if (typeof body.permissionMode === "string") return body.permissionMode;
  if (typeof body.mode === "string") return body.mode;
  if (typeof body.permission === "string") {
    return mapGenericPermissionToClaudeMode(body.permission);
  }
  return null;
}

export function createLocalClaudeSessionInputHandler(
  deps: LocalClaudeSessionInputHandlerDeps = {},
): ClaudeSessionInputHandler {
  const sendMessage = deps.sendMessage ?? sendLocalClaudeResumeMessage;
  const interrupt = deps.interrupt ?? interruptLocalClaudeResume;
  const resumeMode = deps.resumeMode ?? getUserClaudeResumeMode;
  return {
    async sendMessage(context) {
      assertTurnResumeAvailable(context, resumeMode);
      const body = context.body;
      const text = String(body.text ?? body.prompt ?? "");
      const cwd =
        typeof body.cwd === "string"
          ? body.cwd
          : getPendingLocalClaudeSession(context.sessionId)?.cwd ?? null;
      captureTurnCheckpointSafe({
        cwd,
        sessionId: context.sessionId,
        label: checkpointLabelFromText(text),
      });
      const result = await sendMessage({
        userId: context.userId,
        host: context.host,
        sessionId: context.sessionId,
        text,
        images: context.images,
        cwd,
        model: typeof body.model === "string" ? body.model : null,
        effort:
          typeof body.effort === "string"
            ? body.effort
            : typeof body.reasoningEffort === "string"
              ? body.reasoningEffort
              : null,
        permissionMode: permissionModeFromBody(body),
        signal: context.signal,
      });
      return result as unknown as Record<string, unknown>;
    },
    async interrupt(context) {
      assertTurnResumeAvailable(context, resumeMode);
      return interrupt(context.sessionId) as Record<string, unknown>;
    },
  };
}
