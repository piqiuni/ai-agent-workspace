import type { SessionActivity, SessionActivityResponse } from './api';
import '../i18n/dialogCatalogs';
import type { Translator } from '../i18n/store';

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

function project(
  activity: SessionActivity,
  t?: Translator['t'],
): SessionActivityItem | null {
  if (!activity.hostId || !activity.threadId || !activity.turnId) return null;
  return {
    key: `${activity.hostId}:${activity.threadId}:${activity.turnId}`,
    hostId: activity.hostId,
    hostName: activity.hostName?.trim() || activity.hostId,
    threadId: activity.threadId,
    threadTitle:
      activity.threadTitle?.trim() ||
      (t
        ? t('dialog.approval.sessionFallbackTitle', { id: activity.threadId.slice(0, 8) })
        : `Session ${activity.threadId.slice(0, 8)}`),
    turnId: activity.turnId,
    status: activity.status,
    at: activity.at,
    startedAt: activity.startedAt,
    endedAt: activity.endedAt,
  };
}

function unique(
  activities: SessionActivity[],
  status: SessionActivity['status'],
  t?: Translator['t'],
): SessionActivityItem[] {
  const seen = new Set<string>();
  return activities
    .filter((activity) => activity.status === status)
    .sort((left, right) => right.at - left.at)
    .flatMap((activity) => {
      const item = project(activity, t);
      if (!item || seen.has(item.key)) return [];
      seen.add(item.key);
      return [item];
    });
}

/**
 * The running list is bounded for rendering, while `runningCount` is the exact
 * server count. A bounded list shorter than the count is not an error.
 */
export function buildSessionActivity(
  response: SessionActivityResponse,
  t?: Translator['t'],
): SessionActivityView {
  const running = unique(response.running, 'running', t);
  return {
    running,
    completions: unique(response.completions, 'completed', t),
    runningCount:
      Number.isFinite(response.runningCount) && response.runningCount >= 0
        ? Math.trunc(response.runningCount)
        : running.length,
  };
}

export function sessionActivityEmptyMessage(
  activity: SessionActivityView | null,
  failed: boolean,
  t?: Translator['t'],
): string {
  if (failed) {
    return t
      ? t('dialog.approval.turnActivity.unavailable')
      : 'Turn activity is unavailable';
  }
  if (!activity) {
    return t ? t('dialog.approval.turnActivity.checking') : 'Checking turn activity';
  }
  if (activity.runningCount > 0 || activity.completions.length > 0) {
    return t ? t('dialog.approval.turnActivity.observedEmpty') : 'No observed turn activity';
  }
  return t
    ? t('dialog.approval.turnActivity.empty')
    : 'No running turns or recorded completions';
}
