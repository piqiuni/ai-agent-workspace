import type {
  AttentionItem,
  HostGroup,
  RunItem,
  RunState,
  ScenarioId,
  SessionSummary,
} from './types';
import { isRunnableTaskState, scenarioById } from './scenarios';

const severityRank = {
  danger: 0,
  warning: 1,
  normal: 2,
} as const;

const runStateRank: Readonly<Record<RunState, number>> = {
  'outcome-unknown': 0,
  'waiting-approval': 1,
  failed: 2,
  running: 3,
  queued: 4,
  completed: 5,
};

export function filterHostGroups(hosts: readonly HostGroup[], query: string): HostGroup[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return [...hosts];

  return hosts.flatMap((host) => {
    const hostMatches = host.name.toLocaleLowerCase().includes(normalized);
    const workspaces = host.workspaces.flatMap((workspace) => {
      const workspaceMatches = workspace.name.toLocaleLowerCase().includes(normalized);
      const sessions = hostMatches || workspaceMatches
        ? workspace.sessions
        : workspace.sessions.filter((session) =>
            `${session.title} ${session.providerLabel} ${session.modelLabel}`
              .toLocaleLowerCase()
              .includes(normalized),
          );
      if (!hostMatches && !workspaceMatches && sessions.length === 0) return [];
      return [{ ...workspace, sessions }];
    });
    return workspaces.length > 0 ? [{ ...host, workspaces }] : [];
  });
}

export function sortedAttention(items: readonly AttentionItem[]): AttentionItem[] {
  return [...items].sort((left, right) => {
    const severity = severityRank[left.severity] - severityRank[right.severity];
    return severity !== 0 ? severity : left.id.localeCompare(right.id);
  });
}

export function attentionByKind(
  items: readonly AttentionItem[],
  filter: 'all' | AttentionItem['kind'],
): AttentionItem[] {
  const sorted = sortedAttention(items);
  return filter === 'all' ? sorted : sorted.filter((item) => item.kind === filter);
}

export function sortedRuns(items: readonly RunItem[]): RunItem[] {
  return [...items].sort((left, right) => {
    const state = runStateRank[left.state] - runStateRank[right.state];
    return state !== 0 ? state : left.id.localeCompare(right.id);
  });
}

export function summarizeRuns(items: readonly RunItem[]): {
  active: number;
  waiting: number;
  failed: number;
  unknown: number;
} {
  return items.reduce(
    (summary, item) => {
      if (isRunnableTaskState(item.state)) summary.active += 1;
      if (item.state === 'waiting-approval') summary.waiting += 1;
      if (item.state === 'failed') summary.failed += 1;
      if (item.state === 'outcome-unknown') summary.unknown += 1;
      return summary;
    },
    { active: 0, waiting: 0, failed: 0, unknown: 0 },
  );
}

export function countRunningSessions(hosts: readonly HostGroup[]): number {
  return hosts.reduce(
    (count, host) =>
      count +
      host.workspaces.reduce(
        (workspaceCount, workspace) =>
          workspaceCount +
          workspace.sessions.filter((session) => session.status === 'running').length,
        0,
      ),
    0,
  );
}

export function findSession(
  hosts: readonly HostGroup[],
  sessionId: string,
): SessionSummary | null {
  for (const host of hosts) {
    for (const workspace of host.workspaces) {
      const session = workspace.sessions.find((candidate) => candidate.id === sessionId);
      if (session) return session;
    }
  }
  return null;
}

export function workspaceLabelForSession(
  hosts: readonly HostGroup[],
  sessionId: string,
): string | null {
  const session = findSession(hosts, sessionId);
  return session ? `${session.hostName} · ${session.workspaceName}` : null;
}

export function canWriteInScenario(scenario: ScenarioId): boolean {
  return scenarioById(scenario).writable;
}
