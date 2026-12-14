import { defaultGhRunner, type GhCommandRunner } from "./githubCapabilities.js";
import { assertAllowedGhArgs, validateGitHubRepo } from "./githubGhAdapter.js";
import type { PromotionIntent } from "./githubPromotionIntent.js";
import { assertPromotionSource, readPromotionIntent, recordPromotionIntent } from "./githubPromotionIntent.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";
import { MarkdownTrackerAdapter } from "./markdownAdapter.js";

export interface AliasReconciliation {
  projectId: string;
  repository: string;
  issueRef: string | null;
  state: "valid" | "remote_missing" | "permission_denied" | "remote_repurposed" | "unknown";
  sampledAt: number;
  freshness: "fresh" | "stale";
  mayReplay: false;
}
/** Explicit recovery writes only the local pointer after a fresh remote read and local CAS. */
export async function continuePromotionMapping(root: string, request: {
  projectId: string; sourceRef: string; repository: string; operationId: string; expectedDigest: string;
  mdRoot?: string; issuesPath?: string;
}, options: { runner?: GhCommandRunner } = {}): Promise<PromotionIntent> {
  const intent = readPromotionIntent(root, request.projectId, request.sourceRef, request.repository);
  if (!intent || intent.operationId !== request.operationId || intent.state !== "remote_created") {
    throw new McpSkillsError("Known remote receipt required; unknown outcomes cannot resume", 409, "operation_outcome_unknown");
  }
  const observation = await reconcilePromotionAlias(intent, options);
  if (observation.state !== "valid" || observation.freshness !== "fresh") {
    throw new McpSkillsError("Remote identity could not be freshly verified", 409, "reconciliation_required");
  }
  const adapter = new MarkdownTrackerAdapter(root, { mdRoot: request.mdRoot, issuesPath: request.issuesPath });
  const item = await adapter.getItem(request.sourceRef);
  if (!item || (item.githubIssue && item.githubIssue !== intent.issueRef)) {
    throw new McpSkillsError("Local mapping changed", 409, "revision_conflict");
  }
  if (!item.sourcePath) throw new McpSkillsError("Physical Markdown source required", 409, "promotion_source_changed");
  assertPromotionSource(root, intent, item.sourcePath);
  const current = readPromotionIntent(root, request.projectId, request.sourceRef, request.repository);
  if (!current || current.operationId !== intent.operationId || current.state !== "remote_created"
    || current.issueRef !== intent.issueRef || current.issueUrl !== intent.issueUrl) {
    throw new McpSkillsError("Promotion receipt changed during reconciliation", 409, "operation_outcome_unknown");
  }
  assertPromotionSource(root, current, item.sourcePath);
  await adapter.updateItem(request.sourceRef, { githubIssue: intent.issueRef, expectedDigest: request.expectedDigest });
  const mapped = { ...intent, state: "mapped" as const };
  recordPromotionIntent(root, mapped);
  return mapped;
}
/** Observations only: a successful read never adopts a candidate or resumes a write. */
export async function reconcilePromotionAlias(intent: PromotionIntent, options: {
  runner?: GhCommandRunner; now?: number; maxAgeMs?: number; sampledAt?: number;
} = {}): Promise<AliasReconciliation> {
  const repo = validateGitHubRepo(intent.repository);
  const now = options.now ?? Date.now();
  const result: AliasReconciliation = { projectId: intent.projectId, repository: repo,
    issueRef: intent.issueRef, state: "unknown", sampledAt: options.sampledAt ?? now,
    freshness: now - (options.sampledAt ?? now) > (options.maxAgeMs ?? 30_000)
      || (options.sampledAt ?? now) > now ? "stale" : "fresh", mayReplay: false };
  if (!intent.issueRef || !/^#[1-9]\d*$/.test(intent.issueRef)) return result;
  const args = ["issue", "view", intent.issueRef.slice(1), "--repo", repo, "--json", "number,url"];
  assertAllowedGhArgs(args);
  try {
    const read = await (options.runner ?? defaultGhRunner)(args);
    if (read.exitCode !== 0) {
      result.state = /403|forbidden|permission|authentication/i.test(read.stderr) ? "permission_denied"
        : /404|not found|could not resolve/i.test(read.stderr) ? "remote_missing" : "unknown";
      return result;
    }
    const remote = JSON.parse(read.stdout) as { number?: number; url?: string };
    result.state = `#${remote.number}` === intent.issueRef
      && remote.url?.toLowerCase() === intent.issueUrl?.toLowerCase() ? "valid" : "remote_repurposed";
  } catch { result.state = "unknown"; }
  return result;
}
