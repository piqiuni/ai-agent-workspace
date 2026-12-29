import { McpSkillsError } from "../mcpSkills/fsFence.js";
import {
  extractDodChecklist,
  replaceDodSectionInBody,
  toggleDodCheckboxInBody,
} from "./frontmatter.js";
import {
  defaultGhRunner,
  probeGitHubCapabilities,
  redactGitHubOutput,
  type GhCommandRunner,
} from "./githubCapabilities.js";
import { buildPhaseSummaries, type ParsedRoadmapPhase } from "./roadmapParser.js";
import type {
  PhaseSummary,
  ProjectTrackerAdapter,
  WorkItem,
  WorkItemFilter,
  WorkItemInput,
  WorkItemPatch,
  WorkItemPriority,
  WorkItemStatus,
  WorkItemType,
} from "./types.js";

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ISSUE_REF_PATTERN = /^#?(\d+)$/;
const MAX_CACHE_ENTRIES = 64;
const DEFAULT_CACHE_TTL_MS = 30_000;

const ALLOWED_ISSUE_SUBCOMMANDS = new Set([
  "list",
  "view",
  "create",
  "edit",
  "comment",
  "close",
  "reopen",
]);
const ALLOWED_PROJECT_SUBCOMMANDS = new Set([
  "view",
  "item-list",
  "item-add",
  "item-edit",
  "field-list",
]);
const FORBIDDEN_FLAGS = new Set(["--hostname", "-h", "--editor", "--config", "-c", "--web", "-w"]);

export interface GitHubGhAdapterOptions {
  githubRepo: string;
  githubProjectNumber?: number | null;
  syncGitHubBoard?: boolean;
  runner?: GhCommandRunner;
  ttlMs?: number;
  now?: () => number;
}

interface RawGhIssue {
  number: number;
  title: string;
  body?: string | null;
  state?: string;
  url?: string;
  updatedAt?: string;
  labels?: Array<{ name?: string }>;
  milestone?: { title?: string; number?: number } | null;
}

interface RawGhMilestone {
  number: number;
  title: string;
}

export function validateGitHubRepo(repo: string): string {
  const clean = repo.trim();
  if (!REPO_PATTERN.test(clean) || clean.includes("..")) {
    throw new McpSkillsError(`Invalid GitHub repository slug: ${repo}`, 400, "validation_failed");
  }
  return clean;
}

export function assertAllowedGhArgs(args: readonly string[]): void {
  if (args.length === 0) {
    throw new McpSkillsError("Empty gh command arguments", 400, "validation_failed");
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const prev = i > 0 ? args[i - 1] : null;
    if (arg.includes("\0")) {
      throw new McpSkillsError("Illegal null byte in gh argument", 400, "validation_failed");
    }
    if (prev !== "--body" && (arg.includes("\r") || arg.includes("\n"))) {
      throw new McpSkillsError("Illegal control character in gh argument", 400, "validation_failed");
    }
    if (prev !== "--body" && prev !== "--title" && FORBIDDEN_FLAGS.has(arg)) {
      throw new McpSkillsError(`Forbidden gh flag: ${arg}`, 403, "forbidden");
    }
  }

  const head = args[0]!;
  if (head === "--version" && args.length === 1) return;
  if (head === "auth" && args[1] === "status" && args.length === 2) return;
  if (head === "issue" && args[1] && ALLOWED_ISSUE_SUBCOMMANDS.has(args[1])) return;
  if (head === "project" && args[1] && ALLOWED_PROJECT_SUBCOMMANDS.has(args[1])) return;
  if (head === "api" && args[1]) {
    const endpoint = args[1];
    if (
      /^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(milestones|issues|labels)(\?[A-Za-z0-9_=&%-]+)?$/.test(
        endpoint,
      )
    ) {
      return;
    }
  }

  throw new McpSkillsError(
    `Disallowed gh subcommand: ${args.slice(0, 2).join(" ")}`,
    403,
    "forbidden",
  );
}

function normalizeIssueNumber(ref: string): number {
  const match = ISSUE_REF_PATTERN.exec(ref.trim());
  if (!match) {
    throw new McpSkillsError(`Invalid GitHub issue reference: ${ref}`, 400, "validation_failed");
  }
  return Number.parseInt(match[1]!, 10);
}

function parseIssueLabels(
  labels: Array<{ name?: string }> | undefined,
  state: string | undefined,
): {
  type: WorkItemType;
  priority: WorkItemPriority;
  status: WorkItemStatus;
  names: string[];
} {
  const names = (labels ?? []).map((l) => l.name ?? "").filter(Boolean);
  let type: WorkItemType = "feature";
  let priority: WorkItemPriority = "p2";
  let status: WorkItemStatus = state?.toUpperCase() === "CLOSED" ? "done" : "backlog";

  for (const label of names) {
    const lower = label.toLowerCase();
    if (lower === "bug" || lower === "type:bug") type = "bug";
    else if (lower === "epic" || lower === "type:epic") type = "epic";
    else if (lower === "chore" || lower === "type:chore") type = "chore";
    else if (lower === "documentation" || lower === "doc" || lower === "type:doc") type = "doc";
    else if (lower === "p0" || lower === "priority:p0") priority = "p0";
    else if (lower === "p1" || lower === "priority:p1") priority = "p1";
    else if (lower === "p2" || lower === "priority:p2") priority = "p2";
    else if (lower === "p3" || lower === "priority:p3") priority = "p3";

    if (state?.toUpperCase() !== "CLOSED") {
      if (lower === "status:ready" || lower === "ready") status = "ready";
      else if (lower === "status:in_progress" || lower === "in-progress") status = "in_progress";
      else if (lower === "status:review" || lower === "in-review") status = "review";
      else if (lower === "status:blocked" || lower === "blocked") status = "blocked";
    }
  }

  return { type, priority, status, names };
}

function mapRawIssueToWorkItem(raw: RawGhIssue): WorkItem {
  const body = raw.body ?? "";
  const { type, priority, status, names } = parseIssueLabels(raw.labels, raw.state);
  const updatedMs = raw.updatedAt ? Date.parse(raw.updatedAt) : Date.now();
  const ref = `#${raw.number}`;

  return {
    id: String(raw.number),
    ref,
    title: raw.title,
    type,
    phase: raw.milestone?.title ?? null,
    status,
    priority,
    ownerFiles: extractOwnerFilesFromBody(body),
    dependsOn: [],
    parentRef: null,
    githubIssue: ref,
    dod: extractDodChecklist(body),
    body,
    externalUrl: raw.url ?? null,
    labels: names,
    updatedAt: Number.isFinite(updatedMs) ? updatedMs : Date.now(),
  };
}

function extractOwnerFilesFromBody(body: string): string[] {
  const sectionMatch = /##\s*Owner Files\s*\r?\n([\s\S]*?)(?:\r?\n##\s|$)/i.exec(body);
  if (!sectionMatch?.[1]) return [];
  const files: string[] = [];
  for (const line of sectionMatch[1].split(/\r?\n/)) {
    const m = /^\s*[-*]\s+`?([^`]+?)`?\s*$/.exec(line);
    if (m?.[1]) files.push(m[1].trim());
  }
  return files;
}

export function composeIssueBody(input: WorkItemInput): string {
  const parts: string[] = [];
  if (input.body?.trim()) {
    parts.push(input.body.trim());
  }
  if (input.ownerFiles && input.ownerFiles.length > 0 && !/##\s*Owner Files/i.test(input.body ?? "")) {
    parts.push(`## Owner Files\n${input.ownerFiles.map((f) => `- \`${f}\``).join("\n")}`);
  }
  if (input.dod && input.dod.length > 0 && !/^\s*[-*]\s+\[[ xX]\]/m.test(input.body ?? "")) {
    parts.push(
      `## Acceptance Criteria (DoD)\n${input.dod.map((d) => `- [${d.checked ? "x" : " "}] ${d.text}`).join("\n")}`,
    );
  }
  return parts.join("\n\n") || input.title;
}

export class GitHubGhAdapter implements ProjectTrackerAdapter {
  readonly mode = "github" as const;
  private readonly repo: string;
  private readonly projectNumber: number | null;
  private readonly syncGitHubBoard: boolean | undefined;
  private readonly runner: GhCommandRunner;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { value: unknown; expiresAt: number }>();

  constructor(options: GitHubGhAdapterOptions) {
    this.repo = validateGitHubRepo(options.githubRepo);
    this.projectNumber = options.githubProjectNumber ?? null;
    this.syncGitHubBoard = options.syncGitHubBoard;
    this.runner = options.runner ?? defaultGhRunner;
    this.ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private mapProjectStatusToWorkItemStatus(rawStatus: unknown): WorkItemStatus | null {
    if (typeof rawStatus !== "string") return null;
    const normalized = rawStatus.trim().toLowerCase().replace(/[\s_-]+/g, "_");
    if (normalized === "backlog") return "backlog";
    if (normalized === "inbox" || normalized === "triage") return "inbox";
    if (normalized === "ready" || normalized === "todo" || normalized === "to_do") return "ready";
    if (normalized === "in_progress" || normalized === "doing" || normalized === "active") return "in_progress";
    if (normalized === "review" || normalized === "in_review") return "review";
    if (normalized === "blocked" || normalized === "on_hold") return "blocked";
    if (normalized === "done" || normalized === "closed" || normalized === "completed") return "done";
    if (normalized === "cancelled" || normalized === "canceled") return "cancelled";
    return null;
  }

  private async fetchProjectBoardStatuses(): Promise<Map<number, WorkItemStatus>> {
    const map = new Map<number, WorkItemStatus>();
    if (this.syncGitHubBoard !== true || this.projectNumber === null) return map;
    const cacheKey = `project-status:${this.repo}:${this.projectNumber}`;
    const cached = this.getCached<Array<[number, WorkItemStatus]>>(cacheKey);
    if (cached) return new Map(cached);
    try {
      const owner = this.repo.split("/")[0]!;
      const stdout = await this.execAllowed([
        "project",
        "item-list",
        String(this.projectNumber),
        "--owner",
        owner,
        "--format",
        "json",
        "--limit",
        "100",
      ]);
      const parsed = JSON.parse(stdout || "{}") as {
        items?: Array<{
          status?: unknown;
          Status?: unknown;
          content?: { number?: unknown; url?: unknown; repository?: unknown };
        }>;
      };
      for (const entry of parsed.items ?? []) {
        const mappedStatus = this.mapProjectStatusToWorkItemStatus(entry.status ?? entry.Status);
        if (!mappedStatus) continue;
        const contentRepo =
          typeof entry.content?.repository === "string"
            ? entry.content.repository.toLowerCase()
            : null;
        if (contentRepo && contentRepo !== this.repo.toLowerCase()) continue;
        let issueNum: number | null =
          typeof entry.content?.number === "number" && Number.isSafeInteger(entry.content.number)
            ? entry.content.number
            : null;
        if (issueNum === null && typeof entry.content?.url === "string") {
          const urlMatch = /\/issues\/(\d+)$/.exec(entry.content.url);
          if (urlMatch?.[1]) issueNum = Number.parseInt(urlMatch[1], 10);
        }
        if (issueNum !== null) map.set(issueNum, mappedStatus);
      }
      this.setCached(cacheKey, [...map.entries()]);
    } catch {
      /* Missing project scope or transient error falls back to issue labels cleanly. */
    }
    return map;
  }

  clearCache(): void {
    this.cache.clear();
  }

  private getCached<T>(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  private setCached(key: string, value: unknown): void {
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(key, { value, expiresAt: this.now() + this.ttlMs });
  }

  private async execAllowed(args: readonly string[]): Promise<string> {
    assertAllowedGhArgs(args);
    const result = await this.runner(args, { timeoutMs: 12_000 });
    if (result.exitCode !== 0) {
      const msg = redactGitHubOutput(result.stderr || result.stdout || "gh command failed");
      throw new McpSkillsError(msg, 502, "upstream_failed");
    }
    return redactGitHubOutput(result.stdout);
  }

  async listItems(filter: WorkItemFilter = {}): Promise<WorkItem[]> {
    if (this.syncGitHubBoard === false) return [];
    const cacheKey = `items:${this.repo}:${this.syncGitHubBoard ? this.projectNumber ?? "none" : "issues"}`;
    let all = this.getCached<WorkItem[]>(cacheKey);
    if (!all) {
      const stdout = await this.execAllowed([
        "issue",
        "list",
        "--repo",
        this.repo,
        "--state",
        "all",
        "--limit",
        "100",
        "--json",
        "number,title,body,state,labels,milestone,updatedAt,url",
      ]);
      const parsed = JSON.parse(stdout || "[]") as RawGhIssue[];
      all = Array.isArray(parsed) ? parsed.map(mapRawIssueToWorkItem) : [];
      if (this.syncGitHubBoard === true && this.projectNumber !== null && all.length > 0) {
        const boardStatuses = await this.fetchProjectBoardStatuses();
        if (boardStatuses.size > 0) {
          all = all.map((item) => {
            const issueNum = Number.parseInt(item.id, 10);
            const boardStatus = Number.isFinite(issueNum) ? boardStatuses.get(issueNum) : undefined;
            return boardStatus ? { ...item, status: boardStatus } : item;
          });
        }
      }
      this.setCached(cacheKey, all);
    }

    const q = filter.search?.trim().toLowerCase();
    return all.filter((item) => {
      if (filter.status && item.status !== filter.status) return false;
      if (filter.phase && item.phase !== filter.phase) return false;
      if (filter.type && item.type !== filter.type) return false;
      if (q) {
        const hit =
          item.ref.toLowerCase().includes(q) ||
          item.title.toLowerCase().includes(q) ||
          item.body.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }

  async getItem(ref: string): Promise<WorkItem | null> {
    const num = normalizeIssueNumber(ref);
    const cacheKey = `item:${this.repo}:${num}`;
    const cached = this.getCached<WorkItem>(cacheKey);
    if (cached) return cached;

    try {
      const stdout = await this.execAllowed([
        "issue",
        "view",
        String(num),
        "--repo",
        this.repo,
        "--json",
        "number,title,body,state,labels,milestone,updatedAt,url",
      ]);
      const item = mapRawIssueToWorkItem(JSON.parse(stdout) as RawGhIssue);
      this.setCached(cacheKey, item);
      return item;
    } catch (error) {
      if (error instanceof McpSkillsError && /not found|could not resolve/i.test(error.message)) {
        return null;
      }
      throw error;
    }
  }

  async createItem(input: WorkItemInput): Promise<WorkItem> {
    const title = input.title.trim();
    if (!title) {
      throw new McpSkillsError("WorkItem title is required", 400, "validation_failed");
    }

    const args = [
      "issue",
      "create",
      "--repo",
      this.repo,
      "--title",
      title,
      "--body",
      composeIssueBody(input),
    ];
    if (input.phase?.trim()) {
      args.push("--milestone", input.phase.trim());
    }
    const labels = new Set<string>(input.labels ?? []);
    if (input.type && input.type !== "feature") labels.add(input.type);
    if (input.priority) labels.add(input.priority);
    if (input.status && input.status !== "backlog" && input.status !== "done") {
      labels.add(`status:${input.status}`);
    }
    for (const label of labels) {
      args.push("--label", label);
    }

    if (input.parentRef?.trim()) {
      const cap = await probeGitHubCapabilities(this.runner);
      if (cap.supportsSubIssues) {
        args.push("--parent", String(normalizeIssueNumber(input.parentRef)));
      }
    }

    const stdout = await this.execAllowed(args);
    this.clearCache();

    const urlMatch = /\/issues\/(\d+)\b/.exec(stdout);
    const createdNum = urlMatch?.[1] ?? normalizeIssueNumber(stdout.trim());

    if (this.projectNumber !== null && urlMatch?.[0]) {
      const fullUrlMatch = /(https:\/\/github\.com\/[^\s]+\/issues\/\d+)/.exec(stdout);
      if (fullUrlMatch?.[1]) {
        const owner = this.repo.split("/")[0]!;
        await this.execAllowed([
          "project",
          "item-add",
          String(this.projectNumber),
          "--owner",
          owner,
          "--url",
          fullUrlMatch[1],
        ]).catch(() => "");
      }
    }

    return (await this.getItem(String(createdNum)))!;
  }

  async updateItem(ref: string, patch: WorkItemPatch): Promise<WorkItem> {
    if (patch.expectedDigest != null || patch.expectedUpdatedAt != null) {
      throw new McpSkillsError("Conditional GitHub edits are unsupported", 409, "conditional_edit_unsupported");
    }
    const num = normalizeIssueNumber(ref);
    const existing = await this.getItem(String(num));
    if (!existing) {
      throw new McpSkillsError(`GitHub issue not found: ${ref}`, 404, "not_found");
    }

    let nextBody = patch.body !== undefined ? patch.body : existing.body;
    if (patch.dod !== undefined) {
      nextBody = replaceDodSectionInBody(nextBody, patch.dod);
    } else if (typeof patch.dodIndex === "number" && typeof patch.dodChecked === "boolean") {
      nextBody = toggleDodCheckboxInBody(nextBody, patch.dodIndex, patch.dodChecked);
    }

    const editArgs = ["issue", "edit", String(num), "--repo", this.repo];
    let hasEditFields = false;
    if (patch.title !== undefined && patch.title.trim()) {
      editArgs.push("--title", patch.title.trim());
      hasEditFields = true;
    }
    if (nextBody !== existing.body) {
      editArgs.push("--body", nextBody);
      hasEditFields = true;
    }
    if (patch.phase !== undefined && patch.phase) {
      editArgs.push("--milestone", patch.phase);
      hasEditFields = true;
    }
    if (hasEditFields) {
      await this.execAllowed(editArgs);
    }

    if (patch.status && patch.status !== existing.status) {
      if (patch.status === "done") {
        await this.execAllowed(["issue", "close", String(num), "--repo", this.repo]);
      } else if (existing.status === "done") {
        await this.execAllowed(["issue", "reopen", String(num), "--repo", this.repo]);
      }
    }

    this.clearCache();
    return (await this.getItem(String(num)))!;
  }

  async appendComment(ref: string, comment: string, revision?: Pick<WorkItemPatch, "expectedDigest" | "expectedUpdatedAt">): Promise<WorkItem> {
    if (revision?.expectedDigest != null || revision?.expectedUpdatedAt != null) {
      throw new McpSkillsError("Conditional GitHub comments are unsupported", 409, "conditional_comment_unsupported");
    }
    const num = normalizeIssueNumber(ref);
    const clean = comment.trim();
    if (clean) {
      await this.execAllowed(["issue", "comment", String(num), "--repo", this.repo, "--body", clean]);
      this.clearCache();
    }
    return (await this.getItem(String(num)))!;
  }

  private async fetchMilestones(): Promise<RawGhMilestone[]> {
    const cacheKey = `milestones:${this.repo}`;
    let milestones = this.getCached<RawGhMilestone[]>(cacheKey);
    if (!milestones) {
      try {
        const stdout = await this.execAllowed([
          "api",
          `repos/${this.repo}/milestones?state=all&per_page=100`,
        ]);
        const parsed = JSON.parse(stdout || "[]") as RawGhMilestone[];
        milestones = Array.isArray(parsed) ? parsed : [];
        this.setCached(cacheKey, milestones);
      } catch {
        milestones = [];
      }
    }
    return milestones;
  }

  async ensureMilestone(title: string): Promise<number | null> {
    const clean = title.trim();
    if (!clean) return null;
    const existing = (await this.fetchMilestones()).find(
      (m) => m.title.trim().toLowerCase() === clean.toLowerCase(),
    );
    if (existing) return existing.number;
    const stdout = await this.execAllowed([
      "api",
      `repos/${this.repo}/milestones`,
      "-X",
      "POST",
      "-f",
      `title=${clean}`,
    ]);
    this.clearCache();
    const created = JSON.parse(stdout || "{}") as { number?: number };
    return typeof created.number === "number" ? created.number : null;
  }

  async listPhases(): Promise<PhaseSummary[]> {
    if (this.syncGitHubBoard === false) return [];
    const milestones = await this.fetchMilestones();
    const items = await this.listItems();
    const milestoneNumByTitle = new Map(milestones.map((m) => [m.title, m.number]));
    const defined: ParsedRoadmapPhase[] = milestones.map((m) => ({
      id: m.title,
      title: m.title,
    }));
    const summaries = buildPhaseSummaries(defined, items);
    return summaries.map((summary) => ({
      ...summary,
      milestoneNumber: milestoneNumByTitle.get(summary.title) ?? null,
    }));
  }
}
