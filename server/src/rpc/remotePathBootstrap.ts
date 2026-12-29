import path from "node:path";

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
