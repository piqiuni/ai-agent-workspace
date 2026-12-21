import type {
  AttentionKind,
  ConnectionPhase,
  ContentState,
  ProviderId,
  RunState,
  ScenarioId,
  SessionStatus,
} from './types';

export interface ScenarioDescriptor {
  id: ScenarioId;
  label: string;
  description: string;
  connectionPhase: ConnectionPhase;
  contentState: ContentState;
  writable: boolean;
  usesCachedData: boolean;
}

export const scenarioDescriptors: readonly ScenarioDescriptor[] = [
  {
    id: 'ready',
    label: 'Ready',
    description: 'Connected to a simulated Windows Gateway.',
    connectionPhase: 'ready',
    contentState: 'ready',
    writable: true,
    usesCachedData: false,
  },
  {
    id: 'loading',
    label: 'Loading',
    description: 'Validating the route and waiting for the first snapshot.',
    connectionPhase: 'connecting',
    contentState: 'loading',
    writable: false,
    usesCachedData: false,
  },
  {
    id: 'offline',
    label: 'Offline',
    description: 'Showing a read-only cached snapshot.',
    connectionPhase: 'offline',
    contentState: 'ready',
    writable: false,
    usesCachedData: true,
  },
  {
    id: 'empty',
    label: 'Empty',
    description: 'The Gateway returned an authoritative empty result.',
    connectionPhase: 'ready',
    contentState: 'empty',
    writable: true,
    usesCachedData: false,
  },
  {
    id: 'error',
    label: 'Error',
    description: 'The snapshot failed and must not be mistaken for empty.',
    connectionPhase: 'ready',
    contentState: 'error',
    writable: false,
    usesCachedData: false,
  },
] as const;

export function scenarioById(id: ScenarioId): ScenarioDescriptor {
  return scenarioDescriptors.find((scenario) => scenario.id === id) ?? scenarioDescriptors[0]!;
}

export function isWriteAllowed(id: ScenarioId): boolean {
  return scenarioById(id).writable;
}

export function contentStateFor(id: ScenarioId): ContentState {
  return scenarioById(id).contentState;
}

export function connectionPhaseFor(id: ScenarioId): ConnectionPhase {
  return scenarioById(id).connectionPhase;
}

export const sessionStatusLabels: Readonly<Record<SessionStatus, string>> = {
  running: 'Running',
  waiting: 'Needs approval',
  completed: 'Completed',
  failed: 'Failed',
  idle: 'Idle',
  'outcome-unknown': 'Outcome unknown',
};

export const runStateLabels: Readonly<Record<RunState, string>> = {
  running: 'Running',
  queued: 'Queued',
  'waiting-approval': 'Waiting approval',
  failed: 'Failed',
  completed: 'Completed',
  'outcome-unknown': 'Outcome unknown',
};

export const attentionKindLabels: Readonly<Record<AttentionKind, string>> = {
  approval: 'Approval',
  'user-input': 'Input needed',
  failure: 'Failure',
  completion: 'Completed',
  unknown: 'Check required',
};

export const providerLabels: Readonly<Record<ProviderId, string>> = {
  codex: 'Codex',
  claude: 'Claude',
  agy: 'AGY',
  direct: 'Direct',
};

export function isTerminalRunState(state: RunState): boolean {
  return state === 'completed' || state === 'failed' || state === 'outcome-unknown';
}

export function isRunnableTaskState(state: RunState): boolean {
  return state === 'running' || state === 'queued' || state === 'waiting-approval';
}
