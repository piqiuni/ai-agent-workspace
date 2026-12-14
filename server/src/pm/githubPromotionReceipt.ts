import { McpSkillsError } from "../mcpSkills/fsFence.js";
import { defaultGhRunner, probeGitHubCapabilities, redactGitHubOutput, type GhCommandRunner } from "./githubCapabilities.js";
import { assertAllowedGhArgs, composeIssueBody, validateGitHubRepo } from "./githubGhAdapter.js";
import type { WorkItemInput } from "./types.js";

/** Create only; never hides a known issue number behind a subsequent read/project write. */
export async function createPromotionIssue(repository: string, input: WorkItemInput,
  runner: GhCommandRunner = defaultGhRunner): Promise<{ ref: string; url: string }> {
  const repo = validateGitHubRepo(repository);
  if (!input.title.trim()) throw new McpSkillsError("WorkItem title is required", 400, "validation_failed");
  const args = ["issue", "create", "--repo", repo, "--title", input.title.trim(), "--body", composeIssueBody(input)];
  if (input.parentRef) {
    if (!/^#?[1-9]\d*$/.test(input.parentRef)) throw new McpSkillsError("Invalid parent reference", 400, "validation_failed");
    const capabilities = await probeGitHubCapabilities(runner);
    if (capabilities.supportsSubIssues) args.push("--parent", input.parentRef.replace(/^#/, ""));
  }
  if (input.phase) args.push("--milestone", input.phase);
  const labels = new Set(input.labels ?? []);
  if (input.type && input.type !== "feature") labels.add(input.type);
  if (input.priority) labels.add(input.priority);
  if (input.status && !["backlog", "done"].includes(input.status)) labels.add(`status:${input.status}`);
  for (const label of labels) args.push("--label", label);
  assertAllowedGhArgs(args);
  const result = await runner(args);
  if (result.exitCode !== 0) throw new McpSkillsError(redactGitHubOutput(result.stderr || "Create outcome unknown"),
    409, "operation_outcome_unknown");
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`https://github\\.com/${escaped}/issues/([1-9]\\d*)(?:\\s|$)`, "i").exec(result.stdout);
  if (!match) throw new McpSkillsError("Create receipt has no repository-qualified identity", 409, "operation_outcome_unknown");
  return { ref: `#${match[1]}`, url: `https://github.com/${repo}/issues/${match[1]}` };
}
