import os from "node:os";
import path from "node:path";
import type { IPty } from "node-pty";
import { quote } from "../../rpc/ssh.js";
import {
  MAX_INPUT_BYTES,
  MAX_PENDING_INPUT_BYTES,
  type ClaudeTerminalInputReceipt,
} from "./types.js";

/**
 * Apply one WebSocket frame to the Claude PTY. Returns `null` for frames that
 * are not terminal input so the caller keeps ownership of resize/unknown
 * frames. A successful receipt means the bytes were handed to `IPty.write`,
 * never that Claude parsed them or completed a turn.
 */
export function writeClaudeTerminalInput(
  target: { process: Pick<IPty, "write"> | null; pendingInputBytes: number },
  message: Record<string, unknown>,
): ClaudeTerminalInputReceipt | null {
  if (message.type !== "input") return null;
  const id = String(message.id ?? "");
  const data = String(message.data ?? "");
  if (!id || id.length > 100 || Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
    return { type: "input-error", id, error: "terminal input frame is invalid or too large" };
  }
  const bytes = Buffer.byteLength(data, "utf8");
  if (target.pendingInputBytes + bytes > MAX_PENDING_INPUT_BYTES) {
    return { type: "input-error", id, error: "terminal input backlog is full" };
  }
  target.pendingInputBytes += bytes;
  try {
    if (!target.process) throw new Error("Claude terminal process is not running");
    target.process.write(data);
    return { type: "input-ack", id };
  } catch (error) {
    return {
      type: "input-error",
      id,
      error: error instanceof Error ? error.message : "Claude terminal input failed",
    };
  } finally {
    target.pendingInputBytes = Math.max(0, target.pendingInputBytes - bytes);
  }
}

export function claudeConfigDir(home: string): string {
  const expanded = home === "~" || home.startsWith("~/")
    ? path.join(os.homedir(), home === "~" ? "" : home.slice(2))
    : home;
  return path.basename(expanded).toLowerCase() === "projects"
    ? path.dirname(expanded)
    : expanded;
}

export function claudeChildEnvironment(
  source: NodeJS.ProcessEnv = process.env,
  configDir = "",
): Record<string, string> {
  const blocked = /(?:PASSWORD|SECRET|TOKEN|API[_-]?KEY|PRIVATE[_-]?KEY|AUTH)/i;
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== "string" || blocked.test(key) || key.startsWith("CODEX_HUB_")) continue;
    childEnv[key] = value;
  }
  childEnv.TERM = "xterm-256color";
  if (configDir) childEnv.CLAUDE_CONFIG_DIR = configDir;
  return childEnv;
}

/**
 * The Gateway's ssh client needs a usable PATH, terminal-ish locals and the
 * agent socket, plus proxy settings its configured ProxyCommand may consult.
 * Everything else - Hub credentials, provider API keys, unrelated secrets -
 * stays out of the child process.
 */
const SSH_ENV_ALLOWLIST = [
  "PATH",
  // Windows spells PATH as Path and OpenSSH reads its system config from
  // ProgramData; without it ssh.exe exits 255 before printing a diagnostic.
  "Path",
  "HOME",
  "USERPROFILE",
  "ProgramData",
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "SystemDrive",
  "ComSpec",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "SSH_ASKPASS",
  "DISPLAY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

export function sshChildEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const key of SSH_ENV_ALLOWLIST) {
    const value = source[key];
    if (typeof value === "string") childEnv[key] = value;
  }
  return childEnv;
}

export function remoteConfigDirExport(dir: string): string {
  if (dir === "~") return 'export CLAUDE_CONFIG_DIR="$HOME"';
  if (dir.startsWith("~/")) {
    return `export CLAUDE_CONFIG_DIR="$HOME"${quote(dir.slice(1))}`;
  }
  return `export CLAUDE_CONFIG_DIR=${quote(dir)}`;
}
