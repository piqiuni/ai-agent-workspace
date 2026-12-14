import type { WorkItem } from '../../../lib/api';
import type { PmRunView } from '../../../lib/api/types/pmRuns';
import { canonicalItemRef, parseItemRef } from '../workItemEdit';

export type WorkbenchGroup = 'attention' | 'blocked' | 'running' | 'continue';
export interface WorkbenchEntry {
  key: string;
  item: WorkItem;
  group: WorkbenchGroup;
  run: PmRunView | null;
}

/** Execution is a separate signal; completed runs never accept or close tasks. */
export function workbenchEntries(
  projectId: string,
  tracker: string,
  items: readonly WorkItem[],
  runs: readonly PmRunView[],
): WorkbenchEntry[] {
  const groups: Record<WorkbenchGroup, WorkbenchEntry[]> = {
    attention: [], blocked: [], running: [], continue: [],
  };
  const completed = new Set(items.filter(item => ['done', 'cancelled'].includes(item.status))
    .map(item => item.ref));
  const latestRuns = new Map<string, PmRunView>();
  for (const run of runs) {
    if (!run.canonicalRef || run.projectId !== projectId || run.trackerInstanceId !== tracker) continue;
    const previous = latestRuns.get(run.canonicalRef);
    if (!previous || run.createdAt > previous.createdAt ||
      (run.createdAt === previous.createdAt && run.id.localeCompare(previous.id) < 0)) {
      latestRuns.set(run.canonicalRef, run);
    }
  }
  const unresolved = (item: WorkItem) => item.dependsOn.some(ref => {
    const parsed = parseItemRef(ref);
    if (ref.startsWith('sovrel-ref:') &&
      (!parsed || parsed.projectId !== projectId || parsed.tracker !== tracker)) return true;
    return !completed.has(parsed?.ref ?? ref);
  });
  for (const item of items) {
    if (item.status === 'done' || item.status === 'cancelled') continue;
    const key = canonicalItemRef(projectId, item.ref, tracker);
    const run = latestRuns.get(key) ?? null;
    let group: WorkbenchGroup | null = null;
    if (item.status === 'review' || item.status === 'inbox') group = 'attention';
    else if (item.status === 'blocked' || unresolved(item)) group = 'blocked';
    else if (run?.state === 'running') group = 'running';
    else if (item.status === 'ready' || item.status === 'in_progress') group = 'continue';
    if (group) groups[group].push({ key, item, group, run });
  }
  return (['attention', 'blocked', 'running', 'continue'] as const).flatMap(group =>
    groups[group].sort((left, right) =>
      right.item.updatedAt - left.item.updatedAt || left.key.localeCompare(right.key)));
}

export interface WorkbenchLocation {
  projectId: string;
  tab: string;
  scrollTop: number;
}

export function parseWorkbenchLocation(raw: string | null): WorkbenchLocation | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const entry = value as Partial<WorkbenchLocation>;
    if (typeof entry.projectId !== 'string' || !entry.projectId ||
      typeof entry.tab !== 'string' ||
      !['overview', 'board', 'phases', 'docs', 'okr', 'tasks', 'reviews', 'artifacts'].includes(entry.tab) ||
      typeof entry.scrollTop !== 'number' || !Number.isFinite(entry.scrollTop) ||
      entry.scrollTop < 0) return null;
    return { projectId: entry.projectId, tab: entry.tab, scrollTop: entry.scrollTop };
  } catch { return null; }
}
