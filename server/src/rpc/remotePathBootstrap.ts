import path from "node:path";
import { quote } from "./ssh.js";

/**
 * Standard POSIX user-space binary directories omitted by non-login SSH shells
 * (e.g. `~/.local/bin/codex`, npm-global, cargo, volta, and `/usr/local/bin`).
 */
export const REMOTE_BOOTSTRAP_PATH_ENTRIES: readonly string[] = [
  "$HOME/.local/bin",
  "$HOME/.codex/bin",
  "$HOME/.agy/bin",
  "$HOME/.claude/local",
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
  "$HOME/miniconda3/bin",
  "$HOME/anaconda3/bin",
  "$HOME/miniforge3/bin",
  "/opt/conda/bin",
];

const REMOTE_PATH_EXPR = `${REMOTE_BOOTSTRAP_PATH_ENTRIES.join(":")}:` + "${PATH:-/usr/bin:/bin}";

/**
 * Safely extract static proxy environment variables from common profile files
 * when unset in non-login SSH sessions, without executing interactive shells
 * or sourcing arbitrary shell code.
 */
const REMOTE_PROXY_BOOTSTRAP =
  `if [ -z "\${http_proxy:-}\${https_proxy:-}\${HTTP_PROXY:-}\${HTTPS_PROXY:-}\${all_proxy:-}\${ALL_PROXY:-}" ]; then ` +
  `_cr="$(printf '\\r' 2>/dev/null || true)"; _dq='"'; _sq="'"; ` +
  `for _sf in "$HOME/.profile" "$HOME/.bash_profile" "$HOME/.bashrc" /etc/environment; do ` +
  `[ -r "$_sf" ] || continue; ` +
  `while IFS= read -r _sl || [ -n "$_sl" ]; do ` +
  `_sl="\${_sl%"$_cr"}"; ` +
  `_sl="\${_sl#"\${_sl%%[![:space:]]*}"}"; ` +
  `case "$_sl" in "export "*|"export\t"*) _sl="\${_sl#export}"; _sl="\${_sl#"\${_sl%%[![:space:]]*}"}" ;; esac; ` +
  `case "$_sl" in http_proxy=*|https_proxy=*|all_proxy=*|no_proxy=*|HTTP_PROXY=*|HTTPS_PROXY=*|ALL_PROXY=*|NO_PROXY=*) ;; *) continue ;; esac; ` +
  `_sk="\${_sl%%=*}"; _sv="\${_sl#*=}"; _sv="\${_sv%%#*}"; ` +
  `_sv="\${_sv#"\${_sv%%[![:space:]]*}"}"; _sv="\${_sv%"\${_sv##*[![:space:]]}"}"; ` +
  `case "$_sv" in "$_dq"*"$_dq") _sv="\${_sv#"$_dq"}"; _sv="\${_sv%"$_dq"}" ;; "$_sq"*"$_sq") _sv="\${_sv#"$_sq"}"; _sv="\${_sv%"$_sq"}" ;; esac; ` +
  `case "$_sv" in ""|*\\;*|*\\\`*|*\\$*|*\\(*|*\\)*|*\\{*|*\\}*|*\\<*|*\\>*|*\\&*|*\\|*|*\\\\*) continue ;; esac; ` +
  `case "$_sk" in ` +
  `http_proxy) [ -z "\${http_proxy:-}" ] && http_proxy="$_sv" && export http_proxy ;; ` +
  `https_proxy) [ -z "\${https_proxy:-}" ] && https_proxy="$_sv" && export https_proxy ;; ` +
  `all_proxy) [ -z "\${all_proxy:-}" ] && all_proxy="$_sv" && export all_proxy ;; ` +
  `no_proxy) [ -z "\${no_proxy:-}" ] && no_proxy="$_sv" && export no_proxy ;; ` +
  `HTTP_PROXY) [ -z "\${HTTP_PROXY:-}" ] && HTTP_PROXY="$_sv" && export HTTP_PROXY ;; ` +
  `HTTPS_PROXY) [ -z "\${HTTPS_PROXY:-}" ] && HTTPS_PROXY="$_sv" && export HTTPS_PROXY ;; ` +
  `ALL_PROXY) [ -z "\${ALL_PROXY:-}" ] && ALL_PROXY="$_sv" && export ALL_PROXY ;; ` +
  `NO_PROXY) [ -z "\${NO_PROXY:-}" ] && NO_PROXY="$_sv" && export NO_PROXY ;; ` +
  `esac; ` +
  `done < "$_sf" 2>/dev/null || true; ` +
  `done 2>/dev/null || true; ` +
  `unset _cr _dq _sq _sf _sl _sk _sv 2>/dev/null || true; ` +
  `fi;`;

export const REMOTE_PATH_BOOTSTRAP_PREFIX =
  `PATH="${REMOTE_PATH_EXPR}"; export PATH; ` +
  `if [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true; fi; ` +
  REMOTE_PROXY_BOOTSTRAP;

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

/**
 * Enforce the finite-command deadline on the POSIX worker as well as the local
 * OpenSSH child. Disconnecting the local client is not enough to terminate a
 * command that detached itself from the SSH channel. `timeout` starts the
 * wrapped shell in a separate process group and sends KILL to the whole group.
 */
export function wrapRemoteDeadlineCommand(
  command: string,
  timeoutMs: number,
): string {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes("\u0000")) {
    throw new Error("remote shell command is empty or contains a null byte");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
    throw new RangeError("timeoutMs must be a non-negative safe integer");
  }
  const seconds = Math.max(0.001, timeoutMs / 1_000).toFixed(3);
  const setsidScript = [
    "exec 3<&0",
    `(${trimmed}) <&3 & child=$!`,
    "exec 3<&-",
    "(trap 'kill \"$sleeper\" 2>/dev/null; exit 0' TERM INT; " +
      `sleep ${seconds} & sleeper=$!; wait "$sleeper"; ` +
      "kill -KILL -- -$$ 2>/dev/null || kill -KILL $$ 2>/dev/null) " +
      "</dev/null >/dev/null 2>&1 & guard=$!",
    'wait "$child"; code=$?',
    'kill "$guard" 2>/dev/null || true',
    'wait "$guard" 2>/dev/null || true',
    'exit "$code"',
  ].join("; ");
  return (
    "if command -v timeout >/dev/null 2>&1; then " +
    `exec timeout -s KILL ${seconds}s sh -c ${quote(trimmed)}; ` +
    "elif command -v setsid >/dev/null 2>&1 && command -v sleep >/dev/null 2>&1; then " +
    `exec setsid sh -c ${quote(setsidScript)}; ` +
    "else printf '%s\\n' 'SOVREL_REMOTE_DEADLINE_UNAVAILABLE: timeout or setsid is required' >&2; exit 125; fi"
  );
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
