import type { BindingRole } from './pm';
import type { ProviderId } from './contracts';

export type PmRunState = 'waiting_approval' | 'queued' | 'running' | 'blocked' |
  'disconnected' | 'outcome_unknown' | 'failed' | 'completed';
export interface PmRunEvent {
  id: string; runId: string; kind: 'prepared' | 'binding' | 'session' | 'execution';
  state: PmRunState; at: number; revision: number; source: string;
}
export interface PmRunView {
  id: string;
  projectId: string;
  nativeRef: string;
  canonicalRef: string | null;
  trackerInstanceId: string | null;
  originResolution: 'resolved' | 'unknown';
  operationId: string;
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
  source: 'run' | 'legacy-binding';
  availability: 'reachable' | 'offline' | 'unknown';
  worktreeValidity: 'valid' | 'missing' | 'unknown' | 'not_applicable';
  workspaceValidity: 'valid' | 'missing' | 'unknown';
}
