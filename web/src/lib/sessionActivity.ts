import type { SessionActivity, SessionActivityResponse } from './api';

export interface SessionActivityItem {
  key: string;
  hostId: string;
  hostName: string;
  threadId: string;
  threadTitle: string;
  turnId: string;
  status: SessionActivity['status'];
  at: number;
  startedAt: number | null;
  endedAt: number | null;
}

export interface SessionActivityView {
  running: SessionActivityItem[];
  completions: SessionActivityItem[];
  runningCount: number;
}

function project(activity: SessionActivity): SessionActivityItem | null {
  if (!activity.hostId || !activity.threadId || !activity.turnId) return null;
  return {
    key: `${activity.hostId}:${activity.threadId}:${activity.turnId}`,
    hostId: activity.hostId,
    hostName: activity.hostName?.trim() || activity.hostId,
    threadId: activity.threadId,
    threadTitle:
      activity.threadTitle?.trim() || `Session ${activity.threadId.slice(0, 8)}`,
    turnId: activity.turnId,
    status: activity.status,
    at: activity.at,
    startedAt: activity.startedAt,
    endedAt: activity.endedAt,
  };
}

function unique(activities: SessionActivity[], status: SessionActivity['status']): SessionActivityItem[] {
  const seen = new Set<string>();
  return activities
    .filter((activity) => activity.status === status)
    .sort((left, right) => right.at - left.at)
    .flatMap((activity) => {
      const item = project(activity);
      if (!item || seen.has(item.key)) return [];
      seen.add(item.key);
      return [item];
    });
}

/**
 * The running list is bounded for rendering, while `runningCount` is the exact
 * server count. A bounded list shorter than the count is not an error.
 */
export function buildSessionActivity(response: SessionActivityResponse): SessionActivityView {
  const running = unique(response.running, 'running');
  return {
    running,
    completions: unique(response.completions, 'completed'),
    runningCount:
      Number.isFinite(response.runningCount) && response.runningCount >= 0
        ? Math.trunc(response.runningCount)
        : running.length,
  };
}

export function sessionActivityEmptyMessage(
  activity: SessionActivityView | null,
  failed: boolean,
): string {
  if (failed) return 'Turn activity is unavailable';
  if (!activity) return 'Checking turn activity';
  if (activity.runningCount > 0 || activity.completions.length > 0) {
    return 'No observed turn activity';
  }
  return 'No running turns or recorded completions';
}
