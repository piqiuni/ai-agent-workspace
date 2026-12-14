import path from "node:path";
import { assertFencedPath, atomicWriteFile, McpSkillsError } from "../mcpSkills/fsFence.js";
import { defaultGhRunner, redactGitHubOutput, type GhCommandRunner } from "./githubCapabilities.js";
import { assertAllowedGhArgs, GitHubGhAdapter, validateGitHubRepo } from "./githubGhAdapter.js";
import { MarkdownTrackerAdapter } from "./markdownAdapter.js";
import { assertPromotionSource, assertPromotionTarget, claimPromotionIntent, readPromotionIntent, recordPromotionIntent } from "./githubPromotionIntent.js";
import { createPromotionIssue } from "./githubPromotionReceipt.js";
import type { ProjectTrackerAdapter, WorkItem } from "./types.js";

export interface PromoteItemPlan {
  ref: string;
  title: string;
  phase: string | null;
  action: "would_create" | "created" | "skipped_mapped" | "failed";
  githubIssue?: string | null;
  error?: string;
  outcome?: "outcome_unknown" | "remote_created" | "mapped" | "target_changed";
  projectOutcome?: "pending" | "added" | "outcome_unknown";
  aliasState?: "verified_receipt" | "unverified";
}

export interface PromoteResult {
  dryRun: boolean;
  githubRepo: string;
  phase: string | null;
  milestone: string | null;
  items: PromoteItemPlan[];
  createdCount: number;
  skippedCount: number;
  failedCount: number;
}

export interface SnapshotResult {
  dryRun: boolean;
  outputPath: string;
  markdown: string;
  written: boolean;
  totalItems: number;
  doneItems: number;
}

const GH_REF_RE = /^#?\d+$/;

function trustedMappedReceipt(root: string, projectId: string, item: WorkItem, repository: string): boolean {
  try {
    const receipt = readPromotionIntent(root, projectId, item.ref, repository);
    if (!receipt || receipt.state !== "mapped" || receipt.issueRef !== item.githubIssue?.trim() || !item.sourcePath) return false;
    assertPromotionSource(root, receipt, item.sourcePath);
    return true;
  } catch { return false; }
}

function resolveParentRefForGitHub(
  item: WorkItem,
  mappedByRef: ReadonlyMap<string, string>,
): { parentRef: string | null; noteLine: string | null } {
  const raw = item.parentRef?.trim();
  if (!raw) return { parentRef: null, noteLine: null };
  if (GH_REF_RE.test(raw)) {
    return { parentRef: raw.startsWith("#") ? raw : `#${raw}`, noteLine: null };
  }
  const promoted = mappedByRef.get(raw.toLowerCase());
  if (promoted) {
    return { parentRef: promoted, noteLine: null };
  }
  return { parentRef: null, noteLine: `Source Parent Ref: ${raw}` };
}

export async function promoteMarkdownPhaseToGitHub(
  repoRoot: string,
  options: {
    mdRoot?: string;
    issuesPath?: string;
    projectId?: string;
    roadmapPath?: string;
    phase?: string | null;
    githubRepo: string;
    githubProjectNumber?: number | null;
    dryRun?: boolean;
  },
  deps: { ghRunner?: GhCommandRunner } = {},
): Promise<PromoteResult> {
  const githubRepo = validateGitHubRepo(options.githubRepo);
  const dryRun = options.dryRun === true;
  const phaseFilter = options.phase?.trim() || null;

  const mdAdapter = new MarkdownTrackerAdapter(repoRoot, {
    mdRoot: options.mdRoot,
    issuesPath: options.issuesPath,
    roadmapPath: options.roadmapPath,
  });

  const allItems = await mdAdapter.listItems();
  const mappedByRef = new Map<string, string>();
  for (const existing of allItems) {
    if (existing.githubIssue?.trim()) {
      if (trustedMappedReceipt(repoRoot, options.projectId ?? "legacy-local", existing, githubRepo)) {
        mappedByRef.set(existing.ref.toLowerCase(), existing.githubIssue.trim());
      }
    }
  }

  const scoped = phaseFilter
    ? allItems.filter(
        (item) => (item.phase ?? "").trim().toLowerCase() === phaseFilter.toLowerCase(),
      )
    : allItems;

  // Promote parent items (or items without parentRef) before children when possible.
  const ordered = [...scoped].sort((a, b) => {
    const aHasParent = a.parentRef ? 1 : 0;
    const bHasParent = b.parentRef ? 1 : 0;
    return aHasParent - bHasParent;
  });

  const plan: PromoteItemPlan[] = [];
  const toCreate: WorkItem[] = [];

  for (const item of ordered) {
    try {
      assertPromotionTarget(repoRoot, options.projectId ?? "legacy-local", item.ref, githubRepo, item.sourcePath ?? undefined);
      const prior = readPromotionIntent(repoRoot, options.projectId ?? "legacy-local", item.ref, githubRepo);
      if (prior?.state === "mapped" && item.githubIssue?.trim() !== prior.issueRef) {
        plan.push({ ref: item.ref, title: item.title, phase: item.phase, action: "failed",
          githubIssue: prior.issueRef, outcome: "mapped", projectOutcome: prior.projectOutcome,
          error: "Local pointer differs from mapped promotion receipt" });
        continue;
      }
      if (prior && prior.state !== "mapped") {
        plan.push({ ref: item.ref, title: item.title, phase: item.phase, action: "failed",
          githubIssue: prior.issueRef, outcome: prior.state === "remote_created" ? "remote_created" : "outcome_unknown",
          error: "Prior promotion requires manual reconciliation" });
        continue;
      }
    } catch (error) {
      plan.push({ ref: item.ref, title: item.title, phase: item.phase, action: "failed",
        outcome: "target_changed", error: redactGitHubOutput(error instanceof Error ? error.message : "Invalid promotion history") });
      continue;
    }
    if (item.githubIssue?.trim()) {
      plan.push({
        ref: item.ref,
        title: item.title,
        phase: item.phase,
        action: "skipped_mapped",
        githubIssue: item.githubIssue.trim(),
        aliasState: trustedMappedReceipt(repoRoot, options.projectId ?? "legacy-local", item, githubRepo)
          ? "verified_receipt" : "unverified",
        projectOutcome: readPromotionIntent(repoRoot, options.projectId ?? "legacy-local", item.ref, githubRepo)?.projectOutcome,
      });
    } else if (dryRun) {
      plan.push({
        ref: item.ref,
        title: item.title,
        phase: item.phase,
        action: "would_create",
      });
    } else {
      toCreate.push(item);
    }
  }

  if (dryRun || toCreate.length === 0) {
    return {
      dryRun,
      githubRepo,
      phase: phaseFilter,
      milestone: phaseFilter,
      items: plan,
      createdCount: 0,
      skippedCount: plan.filter((entry) => entry.action === "skipped_mapped").length,
      failedCount: plan.filter((entry) => entry.action === "failed").length,
    };
  }

  const ghAdapter = new GitHubGhAdapter({
    githubRepo,
    githubProjectNumber: options.githubProjectNumber ?? null,
    runner: deps.ghRunner,
  });

  const targetPhases = new Set<string>();
  if (phaseFilter) targetPhases.add(phaseFilter);
  for (const item of toCreate) {
    if (item.phase?.trim()) targetPhases.add(item.phase.trim());
  }
  for (const targetPhase of targetPhases) {
    // Promotion never creates a second remote resource with an unjournaled outcome.
    const phases = await ghAdapter.listPhases();
    if (!phases.some(phase => phase.title === targetPhase || phase.id === targetPhase)) {
      throw new McpSkillsError("Create the target GitHub milestone explicitly before promotion", 409, "milestone_required");
    }
  }

  let createdCount = 0;
  let failedCount = plan.filter((entry) => entry.action === "failed").length;

  for (const item of toCreate) {
    let intent = null as ReturnType<typeof readPromotionIntent>;
    try {
      const projectId = options.projectId ?? "legacy-local";
      const previous = readPromotionIntent(repoRoot, projectId, item.ref, githubRepo);
      if (previous) throw new McpSkillsError("Prior promotion requires manual reconciliation", 409, "operation_outcome_unknown");
      if (!item.sourcePath) throw new McpSkillsError("Physical Markdown source required", 409, "promotion_source_changed");
      intent = claimPromotionIntent(repoRoot, projectId, item.ref, githubRepo, item.sourcePath);
      const { parentRef, noteLine } = resolveParentRefForGitHub(item, mappedByRef);
      const sourceNote = `Source Markdown Ref: \`${item.ref}\``;
      const headerNotes = noteLine ? `${sourceNote}\n${noteLine}` : sourceNote;
      const body = item.body.trim()
        ? `${headerNotes}\n\n${item.body.trim()}`
        : headerNotes;

      const created = await createPromotionIssue(githubRepo, {
        title: item.title,
        type: item.type,
        phase: item.phase,
        status: item.status,
        priority: item.priority,
        ownerFiles: item.ownerFiles,
        dependsOn: item.dependsOn,
        parentRef,
        dod: item.dod,
        body,
        labels: item.labels,
      }, deps.ghRunner);

      intent = { ...intent, state: "remote_created", issueRef: created.ref, issueUrl: created.url };
      recordPromotionIntent(repoRoot, intent);
      // Persist githubIssue atomically right after each creation for crash/resume safety.
      await mdAdapter.updateItem(item.ref, { githubIssue: created.ref,
        expectedDigest: item.contentDigest, expectedUpdatedAt: item.updatedAt });
      intent = { ...intent, state: "mapped" };
      recordPromotionIntent(repoRoot, intent);
      mappedByRef.set(item.ref.toLowerCase(), created.ref);
      createdCount += 1;
      let projectOutcome: PromoteItemPlan["projectOutcome"];
      if (options.githubProjectNumber != null) {
        intent = { ...intent, projectNumber: options.githubProjectNumber, projectOutcome: "pending" };
        recordPromotionIntent(repoRoot, intent);
        const args = ["project", "item-add", String(options.githubProjectNumber), "--owner",
          githubRepo.split("/")[0]!, "--url", created.url];
        assertAllowedGhArgs(args);
        try {
          const added = await (deps.ghRunner ?? defaultGhRunner)(args);
          projectOutcome = added.exitCode === 0 ? "added" : "outcome_unknown";
        } catch { projectOutcome = "outcome_unknown"; }
        intent = { ...intent, projectOutcome };
        recordPromotionIntent(repoRoot, intent);
      }
      plan.push({
        ref: item.ref,
        title: item.title,
        phase: item.phase,
        action: "created",
        githubIssue: created.ref,
        outcome: "mapped",
        projectOutcome,
      });
    } catch (error) {
      if (intent?.state === "sending") {
        try { recordPromotionIntent(repoRoot, { ...intent, state: "outcome_unknown" }); } catch { /* Keep durable sending fence. */ }
      }
      failedCount += 1;
      const rawMessage = error instanceof Error ? error.message : "Failed to promote issue";
      plan.push({
        ref: item.ref,
        title: item.title,
        phase: item.phase,
        action: "failed",
        outcome: intent?.state === "remote_created" ? "remote_created" : "outcome_unknown",
        error: redactGitHubOutput(rawMessage),
      });
    }
  }

  return {
    dryRun: false,
    githubRepo,
    phase: phaseFilter,
    milestone: phaseFilter,
    items: plan,
    createdCount,
    skippedCount: plan.filter((entry) => entry.action === "skipped_mapped").length,
    failedCount,
  };
}

function percent(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((done / total) * 100);
}

export async function exportGitHubProgressSnapshot(
  repoRoot: string,
  adapter: ProjectTrackerAdapter,
  options: {
    phase?: string | null;
    writePath?: string;
    dryRun?: boolean;
  } = {},
): Promise<SnapshotResult> {
  const dryRun = options.dryRun === true;
  const phaseFilter = options.phase?.trim() || null;
  const relPathRaw = options.writePath?.trim() || "docs/progress.md";
  if (path.isAbsolute(relPathRaw)) {
    throw new McpSkillsError(
      `Snapshot path must be relative to project root: ${relPathRaw}`,
      403,
      "forbidden",
    );
  }
  const targetAbs = path.resolve(repoRoot, relPathRaw);
  assertFencedPath(repoRoot, targetAbs);
  const normalizedRelPath = path.relative(path.resolve(repoRoot), targetAbs).replace(/\\/g, "/");

  const [allPhases, items] = await Promise.all([
    adapter.listPhases(),
    adapter.listItems(phaseFilter ? { phase: phaseFilter } : undefined),
  ]);

  const scopedPhases = phaseFilter
    ? allPhases.filter(
        (phase) =>
          phase.id.trim().toLowerCase() === phaseFilter.toLowerCase() ||
          phase.title.trim().toLowerCase() === phaseFilter.toLowerCase(),
      )
    : allPhases;

  const doneItemsList = items.filter((item) => item.status === "done");
  const openItemsList = items.filter((item) => item.status !== "done");
  const totalItems = items.length;
  const doneItems = doneItemsList.length;

  const lines: string[] = [
    `# Progress Snapshot${phaseFilter ? ` — ${phaseFilter}` : ""}`,
    "",
    `- **Tracker Mode**: \`${adapter.mode}\``,
    `- **Overall Progress**: ${doneItems}/${totalItems} (${percent(doneItems, totalItems)}%)`,
    "",
    "## Phases",
    "",
    "| Phase | Done | Ready | In Progress | Blocked | Completion |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  ];

  if (scopedPhases.length === 0) {
    lines.push("| _Unscheduled_ | 0 | 0 | 0 | 0 | 0% |");
  } else {
    for (const p of scopedPhases) {
      lines.push(
        `| ${p.title} | ${p.done}/${p.total} | ${p.ready} | ${p.inProgress} | ${p.blocked} | ${percent(p.done, p.total)}% |`,
      );
    }
  }

  lines.push("", "## Open Backlog & In-Progress", "");
  if (openItemsList.length === 0) {
    lines.push("_All scoped work items are complete._");
  } else {
    for (const item of openItemsList) {
      const linkSuffix = item.externalUrl ? ` ([${item.ref}](${item.externalUrl}))` : "";
      lines.push(
        `- [ ] **${item.ref}** [${item.status}] ${item.title}${item.phase ? ` _(Phase: ${item.phase})_` : ""}${linkSuffix}`,
      );
    }
  }

  lines.push("", "## Completed Work Items", "");
  if (doneItemsList.length === 0) {
    lines.push("_No completed items yet._");
  } else {
    for (const item of doneItemsList) {
      lines.push(
        `- [x] **${item.ref}** ${item.title}${item.phase ? ` _(Phase: ${item.phase})_` : ""}`,
      );
    }
  }
  lines.push("");

  const markdown = lines.join("\n");
  if (!dryRun) {
    atomicWriteFile(targetAbs, markdown);
  }

  return {
    dryRun,
    outputPath: normalizedRelPath,
    markdown,
    written: !dryRun,
    totalItems,
    doneItems,
  };
}
