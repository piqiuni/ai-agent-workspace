import type { ProviderId } from "../contracts.js";
import type { BindingRole } from "./types.js";

export const PM_RUN_STATES = [
  "waiting_approval", "queued", "running", "blocked", "disconnected",
  "outcome_unknown", "failed", "completed",
] as const;
export type PmRunState = (typeof PM_RUN_STATES)[number];

export interface PmWorkItemIdentity {
  projectId: string;
  trackerInstanceId: string;
  nativeRef: string;
  canonicalRef: string;
}

/** Immutable identity and locator snapshots; subsequent facts are appended as events. */
export interface PmRun extends Omit<PmWorkItemIdentity, "trackerInstanceId" | "canonicalRef"> {
  trackerInstanceId: string | null;
  canonicalRef: string | null;
  originResolution: "resolved" | "unknown";
  id: string;
  operationId: string;
  legacyBindingId: string | null;
  role: BindingRole;
  workspaceId: string | null;
  taskWorkspaceId: string | null;
  hostId: string | null;
  provider: ProviderId | null;
  sessionId: string | null;
  branch: string | null;
  worktreePath: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  state: PmRunState;
  revision: number;
  source: "run" | "legacy-binding";
}

export interface PmRunEvent {
  id: string;
  runId: string;
  sourceEventId: string;
  kind: "prepared" | "binding" | "session" | "execution";
  state: PmRunState;
  at: number;
  revision: number;
  source: string;
  patch: Partial<Pick<PmRun,
    "legacyBindingId" | "taskWorkspaceId" | "hostId" | "provider" | "sessionId" |
    "branch" | "worktreePath" | "startedAt" | "endedAt">>;
}

export interface PmRunView extends PmRun {
  availability: "reachable" | "offline" | "unknown";
  worktreeValidity: "valid" | "missing" | "unknown" | "not_applicable";
  workspaceValidity: "valid" | "missing" | "unknown";
}

export interface WorkItemArchiveMetadata extends PmWorkItemIdentity {
  state: "active" | "archived";
  archivedAt: number | null;
  reason: string | null;
}

export class PmRunError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly operationId: string | null = null,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "PmRunError";
  }
}
