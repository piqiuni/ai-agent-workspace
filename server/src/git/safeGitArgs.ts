/**
 * Centralized Git CLI safety and ref-disambiguation helpers.
 *
 * Enforces safe per-invocation config flags to prevent untrusted repository
 * config from executing fsmonitor hooks, traversing implicit bare repos,
 * altering diff path/blank-line semantics, or running textconv/ext-diff drivers.
 */

export const SAFE_GIT_CONFIG_ENTRIES = [
  ["core.fsmonitor", "false"],
  ["safe.bareRepository", "explicit"],
  ["diff.relative", "false"],
  ["diff.suppressBlankEmpty", "false"],
  ["diff.textconv", "false"],
] as const;

export const SAFE_GIT_CONFIG_ARGS: readonly string[] = SAFE_GIT_CONFIG_ENTRIES.flatMap(
  ([key, value]) => ["-c", `${key}=${value}`],
);

const PROTECTED_CONFIG_KEYS = new Set<string>(
  SAFE_GIT_CONFIG_ENTRIES.map(([key]) => key.toLowerCase()),
);

const TEXTCONV_SUBCOMMANDS = new Set(["diff", "diff-tree", "show", "log"]);
const COMMIT_OID_RE = /^[0-9a-f]{40,64}$/i;
const SHELL_META_RE = /[`$|&;<>()'"]/;
const CONTROL_OR_BIDI_RE = /[\u0000-\u0020\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
const GIT_FORBIDDEN_REF_CHARS_RE = /[~^:?*[\]\\]/;

export const BASE_BRANCH_CANDIDATES: ReadonlyArray<{ label: string; ref: string }> = [
  { label: "main", ref: "refs/heads/main" },
  { label: "master", ref: "refs/heads/master" },
  { label: "origin/main", ref: "refs/remotes/origin/main" },
  { label: "origin/master", ref: "refs/remotes/origin/master" },
];

export interface BuildSafeGitArgsOptions {
  cwd?: string;
  disableTextconv?: boolean;
}

function configKeyOf(spec: string): string {
  const eq = spec.indexOf("=");
  return (eq >= 0 ? spec.slice(0, eq) : spec).trim().toLowerCase();
}

/**
 * Wrap Git subcommand arguments with mandatory `-c` safety overrides and
 * `--no-textconv` / `--no-ext-diff` for diff-family subcommands.
 *
 * Caller-supplied `-c` overrides for protected keys are stripped so untrusted
 * config can never re-enable fsmonitor, bare-repo traversal, or textconv.
 */
export function buildSafeGitArgs(
  args: readonly string[],
  options: BuildSafeGitArgsOptions = {},
): string[] {
  const preservedPrefix: string[] = [];
  let cursor = 0;
  let explicitCwd = options.cwd;

  while (cursor < args.length) {
    const token = args[cursor]!;
    if (token === "-c" && cursor + 1 < args.length) {
      const spec = args[cursor + 1]!;
      if (!PROTECTED_CONFIG_KEYS.has(configKeyOf(spec))) {
        preservedPrefix.push("-c", spec);
      }
      cursor += 2;
      continue;
    }
    if (token === "-C" && cursor + 1 < args.length) {
      if (explicitCwd === undefined) explicitCwd = args[cursor + 1]!;
      cursor += 2;
      continue;
    }
    break;
  }

  const subArgs = args.slice(cursor);
  const subcommand = subArgs[0] ?? "";
  let hardenedSubArgs = subArgs;

  if (options.disableTextconv !== false && TEXTCONV_SUBCOMMANDS.has(subcommand)) {
    const separatorIdx = subArgs.indexOf("--");
    const flagSliceEnd = separatorIdx >= 0 ? separatorIdx : subArgs.length;
    const flagSlice = subArgs.slice(1, flagSliceEnd);
    const extraFlags: string[] = [];
    if (!flagSlice.includes("--no-textconv")) extraFlags.push("--no-textconv");
    if (!flagSlice.includes("--no-ext-diff")) extraFlags.push("--no-ext-diff");
    if (extraFlags.length > 0) {
      hardenedSubArgs = [subcommand, ...extraFlags, ...subArgs.slice(1)];
    }
  }

  const out: string[] = [];
  if (explicitCwd !== undefined) {
    out.push("-C", explicitCwd);
  }
  out.push(...preservedPrefix, ...SAFE_GIT_CONFIG_ARGS, ...hardenedSubArgs);
  return out;
}

/**
 * Qualify a branch name as `refs/heads/<branch>` so same-named tags never shadow it.
 */
export function toBranchRef(branch: string): string {
  const trimmed = branch.trim();
  return trimmed.startsWith("refs/heads/") ? trimmed : `refs/heads/${trimmed}`;
}

/**
 * Extract the short branch name from `git rev-parse --symbolic-full-name HEAD`.
 * Unlike `--abbrev-ref HEAD`, `--symbolic-full-name HEAD` never returns
 * `heads/<branch>` when a same-named tag shadows the branch.
 * Returns `null` when HEAD is detached (`"HEAD"`) or empty.
 */
export function parseSymbolicHeadBranch(stdout: string): string | null {
  const full = stdout.trim();
  if (!full || full === "HEAD" || !full.startsWith("refs/heads/")) return null;
  const branch = full.slice("refs/heads/".length);
  return branch || null;
}

/**
 * Build ordered candidate refs for a base branch/ref name, always checking
 * local branches before remotes and tags so tags never shadow branches.
 */
export function disambiguateBaseRefCandidates(ref: string): string[] {
  const trimmed = ref.trim();
  if (!trimmed) return [];
  if (trimmed === "HEAD" || trimmed.startsWith("refs/") || COMMIT_OID_RE.test(trimmed)) {
    return [trimmed];
  }
  return [`refs/heads/${trimmed}`, `refs/remotes/${trimmed}`, `refs/tags/${trimmed}`];
}

/**
 * Validate a Git branch/ref name according to `git-check-ref-format(1)` plus
 * CLI option-injection and control/shell-metacharacter guards.
 *
 * Allows legal characters previously rejected by ASCII-only regexes, including
 * `#`, `+`, `@` (when not standalone `@` or `@{`), and non-ASCII UTF-8 letters.
 * Rejects `~`, `^`, `:`, `?`, `*`, `[`, `\` because Git itself forbids them in ref names.
 */
export function isValidGitBranchName(raw: string, maxLen = 120): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return false;
  if (trimmed === "@") return false;
  if (CONTROL_OR_BIDI_RE.test(trimmed)) return false;
  if (GIT_FORBIDDEN_REF_CHARS_RE.test(trimmed)) return false;
  if (SHELL_META_RE.test(trimmed)) return false;
  if (
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{")
  ) {
    return false;
  }
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (
      !segment ||
      segment.startsWith(".") ||
      segment.endsWith(".") ||
      segment.endsWith(".lock")
    ) {
      return false;
    }
  }
  return true;
}
