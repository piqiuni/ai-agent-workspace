import type { TaskItem } from "../../taskProjection.js";

export type MobileRunsCapabilityState = "supported" | "unsupported" | "unknown";

export interface MobileRunsCapabilities {
  readonly tasks: MobileRunsCapabilityState;
  readonly delegations: MobileRunsCapabilityState;
  readonly swarms: MobileRunsCapabilityState;
  readonly cancelDelegation: MobileRunsCapabilityState;
}

export interface MobileRunsOmittedCounts {
  readonly tasks: number;
  readonly delegations: number;
  readonly swarms: number;
  readonly members: number;
}

export interface MobileRunsAllowedAction {
  readonly id: "cancel_delegation_runtime";
  readonly requiresConfirmation: true;
}

export interface MobileRunsTask {
  readonly id: string;
  readonly kind:
    | "turn"
    | "queued_message"
    | "delegation_run"
    | "host_operation"
    | "unknown";
  readonly state:
    | "queued"
    | "running"
    | "waiting_approval"
    | "cancel_requested"
    | "succeeded"
    | "failed"
    | "stopped"
    | "outcome_unknown";
  readonly availability: "reachable" | "offline" | "unknown";
  readonly provider: "codex" | "claude-code" | "agy" | "direct" | null;
  readonly hostId: string;
  readonly hostName: string;
  readonly conversationId?: string;
  readonly nativeId?: string;
  readonly startedAt?: number;
  readonly updatedAt: number;
  readonly endedAt?: number;
  readonly source:
    | "turn_activity"
    | "turn_failure"
    | "approval_request"
    | "queue_intent"
    | "delegation_runtime"
    | "host_event"
    | "unknown";
  readonly sourceFreshness: "live" | "recent" | "stale" | "unknown";
  readonly errorCode?: string;
  readonly title?: string;
  readonly allowedActions: readonly MobileRunsAllowedAction[];
}

export interface MobileRunsDelegationRound {
  readonly current: number | null;
  readonly limit: number;
  readonly state: "pending_confirmation" | "confirmed" | "round_ready" | "blocked" | "unknown";
}

export interface MobileRunsDelegation {
  readonly id: string;
  readonly title?: string;
  readonly sourceAgentName?: string;
  readonly targetProvider: "codex" | "claude-code" | "agy" | "direct" | null;
  readonly targetHostId: string;
  readonly targetHostName: string;
  readonly targetWorkspaceLabel: string;
  readonly permission: "readonly" | "workspace" | "full" | null;
  readonly planState: "planned" | "canceled" | "expired" | "unknown";
  readonly queueState: "blocked_by_dependencies" | "ready" | "active" | "unknown" | "terminal";
  readonly executionState:
    | "queued"
    | "dispatching"
    | "running"
    | "cancel_requested"
    | "succeeded"
    | "failed"
    | "canceled"
    | "outcome_unknown"
    | "completed_with_diff"
    | "unknown"
    | null;
  readonly executionId?: string;
  readonly round: MobileRunsDelegationRound | null;
  readonly summaryStatus: "available" | "unavailable" | "blocked" | "not_generated" | "unknown";
  readonly summaryText: string | null;
  readonly changedFileCount: number;
  readonly testCount: number;
  readonly blockedByDependencies: number;
  readonly updatedAt: number;
  readonly allowedActions: readonly MobileRunsAllowedAction[];
}

export interface MobileRunsSwarmMember {
  readonly name: string;
  readonly role: "coordinator" | "worker" | "unknown";
  readonly model: string | null;
  readonly state: "working" | "waiting" | "stopped" | "killed" | "unknown";
  readonly workspaceMode: "inherit" | "share" | "branch" | "unknown";
}

export interface MobileRunsSwarm {
  readonly conversationId: string;
  readonly sessionStatus: "running" | "waiting" | "idle" | "error" | "unknown";
  readonly title: string | null;
  readonly hostName: string;
  readonly workspaceLabel: string;
  readonly activeCount: number;
  readonly waitingCount: number;
  readonly stoppedCount: number;
  readonly killedCount: number;
  readonly totalMembers: number;
  readonly boardHeadSeq: number;
  readonly planDone: number;
  readonly planTotal: number;
  readonly updatedAt: number | null;
  readonly members: readonly MobileRunsSwarmMember[];
}

export interface MobileRunsSnapshot {
  readonly epoch: string;
  readonly sequence: number;
  readonly capturedAt: number;
  readonly capabilities: MobileRunsCapabilities;
  readonly tasks: readonly MobileRunsTask[];
  readonly delegations: readonly MobileRunsDelegation[];
  readonly swarms: readonly MobileRunsSwarm[];
  readonly truncated: boolean;
  readonly omitted: MobileRunsOmittedCounts;
}

export interface MobileRunsDiffChange {
  readonly id: string;
  readonly path: string;
  readonly status: "added" | "modified" | "deleted" | "renamed" | "untracked" | "unknown";
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly patch: string | null;
}

export interface MobileRunsReadyArtifact {
  readonly id: string;
  readonly kind: "image" | "document" | "audio" | "video";
  readonly title: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly resource: string;
  readonly state: "ready";
  readonly width?: number;
  readonly height?: number;
  readonly durationMs?: number;
  readonly text?: string;
  readonly textTruncated?: boolean;
}

export interface MobileRunsFailureArtifact {
  readonly id: string;
  readonly kind: string;
  readonly title: string | null;
  readonly state: "failed" | "unsupported" | "permission-denied" | "expired";
  readonly failureCode?: string;
}

export type MobileRunsArtifact = MobileRunsReadyArtifact | MobileRunsFailureArtifact;

export interface MobileRunsService {
  readonly id: string;
  readonly label: string;
  readonly hostLabel: string;
  readonly resource?: string;
  readonly state:
    | "available"
    | "confirmation-required"
    | "expired"
    | "unavailable"
    | "permission-denied";
  readonly modes: readonly ("embedded" | "host-browser")[];
  readonly embedSecurity: "isolated-origin" | "unavailable";
  readonly originLabel?: string;
}

export interface MobileRunsArtifactSnapshot {
  readonly sessionId: string;
  readonly revision: number;
  readonly workspaceLabel: string;
  readonly changes: readonly MobileRunsDiffChange[];
  readonly artifacts: readonly MobileRunsArtifact[];
  readonly services: readonly MobileRunsService[];
  readonly truncated: boolean;
  readonly omitted: MobileRunsArtifactOmittedCounts;
}

export interface MobileRunsArtifactOmittedCounts {
  readonly changes: number;
  readonly artifacts: number;
  readonly services: number;
}

export interface MobileRunsSourceDelegation {
  readonly id: string;
  readonly title?: string | null;
  readonly sourceAgentName?: string | null;
  readonly targetProvider: string | null;
  readonly targetHostId: string;
  readonly targetHostName: string;
  readonly targetWorkspaceLabel: string;
  readonly permission: string | null;
  readonly planState: string;
  readonly queueState: string;
  readonly executionState: string | null;
  readonly executionId?: string | null;
  readonly round?: MobileRunsDelegationRound | null;
  readonly summaryStatus: string;
  readonly summaryText?: string | null;
  readonly changedFileCount: number;
  readonly testCount: number;
  readonly blockedByDependencies: number;
  readonly updatedAt: number;
}

export interface MobileRunsSourceSwarm {
  readonly conversationId: string;
  readonly sessionStatus: string;
  readonly title?: string | null;
  readonly hostName: string;
  readonly workspaceLabel: string;
  readonly activeCount: number;
  readonly waitingCount: number;
  readonly stoppedCount: number;
  readonly killedCount: number;
  readonly totalMembers: number;
  readonly boardHeadSeq: number;
  readonly planDone: number;
  readonly planTotal: number;
  readonly updatedAt: number | null;
  readonly members: readonly MobileRunsSwarmMember[];
}

export interface MobileRunsSourceData {
  readonly tasks: readonly TaskItem[];
  readonly delegations: readonly MobileRunsSourceDelegation[];
  readonly swarms: readonly MobileRunsSourceSwarm[];
  readonly capabilities?: Partial<MobileRunsCapabilities>;
  readonly omitted?: Partial<MobileRunsOmittedCounts>;
  readonly truncated?: boolean;
}

export interface MobileRunsSourceChange {
  readonly id?: string;
  readonly path: string;
  readonly status?: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly binary?: boolean;
  readonly truncated?: boolean;
  readonly patch?: string | null;
}

export interface MobileRunsSourceArtifact {
  readonly id: string;
  readonly kind: string;
  readonly title?: string | null;
  readonly mimeType?: string;
  readonly byteLength?: number;
  readonly resource?: string;
  readonly state?: string;
  readonly failureCode?: string;
  readonly width?: number;
  readonly height?: number;
  readonly durationMs?: number;
  readonly text?: string;
}

export interface MobileRunsSourceService {
  readonly id: string;
  readonly label: string;
  readonly hostLabel: string;
  readonly resource?: string;
  readonly state: string;
  readonly modes: readonly string[];
  readonly embedSecurity: string;
  readonly originLabel?: string;
}

export interface MobileRunsSourceArtifacts {
  readonly revision: number;
  readonly workspaceLabel: string;
  readonly changes: readonly MobileRunsSourceChange[];
  readonly artifacts: readonly MobileRunsSourceArtifact[];
  readonly services: readonly MobileRunsSourceService[];
}

export interface MobileRunsAccess {
  readonly gatewayTaskScope: boolean;
  readonly taskIds: readonly string[];
  readonly artifactGatewayScope: boolean;
  readonly workspaceIds: readonly string[];
  readonly conversationIds: readonly string[];
  readonly serviceIds: readonly string[];
}

export interface MobileRunsSource {
  readRuns(
    userId: string,
    grants: readonly string[],
    signal: AbortSignal,
    access: MobileRunsAccess,
  ): Promise<MobileRunsSourceData>;
  readArtifacts(
    userId: string,
    input: { readonly taskId: string; readonly sessionId: string },
    grants: readonly string[],
    signal: AbortSignal,
    access: MobileRunsAccess,
  ): Promise<MobileRunsSourceArtifacts>;
}

export class GatewayMobileRunsSourceError extends Error {
  readonly code: "not_found" | "invalid" | "conflict" | "unavailable" | "forbidden";

  constructor(code: GatewayMobileRunsSourceError["code"]) {
    super(code);
    this.name = "GatewayMobileRunsSourceError";
    this.code = code;
  }
}
