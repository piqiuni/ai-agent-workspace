export type AgySwarmMemberState = "working" | "waiting" | "stopped" | "killed" | "unknown";
export type AgySwarmPlanStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface AgySwarmSummary {
  hasSwarm: true;
  title: string | null;
  activeCount: number;
  waitingCount: number;
  stoppedCount: number;
  killedCount: number;
  totalMembers: number;
  boardHeadSeq: number;
  planDone: number;
  planTotal: number;
  updatedAt: number | null;
}

export interface AgySwarmMember {
  name: string;
  role: "coordinator" | "worker";
  model: string | null;
  state: AgySwarmMemberState;
  workspaceMode: "inherit" | "share" | "branch" | "unknown";
  briefPreview: string | null;
  lastSeq: number | null;
  lastActiveAt: number | null;
}

export interface AgySwarmPlanStep {
  title: string;
  status: AgySwarmPlanStepStatus;
}

export interface AgySwarmPlan {
  title: string | null;
  steps: AgySwarmPlanStep[];
  summaryMarkdown: string | null;
  updatedAt: number | null;
}

export interface AgySwarmBoardMessage {
  seq: number;
  agent: string;
  kind: "message" | "brief" | "system" | "unknown";
  text: string;
  truncated: boolean;
  mentions: string[];
  timestamp: number | null;
}

export interface AgySwarmSnapshot {
  conversationId: string;
  summary: AgySwarmSummary;
  members: AgySwarmMember[];
  plan: AgySwarmPlan | null;
  board: {
    headSeq: number;
    sinceSeq: number;
    hasMore: boolean;
    messages: AgySwarmBoardMessage[];
  };
  truncated: boolean;
  collectedAt: number;
}

export interface AgySwarmUpdateEvent {
  conversationId: string;
  revision: string;
  summary: AgySwarmSummary;
  members?: AgySwarmMember[];
  plan?: AgySwarmPlan | null;
  boardDelta?: AgySwarmBoardMessage[];
  truncated: boolean;
  updatedAt: number;
}

export interface AgySwarmQueryOptions {
  sinceSeq?: number;
  limit?: number;
  includePlan?: boolean;
  refresh?: boolean;
}

export interface AgySwarmResponse {
  swarm: AgySwarmSnapshot | null;
  warning: string | null;
}

export const MAX_SWARM_MEMBERS = 64;
export const MAX_BOARD_MESSAGES = 100;
export const MAX_SSE_BOARD_DELTA = 20;
export const MAX_MESSAGE_TEXT_CHARS = 2_000;
export const MAX_TITLE_CHARS = 160;
export const MAX_BRIEF_PREVIEW_CHARS = 240;
export const MAX_PLAN_STEPS = 100;
export const MAX_PLAN_STEP_TITLE_CHARS = 240;
export const MAX_PLAN_MARKDOWN_CHARS = 8_000;
export const MAX_MESSAGE_MENTIONS = 16;
export const MAX_SWARM_SNAPSHOT_BYTES = 131_072;
export const DEFAULT_SWARM_BOARD_LIMIT = 50;
export const SWARM_CACHE_TTL_MS = 2_000;
export const SWARM_SSE_MIN_INTERVAL_MS = 1_000;
