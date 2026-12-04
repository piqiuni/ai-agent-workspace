import {
  ClaudeTranscriptError,
  isClaudeNativeId,
  readClaudeTranscript,
} from "../../claude.js";
import { authorizedTerminalCwd } from "../../codexTerminal.js";
import type { HostRow } from "../../db.js";
import { env } from "../../env.js";
import { ensureHostEnabled } from "../../hostDisabled.js";
import { WorkspaceScopeError } from "../../hostPathScope.js";
import { claudeConfigDir } from "./env.js";
import {
  CLAUDE_SESSION_PREFIX,
  ClaudeTerminalError,
  type ClaudeTerminalLaunch,
  type ClaudeTerminalPreparationRuntime,
} from "./types.js";

/**
 * Every precondition for a Claude PTY, kept separate from the spawn so tests
 * can prove an invalid identity, cwd, or binary never reaches `pty.spawn`.
 */
export async function prepareClaudeTerminalLaunch(
  host: HostRow,
  userId: string,
  sessionId: string,
  runtime: ClaudeTerminalPreparationRuntime = {},
): Promise<ClaudeTerminalLaunch> {
  ensureHostEnabled(host.config);
  if (host.config.kind !== "local" && host.config.kind !== "ssh") {
    throw new ClaudeTerminalError(
      "Claude Code terminal is available only on local and SSH hosts",
      409,
      "conflict",
    );
  }
  if (!sessionId.startsWith(CLAUDE_SESSION_PREFIX)) {
    throw new ClaudeTerminalError("session is not a Claude Code session", 400, "validation_failed");
  }
  const nativeId = sessionId.slice(CLAUDE_SESSION_PREFIX.length);
  if (!isClaudeNativeId(nativeId)) {
    throw new ClaudeTerminalError("Claude Code session ID is invalid", 400, "validation_failed");
  }

  // A Gateway-local executable path cannot be executed on an SSH Host. Remote
  // Claude therefore requires an explicit Host value, never the env fallback.
  const binary = String(
    host.config.kind === "ssh"
      ? host.config.claudeBin || ""
      : host.config.claudeBin || env.claudeBin || "",
  ).trim();
  if (!binary) {
    throw new ClaudeTerminalError(
      host.config.kind === "ssh"
        ? "claudeBin is not configured for this SSH Host"
        : "claudeBin is not configured for this Host",
      409,
      "conflict",
    );
  }

  const configuredHome = String(host.config.claudeHome ?? "").trim();
  if (
    host.config.kind === "ssh" &&
    configuredHome &&
    !configuredHome.startsWith("/") &&
    configuredHome !== "~" &&
    !configuredHome.startsWith("~/")
  ) {
    throw new ClaudeTerminalError(
      "Claude data home must be absolute or start with ~ on an SSH Host",
      400,
      "validation_failed",
    );
  }

  let transcript;
  try {
    transcript = await (runtime.readTranscript ?? readClaudeTranscript)(
      host.config,
      nativeId,
      { turns: 1 },
    );
  } catch (error) {
    if (error instanceof ClaudeTranscriptError) {
      throw new ClaudeTerminalError(error.message, error.status, error.code);
    }
    throw new ClaudeTerminalError(
      "could not read Claude Code session metadata",
      502,
      "upstream_failed",
    );
  }

  const providerCwd = transcript.session.cwd;
  if (!providerCwd) {
    throw new ClaudeTerminalError(
      "Claude Code session has no workspace directory",
      409,
      "path_unverified",
    );
  }
  let cwd: string;
  try {
    cwd = await (runtime.authorizeCwd ?? authorizedTerminalCwd)(userId, host, providerCwd);
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      throw new ClaudeTerminalError(error.message, error.status, error.code);
    }
    throw error;
  }

  return {
    nativeId,
    cwd,
    binary,
    configDir:
      host.config.kind === "ssh"
        ? configuredHome
        : claudeConfigDir(host.config.claudeHome || "~/.claude"),
  };
}
