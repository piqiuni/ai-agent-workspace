import crypto from "node:crypto";
import path from "node:path";
import { getProjectArchiveMetadata } from "../db/pmBindings.js";
import { completeIdempotencyOperation, getIdempotencyOperation, insertIdempotencyOperation,
  markIdempotencyOperationUnknown } from "../db/idempotency.js";
import { McpSkillsError, assertFencedPath, readBoundedFile } from "../mcpSkills/fsFence.js";
import { normalizeAgentInput, PM_AGENT_INTENTS } from "./agentInput.js";
import { appendAgentAudit, listAgentAudit, readAgentAcceptance } from "./agentStore.js";
import type { PmAgentProposal, PmAgentQuery, PmAgentReceipt } from "./agentTypes.js";
import { detectOwnerFileConflicts } from "./conflicts.js";
import { activeWorkItems } from "./runHistory.js";
import { createAdapterForContext, resolveProjectPmContext, startWorkOnItem,
  type PmCouplingDeps } from "./workspaceCoupling.js";
import type { WorkItem } from "./types.js";

const digest = (value: unknown) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const proposals = new Map<string, { userId: string; snapshot: string; proposal: PmAgentProposal }>();
const TTL = 10 * 60_000;
const error = (message: string, code = "revision_conflict", status = 409): never => {
  throw new McpSkillsError(message, status, code);
};
function context(userId: string, projectId: string) {
  const ctx = resolveProjectPmContext(userId, projectId);
  if (getProjectArchiveMetadata(userId, projectId).archivedAt) error("Project is archived", "project_archived");
  if (!ctx.host || ctx.host.config.enabled === false || !ctx.workspace || !ctx.localRoot) {
    error("Verified enabled local project source required", "permission_revoked", 403);
  }
  return ctx;
}
async function snapshot(userId: string, projectId: string, deps: PmCouplingDeps) {
  const ctx = context(userId, projectId);
  const adapter = createAdapterForContext(ctx, deps);
  const items = activeWorkItems(userId, projectId, await adapter.listItems());
  // Re-resolve after asynchronous tracker I/O so revocation cannot publish stale evidence.
  const current = context(userId, projectId);
  const identity = (value: typeof ctx) => ({
    project: value.project, config: value.config, workspace: value.workspace,
    host: value.host, definition: value.definition?.definition, localRoot: value.localRoot,
  });
  if (digest(identity(ctx)) !== digest(identity(current))) error("Project authority changed");
  return { ctx: current, adapter, items,
    version: digest({ context: identity(current), items }) };
}

export async function queryAgentProject(userId: string, projectId: string,
  deps: PmCouplingDeps = {}): Promise<PmAgentQuery> {
  const { ctx, items } = await snapshot(userId, projectId, deps);
  const refs = new Set(items.flatMap(item => [item.ref, item.id]));
  return { projectId, projectName: ctx.project.name, goals: ctx.definition?.definition.goals ?? [],
    items, dependencies: items.map(item => ({ ref: item.ref, dependsOn: item.dependsOn,
      missing: item.dependsOn.filter(ref => !refs.has(ref)) })),
    conflicts: detectOwnerFileConflicts(items), acceptanceAuthority: "human_only",
    acceptanceEvents: readAgentAcceptance(userId, projectId),
    executionAuthority: "none", availableIntents: PM_AGENT_INTENTS };
}

export async function previewAgentProposal(userId: string, projectId: string, raw: unknown,
  deps: PmCouplingDeps = {}): Promise<PmAgentProposal> {
  const input = normalizeAgentInput(raw);
  const { ctx, items, version } = await snapshot(userId, projectId, deps);
  if (ctx.config.mode !== "markdown") error("GitHub proposals require the dedicated reconciliation preview",
    "tracker_read_only", 403);
  const actions = input.actions.map(action => {
    if ("ref" in action) {
      const item = items.find(item => item.ref === action.ref);
      if (!item) error("Target task unavailable", "work_item_not_found", 404);
      if (!item!.contentDigest || item!.diagnostics?.length) error("Task revision unavailable");
      if (action.kind === "update") {
        return { ...action, before: Object.fromEntries(
          Object.keys(action.patch).map(key => [key, item![key as keyof WorkItem] ?? null])) };
      }
    }
    if (action.kind === "document-proposal") {
      const allowed = Object.values(ctx.definition!.definition.documentPaths);
      if (!allowed.some(value => action.path === value || action.path.startsWith(`${value}/`))) {
        error("Document outside configured project paths", "path_forbidden", 403);
      }
      let before: string | null = null;
      try {
        const file = path.resolve(ctx.localRoot!, action.path);
        assertFencedPath(ctx.localRoot!, file);
        before = readBoundedFile(file, 64000)?.content ?? null;
      }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; }
      return { ...action, before };
    }
    return action;
  });
  const createdAt = Date.now();
  const projected = actions.flatMap((action, index) => action.kind === "create" ? [{
    ref: `proposal:${index}`, title: action.input.title, ownerFiles: action.input.ownerFiles ?? [],
    status: "inbox" as const,
  }] : []);
  const proposal: PmAgentProposal = { id: `proposal_${crypto.randomUUID()}`, digest: "",
    projectId, projectName: ctx.project.name, provider: input.provider, intent: input.intent,
    createdAt, expiresAt: createdAt + TTL, host: { id: ctx.host!.id, name: ctx.host!.config.name },
    workspaceId: ctx.workspace!.id, executionAuthority: "proposal_only", actions,
    conflicts: detectOwnerFileConflicts([...items, ...projected]),
    warnings: actions.some(action => action.kind === "document-proposal") ? ["document_requires_editor_confirmation"] : [],
  };
  proposal.digest = digest({ proposal, version });
  for (const [key, entry] of proposals) if (entry.proposal.expiresAt <= createdAt) proposals.delete(key);
  if (proposals.size >= 256) error("Proposal capacity reached", "rate_limited", 429);
  proposals.set(proposal.id, { userId, snapshot: version, proposal: structuredClone(proposal) });
  return proposal;
}

function owned(userId: string, projectId: string, id: string) {
  const entry = proposals.get(id);
  if (!entry || entry.userId !== userId || entry.proposal.projectId !== projectId) {
    return error("Proposal unavailable; create a fresh preview", "proposal_expired");
  }
  return entry;
}
export function cancelAgentProposal(userId: string, projectId: string, id: string): void {
  context(userId, projectId);
  const entry = owned(userId, projectId, id);
  proposals.delete(id);
  // Cancellation drops only the in-memory proposal, with no durable side effect.
  void entry;
}
export function agentProposalAudit(userId: string, projectId: string) {
  context(userId, projectId);
  return listAgentAudit(userId, projectId);
}

export async function confirmAgentProposal(userId: string, projectId: string,
  input: { proposalId: string; digest: string; confirm: boolean },
  deps: PmCouplingDeps = {}): Promise<PmAgentReceipt> {
  context(userId, projectId);
  if (input.confirm !== true || typeof input.proposalId !== "string" ||
    !/^proposal_[0-9a-f-]{36}$/.test(input.proposalId) || typeof input.digest !== "string") {
    return error("Explicit confirmation required", "validation_failed", 400);
  }
  const key = `pm-agent:${projectId}:${input.proposalId}`;
  const previous = getIdempotencyOperation(userId, key);
  if (previous) {
    if (previous.requestHash !== input.digest) error("Confirmation changed");
    if (previous.state === "completed") return JSON.parse(previous.responseJson!) as PmAgentReceipt;
    return error("Outcome unknown; do not replay", "operation_outcome_unknown");
  }
  const entry = owned(userId, projectId, input.proposalId);
  if (entry.proposal.expiresAt <= Date.now()) {
    proposals.delete(input.proposalId);
    return error("Proposal expired; preview again", "proposal_expired");
  }
  if (entry.proposal.digest !== input.digest) error("Preview digest changed");
  let state = await snapshot(userId, projectId, deps);
  if (state.version !== entry.snapshot) error("Project content or authority changed; preview again");
  // Claim before the first asynchronous write. The durable claim survives restart.
  if (!insertIdempotencyOperation(userId, key, input.digest)) {
    return error("Confirmation already dispatched", "operation_outcome_unknown");
  }
  proposals.delete(input.proposalId);
  const proposal = entry.proposal;
  const audit = (event: "confirmed" | "completed" | "outcome_unknown") =>
    appendAgentAudit(userId, projectId, { at: Date.now(), proposalId: proposal.id,
      provider: proposal.provider, event, actionCount: proposal.actions.length });
  audit("confirmed");
  const receipt: PmAgentReceipt = { proposalId: proposal.id, operationId: key,
    outcome: "completed", results: [] };
  let expected = state.version;
  for (let index = 0; index < proposal.actions.length; index++) {
    const action = proposal.actions[index]!;
    try {
      state = await snapshot(userId, projectId, deps);
      if (state.version !== expected) error("Project changed before dispatch");
      let item: WorkItem | null = null;
      let runId: string | null = null;
      if (action.kind === "create") item = await state.adapter.createItem(action.input);
      if (action.kind === "update") {
        const current = state.items.find(item => item.ref === action.ref)!;
        item = await state.adapter.updateItem(action.ref, { ...action.patch,
          expectedDigest: current.contentDigest, expectedUpdatedAt: current.updatedAt });
      }
      if (action.kind === "prepare-work") {
        const result = await startWorkOnItem(userId, projectId, action.ref,
          { mode: action.mode, provider: proposal.provider, operationId: `${proposal.id}:${index}` }, deps);
        item = result.item;
        runId = result.run.id;
      }
      receipt.results.push({ index, kind: action.kind, ref: item?.ref ?? null, runId,
        outcome: action.kind === "document-proposal" ? "proposal_only"
          : action.kind === "prepare-work" ? "prepared" : "applied" });
      expected = (await snapshot(userId, projectId, deps)).version;
    } catch {
      receipt.outcome = "outcome_unknown";
      receipt.results.push({ index, kind: action.kind, ref: null, runId: null, outcome: "outcome_unknown" });
      for (let next = index + 1; next < proposal.actions.length; next++) receipt.results.push({
        index: next, kind: proposal.actions[next]!.kind, ref: null, runId: null, outcome: "not_dispatched" });
      markIdempotencyOperationUnknown(userId, key);
      audit("outcome_unknown");
      return receipt;
    }
  }
  completeIdempotencyOperation(userId, key, 200, JSON.stringify(receipt));
  audit("completed");
  return receipt;
}
