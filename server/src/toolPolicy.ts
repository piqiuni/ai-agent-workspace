import crypto from "node:crypto";
import { getUserSetting, setUserSetting } from "./db.js";

export const TOOL_PREAPPROVAL_POLICY_KEY = "tool_preapproval_policy_v1";
export const HOST_METADATA_INSTRUCTIONS_KEY = "host_metadata_instructions_v1";

const MAX_RULES = 100;
const MAX_PATTERN_CHARS = 160;
const MAX_LABEL_CHARS = 120;
const MAX_HOST_ID_CHARS = 128;
const MAX_FORMAT_CHARS = 240;
const MAX_PR_FORMAT_CHARS = 480;
const MAX_EXTRA_CHARS = 1_000;
const MAX_HOSTS_WITH_INSTRUCTIONS = 64;

export interface ToolPreapprovalRule {
  id: string;
  /** Host ID or `"*"` for all hosts owned by the user. */
  hostId: string;
  /** Exact tool name or single trailing wildcard prefix (e.g. `read_*`). */
  toolPattern: string;
  /** Optional narrow command prefix/exact pattern for shell tools. */
  commandPattern: string | null;
  label: string | null;
  enabled: boolean;
  createdAt: number;
}

export interface ToolPreapprovalPolicy {
  rules: ToolPreapprovalRule[];
  updatedAt: number;
}

export type ToolPreapprovalDecision =
  | "preapproved"
  | "require_approval"
  | "blocked_boundary";

export interface ToolPreapprovalEvaluation {
  allowed: boolean;
  decision: ToolPreapprovalDecision;
  matchedRuleId: string | null;
  reason: string;
}

export interface HostMetadataInstructions {
  hostId: string;
  language: string | null;
  tone: string | null;
  titleFormat: string | null;
  branchFormat: string | null;
  commitFormat: string | null;
  prSummaryFormat: string | null;
  extraInstructions: string | null;
  updatedAt: number;
}

export interface ProtectedOperationDescriptor {
  id: string;
  summary: string;
}

export const PROTECTED_BOUNDARY_OPERATIONS: readonly ProtectedOperationDescriptor[] = [
  { id: "git_merge_push_delete", summary: "Git merge, push, rebase, cherry-pick, reset --hard, clean -f, branch/tag/worktree delete (ADR 0019)" },
  { id: "github_mutation", summary: "gh pr merge/close, gh issue close, gh repo delete" },
  { id: "destructive_fs", summary: "Recursive deletion or raw disk writes (rm -rf, rmdir /s, del /s, Remove-Item -Recurse, mkfs, dd)" },
  { id: "shell_chaining", summary: "Chained shell operators, subshells, redirection, or multiline scripts" },
  { id: "broad_wildcard", summary: "Unrestricted wildcard tool or shell rules without a narrow command prefix" },
];

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "sh",
  "shell",
  "pwsh",
  "powershell",
  "cmd",
  "run_command",
  "commandexecution",
  "execute_command",
  "exec",
  "terminal",
]);

const PROTECTED_TOOL_NAME_RE =
  /(?:^|[_.:-])(git_?merge|git_?push|git_?delete|git_?rebase|git_?reset|git_?clean|merge_?branch|push_?branch|delete_?branch|delete_?workspace|delete_?repo|pr_?merge|worker_?apply|auto_?merge|apply_?to_?source|force_?push)(?:$|[_.:-])/i;

const SHELL_CHAIN_OR_SUBST_RE = /&&|\|\||[;|`]|\$\(|<\(|>\(|[\r\n]|(?:^|[^\\])>/;

const DESTRUCTIVE_FS_RE =
  /(?:^|\s)(?:rm\s+-[a-z]*[rR][a-z]*f|rm\s+-[a-z]*f[a-z]*[rR]|rm\s+--recursive|rmdir\s+\/s|del\s+\/s|remove-item\b[^\r\n]*-recurse|mkfs(?:\.[a-z0-9]+)?\b|dd\s+if=|format\s+[a-z]:)/i;

const GH_PROTECTED_RE =
  /(?:^|\s)gh\s+(?:pr\s+(?:merge|close)|issue\s+close|repo\s+(?:delete|archive)|release\s+delete)\b/i;

const PROTECTED_GIT_SUBCOMMANDS = new Set([
  "merge",
  "push",
  "rebase",
  "cherry-pick",
  "am",
]);

function stripControl(value: string, allowNewlines = false): string {
  return allowNewlines
    ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    : value.replace(/[\u0000-\u001f\u007f]/g, "");
}

function cleanOptionalText(
  value: unknown,
  maxChars: number,
  allowNewlines = false,
): string | null {
  if (typeof value !== "string") return null;
  const cleaned = stripControl(value, allowNewlines).trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxChars);
}

function tokenizeSimple(command: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command)) !== null) {
    out.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return out;
}

function isProtectedGitInvocation(command: string): string | null {
  const tokens = tokenizeSimple(command);
  if (tokens.length === 0) return null;

  // Walk past env assignments (KEY=VAL) and executable basename
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i += 1;
  const exe = (tokens[i] ?? "").split(/[\\/]/).pop()?.toLowerCase().replace(/\.exe$/, "") ?? "";
  if (exe !== "git") return null;
  i += 1;

  // Block git config/exec override flags that enable arbitrary command execution
  // even under a broad rule such as `git *`.
  const blockedGlobalFlags = [
    "--config-env",
    "--exec-path",
    "--ext-diff",
    "--upload-pack",
    "--receive-pack",
    "--git-dir",
    "--work-tree",
    "--alias",
    "--pager",
    "--paginate",
  ];
  const takesSafeArg = new Set(["-C", "--namespace", "--super-prefix"]);
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === "--") {
      i += 1;
      break;
    }
    if (tok === "-c" || (tok.startsWith("-c") && tok.length > 2 && !tok.startsWith("--"))) {
      return "git -c config override is a protected boundary operation";
    }
    const matchedBlocked = blockedGlobalFlags.find(
      (flag) => tok === flag || tok.startsWith(`${flag}=`),
    );
    if (matchedBlocked) {
      return `git ${matchedBlocked} is a protected boundary operation`;
    }
    if (takesSafeArg.has(tok)) {
      i += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }

  const sub = (tokens[i] ?? "").toLowerCase();
  if (!sub) return null;
  const rest = tokens.slice(i + 1);
  if (
    rest.some(
      (t) =>
        t === "--ext-diff" ||
        t.startsWith("--ext-diff=") ||
        t === "--upload-pack" ||
        t.startsWith("--upload-pack=") ||
        t === "--receive-pack" ||
        t.startsWith("--receive-pack=") ||
        t === "--exec-path" ||
        t.startsWith("--exec-path=") ||
        t === "--config-env" ||
        t.startsWith("--config-env="),
    )
  ) {
    return "git exec/config override flag is a protected boundary operation";
  }
  if (PROTECTED_GIT_SUBCOMMANDS.has(sub)) {
    return `git ${sub} is a protected ADR 0019 boundary operation`;
  }
  if (sub === "reset" && rest.some((t) => t === "--hard" || t === "--merge")) {
    return "git reset --hard/--merge is a protected boundary operation";
  }
  if (sub === "clean" && rest.some((t) => /^-[a-z]*f/i.test(t) || t === "--force")) {
    return "git clean -f is a protected boundary operation";
  }
  if (sub === "branch" && rest.some((t) => t === "-D" || t === "-d" || t === "--delete")) {
    return "git branch delete is a protected boundary operation";
  }
  if (sub === "tag" && rest.some((t) => t === "-d" || t === "--delete")) {
    return "git tag delete is a protected boundary operation";
  }
  if (sub === "worktree" && rest[0]?.toLowerCase() === "remove") {
    return "git worktree remove is a protected boundary operation";
  }
  if (sub === "checkout" && rest.some((t) => t === "--" || t === "-f" || t === "--force")) {
    return "git checkout discard/force is a protected boundary operation";
  }
  if (sub === "restore") {
    return "git restore is a protected boundary operation";
  }
  return null;
}

/**
 * Returns a denial reason when a tool call or command crosses non-overridable
 * owner / ADR 0019 boundaries (git merge/push/delete, destructive FS, etc.).
 */
export function isProtectedBoundaryOperation(
  toolName: string,
  command?: string | null,
): string | null {
  const normalizedTool = toolName.trim().toLowerCase();
  if (PROTECTED_TOOL_NAME_RE.test(normalizedTool)) {
    return `tool '${toolName}' crosses a protected ADR 0019 boundary`;
  }
  const cmd = typeof command === "string" ? command.trim() : "";
  if (!cmd) return null;

  if (DESTRUCTIVE_FS_RE.test(cmd)) {
    return "destructive filesystem command is forbidden from preapproval";
  }
  if (GH_PROTECTED_RE.test(cmd)) {
    return "GitHub merge/close/delete operation requires explicit manual approval";
  }
  // Check each segment if chained so "git status && git push" is explicitly flagged as blocked.
  const segments = cmd.split(/&&|\|\||[;|]/);
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const gitBlock = isProtectedGitInvocation(trimmed);
    if (gitBlock) return gitBlock;
    if (DESTRUCTIVE_FS_RE.test(trimmed)) {
      return "destructive filesystem command is forbidden from preapproval";
    }
    if (GH_PROTECTED_RE.test(trimmed)) {
      return "GitHub merge/close/delete operation requires explicit manual approval";
    }
  }
  return null;
}

export class ToolPolicyValidationError extends Error {
  constructor(
    readonly code: "validation_failed" | "policy_boundary_blocked",
    message: string,
  ) {
    super(message);
    this.name = "ToolPolicyValidationError";
  }
}

export function isShellToolName(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase().replace(/[\s-]+/g, "");
  return SHELL_TOOL_NAMES.has(norm);
}

function isValidPattern(pattern: string): boolean {
  if (!pattern || pattern.length > MAX_PATTERN_CHARS) return false;
  if (pattern === "*" || pattern === "**" || pattern === ".*") return false;
  // Allow exact tokens or a single trailing wildcard prefix (length >= 2 before '*').
  const starIdx = pattern.indexOf("*");
  if (starIdx === -1) return true;
  if (starIdx !== pattern.length - 1) return false;
  return pattern.slice(0, starIdx).trim().length >= 2;
}

export function validateToolPreapprovalRule(raw: unknown): ToolPreapprovalRule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ToolPolicyValidationError("validation_failed", "rule must be an object");
  }
  const rec = raw as Record<string, unknown>;
  const hostId = cleanOptionalText(rec.hostId, MAX_HOST_ID_CHARS) ?? "*";
  const toolPattern = cleanOptionalText(rec.toolPattern, MAX_PATTERN_CHARS);
  if (!toolPattern || !isValidPattern(toolPattern)) {
    throw new ToolPolicyValidationError(
      "validation_failed",
      "toolPattern must be an exact tool name or a specific trailing wildcard prefix (e.g. read_*)",
    );
  }
  const commandPattern = cleanOptionalText(rec.commandPattern, MAX_PATTERN_CHARS);
  if (isShellToolName(toolPattern.replace(/\*$/, "")) && !commandPattern) {
    throw new ToolPolicyValidationError(
      "policy_boundary_blocked",
      "shell tool preapproval requires a narrow commandPattern prefix",
    );
  }
  if (commandPattern) {
    if (!isValidPattern(commandPattern)) {
      throw new ToolPolicyValidationError(
        "validation_failed",
        "commandPattern cannot be a bare wildcard",
      );
    }
    if (SHELL_CHAIN_OR_SUBST_RE.test(commandPattern)) {
      throw new ToolPolicyValidationError(
        "policy_boundary_blocked",
        "commandPattern cannot include shell chaining or substitution",
      );
    }
  }
  const boundaryReason = isProtectedBoundaryOperation(
    toolPattern.replace(/\*$/, ""),
    commandPattern ? commandPattern.replace(/\*$/, "").trim() : null,
  );
  if (boundaryReason) {
    throw new ToolPolicyValidationError("policy_boundary_blocked", boundaryReason);
  }
  const id = cleanOptionalText(rec.id, 80) ?? crypto.randomUUID();
  const label = cleanOptionalText(rec.label, MAX_LABEL_CHARS);
  const enabled = rec.enabled !== false;
  const createdAt =
    typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) && rec.createdAt > 0
      ? Math.round(rec.createdAt)
      : Date.now();
  return { id, hostId, toolPattern, commandPattern, label, enabled, createdAt };
}

function matchesPattern(pattern: string, value: string): boolean {
  const pat = pattern.trim().toLowerCase();
  const target = value.trim().toLowerCase();
  if (!pat || !target) return false;
  if (pat.endsWith("*")) {
    const prefix = pat.slice(0, -1);
    return prefix.length >= 2 && target.startsWith(prefix);
  }
  return target === pat;
}

function matchesCommandPattern(pattern: string, command: string): boolean {
  const pat = pattern.trim().toLowerCase();
  const target = command.trim().toLowerCase();
  if (!pat || !target) return false;
  if (pat.endsWith("*")) {
    const prefix = pat.slice(0, -1).trimEnd();
    if (prefix.length < 2) return false;
    return target === prefix || target.startsWith(`${prefix} `) || (pat.endsWith(" *") && target.startsWith(`${prefix} `));
  }
  return target === pat;
}

/**
 * Evaluates whether a tool call matches a preapproval rule while strictly
 * refusing to bypass owner / ADR 0019 boundaries or chained shell commands.
 */
export function evaluateToolPreapproval(
  policy: ToolPreapprovalPolicy,
  input: { hostId: string; toolName: string; command?: string | null },
): ToolPreapprovalEvaluation {
  const toolName = String(input.toolName ?? "").trim();
  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (!toolName) {
    return {
      allowed: false,
      decision: "require_approval",
      matchedRuleId: null,
      reason: "tool name is empty",
    };
  }

  const boundaryReason = isProtectedBoundaryOperation(toolName, command || null);
  if (boundaryReason) {
    return {
      allowed: false,
      decision: "blocked_boundary",
      matchedRuleId: null,
      reason: boundaryReason,
    };
  }

  if (command && SHELL_CHAIN_OR_SUBST_RE.test(command)) {
    return {
      allowed: false,
      decision: "require_approval",
      matchedRuleId: null,
      reason: "chained or substituted shell commands require explicit manual approval",
    };
  }

  for (const rule of policy.rules) {
    if (!rule.enabled) continue;
    if (rule.hostId !== "*" && rule.hostId !== input.hostId) continue;
    if (!isValidPattern(rule.toolPattern)) continue;
    if (!matchesPattern(rule.toolPattern, toolName)) continue;

    if (isShellToolName(toolName)) {
      if (!rule.commandPattern || !command) continue;
      if (!isValidPattern(rule.commandPattern)) continue;
      if (!matchesCommandPattern(rule.commandPattern, command)) continue;
      return {
        allowed: true,
        decision: "preapproved",
        matchedRuleId: rule.id,
        reason: rule.label ?? `matched rule ${rule.toolPattern} (${rule.commandPattern})`,
      };
    }

    if (rule.commandPattern && !matchesCommandPattern(rule.commandPattern, command)) {
      continue;
    }

    return {
      allowed: true,
      decision: "preapproved",
      matchedRuleId: rule.id,
      reason: rule.label ?? `matched rule ${rule.toolPattern}`,
    };
  }

  return {
    allowed: false,
    decision: "require_approval",
    matchedRuleId: null,
    reason: "no matching preapproval rule",
  };
}

export function getUserToolPreapprovalPolicy(userId: string): ToolPreapprovalPolicy {
  const raw = getUserSetting(userId, TOOL_PREAPPROVAL_POLICY_KEY);
  if (!raw) return { rules: [], updatedAt: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<ToolPreapprovalPolicy>;
    const rules: ToolPreapprovalRule[] = [];
    for (const candidate of Array.isArray(parsed?.rules) ? parsed.rules.slice(0, MAX_RULES) : []) {
      try {
        rules.push(validateToolPreapprovalRule(candidate));
      } catch {
        /* drop invalid/unsafe stored rule defensively */
      }
    }
    return {
      rules,
      updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return { rules: [], updatedAt: 0 };
  }
}

export function setUserToolPreapprovalPolicy(
  userId: string,
  rawRules: unknown,
): ToolPreapprovalPolicy {
  if (!Array.isArray(rawRules)) {
    throw new ToolPolicyValidationError("validation_failed", "rules must be an array");
  }
  if (rawRules.length > MAX_RULES) {
    throw new ToolPolicyValidationError(
      "validation_failed",
      `cannot store more than ${MAX_RULES} preapproval rules`,
    );
  }
  const rules = rawRules.map((entry) => validateToolPreapprovalRule(entry));
  const next: ToolPreapprovalPolicy = { rules, updatedAt: Date.now() };
  setUserSetting(userId, TOOL_PREAPPROVAL_POLICY_KEY, JSON.stringify(next));
  return next;
}

export function sanitizeHostMetadataInstructions(
  raw: unknown,
): HostMetadataInstructions {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ToolPolicyValidationError("validation_failed", "instructions must be an object");
  }
  const rec = raw as Record<string, unknown>;
  const hostId = cleanOptionalText(rec.hostId, MAX_HOST_ID_CHARS);
  if (!hostId) {
    throw new ToolPolicyValidationError("validation_failed", "hostId is required");
  }
  return {
    hostId,
    language: cleanOptionalText(rec.language, 32),
    tone: cleanOptionalText(rec.tone, 64),
    titleFormat: cleanOptionalText(rec.titleFormat, MAX_FORMAT_CHARS),
    branchFormat: cleanOptionalText(rec.branchFormat, MAX_FORMAT_CHARS),
    commitFormat: cleanOptionalText(rec.commitFormat, MAX_FORMAT_CHARS),
    prSummaryFormat: cleanOptionalText(rec.prSummaryFormat, MAX_PR_FORMAT_CHARS, true),
    extraInstructions: cleanOptionalText(rec.extraInstructions, MAX_EXTRA_CHARS, true),
    updatedAt: Date.now(),
  };
}

function readAllHostMetadataMap(userId: string): Record<string, HostMetadataInstructions> {
  const raw = getUserSetting(userId, HOST_METADATA_INSTRUCTIONS_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, HostMetadataInstructions> = {};
    for (const [hostId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      try {
        const sanitized = sanitizeHostMetadataInstructions({ ...(value as Record<string, unknown>), hostId });
        const rawUpdated = (value as Record<string, unknown>).updatedAt;
        if (typeof rawUpdated === "number" && Number.isFinite(rawUpdated)) {
          sanitized.updatedAt = rawUpdated;
        }
        out[sanitized.hostId] = sanitized;
      } catch {
        /* ignore malformed entry */
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function listHostMetadataInstructions(userId: string): HostMetadataInstructions[] {
  return Object.values(readAllHostMetadataMap(userId)).sort((a, b) =>
    a.hostId === "*" ? -1 : b.hostId === "*" ? 1 : a.hostId.localeCompare(b.hostId),
  );
}

export function setHostMetadataInstructions(
  userId: string,
  raw: unknown,
): HostMetadataInstructions {
  const next = sanitizeHostMetadataInstructions(raw);
  const map = readAllHostMetadataMap(userId);
  if (!Object.hasOwn(map, next.hostId) && Object.keys(map).length >= MAX_HOSTS_WITH_INSTRUCTIONS) {
    throw new ToolPolicyValidationError(
      "validation_failed",
      `cannot store metadata instructions for more than ${MAX_HOSTS_WITH_INSTRUCTIONS} hosts`,
    );
  }
  map[next.hostId] = next;
  setUserSetting(userId, HOST_METADATA_INSTRUCTIONS_KEY, JSON.stringify(map));
  return next;
}

export function deleteHostMetadataInstructions(userId: string, hostId: string): boolean {
  const cleaned = cleanOptionalText(hostId, MAX_HOST_ID_CHARS);
  if (!cleaned) return false;
  const map = readAllHostMetadataMap(userId);
  if (!Object.hasOwn(map, cleaned)) return false;
  delete map[cleaned];
  setUserSetting(userId, HOST_METADATA_INSTRUCTIONS_KEY, JSON.stringify(map));
  return true;
}

export function resolveHostMetadataInstructions(
  userId: string,
  hostId: string,
): HostMetadataInstructions | null {
  const map = readAllHostMetadataMap(userId);
  const globalEntry = map["*"] ?? null;
  const hostEntry = map[hostId] ?? null;
  if (!globalEntry && !hostEntry) return null;
  if (!globalEntry) return hostEntry;
  if (!hostEntry) return globalEntry;
  return {
    hostId,
    language: hostEntry.language ?? globalEntry.language,
    tone: hostEntry.tone ?? globalEntry.tone,
    titleFormat: hostEntry.titleFormat ?? globalEntry.titleFormat,
    branchFormat: hostEntry.branchFormat ?? globalEntry.branchFormat,
    commitFormat: hostEntry.commitFormat ?? globalEntry.commitFormat,
    prSummaryFormat: hostEntry.prSummaryFormat ?? globalEntry.prSummaryFormat,
    extraInstructions: hostEntry.extraInstructions ?? globalEntry.extraInstructions,
    updatedAt: Math.max(hostEntry.updatedAt, globalEntry.updatedAt),
  };
}

export type MetadataInstructionTarget = "title" | "branch" | "commit" | "pr_summary";

export function formatMetadataInstructionsHint(
  instructions: HostMetadataInstructions | null,
  target: MetadataInstructionTarget,
): string | null {
  if (!instructions) return null;
  const parts: string[] = [];
  if (instructions.language) parts.push(`Language: ${instructions.language}`);
  if (instructions.tone) parts.push(`Tone: ${instructions.tone}`);
  if (target === "title" && instructions.titleFormat) {
    parts.push(`Title format: ${instructions.titleFormat}`);
  } else if (target === "branch" && instructions.branchFormat) {
    parts.push(`Branch format: ${instructions.branchFormat}`);
  } else if (target === "commit" && instructions.commitFormat) {
    parts.push(`Commit format: ${instructions.commitFormat}`);
  } else if (target === "pr_summary" && instructions.prSummaryFormat) {
    parts.push(`PR summary format: ${instructions.prSummaryFormat}`);
  }
  if (instructions.extraInstructions) {
    parts.push(`Notes: ${instructions.extraInstructions}`);
  }
  return parts.length > 0 ? parts.join("\n") : null;
}
