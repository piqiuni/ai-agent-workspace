import path from "node:path";

/**
 * Standard POSIX user-space binary directories omitted by non-login SSH shells
 * (e.g. `~/.local/bin/codex`, npm-global, cargo, volta, and `/usr/local/bin`).
 */
export const REMOTE_BOOTSTRAP_PATH_ENTRIES: readonly string[] = [
  "$HOME/.local/bin",
  "$HOME/.codex/bin",
  "$HOME/.npm-global/bin",
  "$HOME/.cargo/bin",
  "$HOME/.bun/bin",
  "$HOME/bin",
  "$HOME/.volta/bin",
  "$HOME/.yarn/bin",
  "$HOME/.local/share/pnpm",
  "/usr/local/bin",
  "/home/linuxbrew/.linuxbrew/bin",
  "/opt/homebrew/bin",
];

const REMOTE_PATH_EXPR = `${REMOTE_BOOTSTRAP_PATH_ENTRIES.join(":")}:` + "${PATH:-/usr/bin:/bin}";

export const REMOTE_PATH_BOOTSTRAP_PREFIX =
  `PATH="${REMOTE_PATH_EXPR}"; export PATH; ` +
  `if [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true; fi;`;

export function hasRemotePathBootstrap(command: string): boolean {
  return command.trimStart().startsWith(REMOTE_PATH_BOOTSTRAP_PREFIX);
}

/**
 * Safely prepend a POSIX non-login PATH & silent nvm bootstrap prefix to a
 * remote SSH command string. Idempotent when invoked more than once.
 */
export function wrapRemoteShellCommand(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new Error("remote shell command cannot be empty");
  }
  if (trimmed.includes("\u0000")) {
    throw new Error("remote shell command contains invalid null byte");
  }
  if (hasRemotePathBootstrap(trimmed)) {
    return command;
  }
  return `${REMOTE_PATH_BOOTSTRAP_PREFIX} ${trimmed}`;
}

export function isSshCommandExecutable(command: string): boolean {
  const base = path.basename(command.trim()).toLowerCase();
  return base === "ssh" || base === "ssh.exe";
}

/**
 * Ensure SSH `StdioTransport` invocations wrap the remote command after
 * `-- <target>` with `wrapRemoteShellCommand`.
 */
export function wrapSshRemoteCommandArgs(
  command: string,
  args: readonly string[],
): string[] {
  if (!isSshCommandExecutable(command)) return [...args];
  const sepIndex = args.indexOf("--");
  if (sepIndex < 0 || args.length <= sepIndex + 2) {
    return [...args];
  }
  const head = args.slice(0, sepIndex + 2);
  const remoteTail = args.slice(sepIndex + 2).join(" ");
  return [...head, wrapRemoteShellCommand(remoteTail)];
}
