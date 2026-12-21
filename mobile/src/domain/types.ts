export type ProviderId = 'codex' | 'claude' | 'agy' | 'direct';
export type RouteKind = 'relay' | 'ssh';
export type HostHealth = 'online' | 'offline' | 'degraded';
export type SessionStatus =
  | 'running'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'idle'
  | 'outcome-unknown';

export type AttentionKind = 'approval' | 'user-input' | 'failure' | 'completion' | 'unknown';
export type RunState =
  | 'running'
  | 'queued'
  | 'waiting-approval'
  | 'failed'
  | 'completed'
  | 'outcome-unknown';

export type ScenarioId = 'ready' | 'loading' | 'offline' | 'empty' | 'error';
export type ConnectionPhase =
  | 'ready'
  | 'connecting'
  | 'offline'
  | 'auth-rejected'
  | 'incompatible';
export type ContentState = 'ready' | 'loading' | 'empty' | 'error';
export type ThemePreference = 'system' | 'dark' | 'light';

export interface GatewaySummary {
  id: string;
  displayName: string;
  routeKind: RouteKind;
  routeLabel: string;
  phase: ConnectionPhase;
  lastSyncedLabel: string;
  versionLabel: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  provider: ProviderId;
  providerLabel: string;
  modelLabel: string;
  status: SessionStatus;
  updatedLabel: string;
  unread: boolean;
  workspaceId: string;
  workspaceName: string;
  hostName: string;
  attentionId?: string;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  kind: 'workspace' | 'worktree';
  branchLabel?: string;
  runningCount: number;
  pendingCount: number;
  sessions: SessionSummary[];
}

export interface HostGroup {
  id: string;
  name: string;
  health: HostHealth;
  workspaces: WorkspaceSummary[];
}

export interface AttentionItem {
  id: string;
  kind: AttentionKind;
  sessionId?: string;
  title: string;
  summary: string;
  workspaceLabel: string;
  hostLabel: string;
  createdLabel: string;
  severity: 'normal' | 'warning' | 'danger';
  allowedActions: string[];
}

export interface RunItem {
  id: string;
  title: string;
  kindLabel: string;
  workspaceLabel: string;
  state: RunState;
  hostReachability: HostHealth;
  updatedLabel: string;
  sessionId?: string;
}

export type TranscriptItem =
  | {
      id: string;
      kind: 'user';
      authorLabel: string;
      timeLabel: string;
      text: string;
    }
  | {
      id: string;
      kind: 'assistant';
      authorLabel: string;
      timeLabel: string;
      text: string;
    }
  | {
      id: string;
      kind: 'tool';
      authorLabel: string;
      timeLabel: string;
      toolName: string;
      summary: string;
      outputPreview: string;
    }
  | {
      id: string;
      kind: 'notice';
      text: string;
    };

export interface AssistantOption {
  id: string;
  name: string;
  modelLabel: string;
  capability: 'chat-only' | 'tool-capable';
  description: string;
}

export interface DemoData {
  gateway: GatewaySummary;
  hosts: HostGroup[];
  attention: AttentionItem[];
  runs: RunItem[];
  assistants: AssistantOption[];
}
