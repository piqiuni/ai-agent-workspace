import type { ProviderId } from "../contracts.js";
import type { OwnerFileConflict, WorkItem, WorkItemInput, WorkItemPatch } from "./types.js";

export type PmAgentIntent = "goals" | "dependencies" | "breakdown" | "schedule" |
  "acceptance" | "retrospective" | "document";
export type PmAgentAction =
  | { kind: "create"; input: WorkItemInput }
  | { kind: "update"; ref: string; patch: WorkItemPatch; before?: Partial<WorkItemPatch> }
  | { kind: "prepare-work"; ref: string; mode: "primary" | "worktree" }
  | { kind: "document-proposal"; path: string; before: string | null; after: string };
export interface PmAgentProposalInput {
  provider: ProviderId;
  intent: PmAgentIntent;
  actions: PmAgentAction[];
}
export interface PmAgentProposal {
  id: string;
  digest: string;
  projectId: string;
  projectName: string;
  provider: ProviderId;
  intent: PmAgentIntent;
  createdAt: number;
  expiresAt: number;
  host: { id: string; name: string } | null;
  workspaceId: string | null;
  executionAuthority: "proposal_only";
  actions: PmAgentAction[];
  conflicts: OwnerFileConflict[];
  warnings: string[];
}
export interface PmAgentActionResult {
  index: number;
  kind: PmAgentAction["kind"];
  outcome: "applied" | "prepared" | "proposal_only" | "outcome_unknown" | "not_dispatched";
  ref: string | null;
  runId: string | null;
}
export interface PmAgentReceipt {
  proposalId: string;
  operationId: string;
  outcome: "completed" | "outcome_unknown";
  results: PmAgentActionResult[];
}
export interface PmAgentQuery {
  projectId: string;
  projectName: string;
  goals: unknown[];
  items: WorkItem[];
  dependencies: Array<{ ref: string; dependsOn: string[]; missing: string[] }>;
  conflicts: OwnerFileConflict[];
  acceptanceAuthority: "human_only";
  acceptanceEvents: Array<{ eventId: string; targetRef: string; versionRef: string;
    action: string; at: number; targetAcceptEventId: string | null }>;
  executionAuthority: "none";
  availableIntents: readonly PmAgentIntent[];
}
