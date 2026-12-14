import type { WorkItem, WorkItemPriority, WorkItemStatus } from '../../../lib/api/types/pm';
import { canonicalItemRef } from '../workItemEdit';

export const TASK_STATUSES: readonly WorkItemStatus[] = [
  'inbox', 'backlog', 'ready', 'in_progress', 'review', 'blocked', 'done', 'cancelled',
];
export interface TaskProject {
  id: string;
  name: string;
  tracker: string;
  items: readonly WorkItem[];
}
export interface TaskRow {
  key: string;
  projectId: string;
  projectName: string;
  tracker: string;
  item: WorkItem;
}
export interface TaskFilter {
  search: string;
  projects: string[];
  statuses: WorkItemStatus[];
  priorities: WorkItemPriority[];
  labels: string[];
  keyResults: string[];
  due: 'any' | 'none' | 'overdue' | 'dated';
}
export function emptyFilter(): TaskFilter {
  return { search: '', projects: [], statuses: [], priorities: [], labels: [], keyResults: [], due: 'any' };
}
/** Callers pass the current authorized project set, including an explicitly empty set. */
export function taskDataset(projects: readonly TaskProject[]): TaskRow[] {
  const rows = new Map<string, TaskRow>();
  const ambiguous = new Set<string>();
  for (const project of projects) for (const item of project.items) {
    const key = canonicalItemRef(project.id, item.ref, project.tracker);
    if (rows.has(key)) { ambiguous.add(key); continue; }
    rows.set(key, { key, projectId: project.id, projectName: project.name, tracker: project.tracker, item });
  }
  return [...rows.values()].filter(row => !ambiguous.has(row.key));
}
export function filterTasks(rows: readonly TaskRow[], filter: TaskFilter, now: number): TaskRow[] {
  const search = filter.search.trim().toLocaleLowerCase();
  return rows.filter(({ projectId, item }) => {
    if (filter.projects.length && !filter.projects.includes(projectId)) return false;
    if (filter.statuses.length && !filter.statuses.includes(item.status)) return false;
    if (filter.priorities.length && !filter.priorities.includes(item.priority)) return false;
    if (filter.labels.length && !filter.labels.every(label => item.labels?.includes(label))) return false;
    if (filter.keyResults.length && !filter.keyResults.every(ref => item.keyResultRefs?.includes(ref))) return false;
    const due = dueInstant(item.dueDate);
    if (filter.due === 'none' && item.dueDate) return false;
    if (filter.due === 'dated' && due === null) return false;
    if (filter.due === 'overdue' && (due === null || due >= now || ['done', 'cancelled'].includes(item.status))) return false;
    return !search || [item.ref, item.title, ...(item.labels ?? []), ...item.ownerFiles]
      .some(text => text.toLocaleLowerCase().includes(search));
  });
}
function dueInstant(value: string | null | undefined): number | null {
  if (!value) return null;
  // Date-only deadlines finish at the local calendar day's end, matching the view's timezone.
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  let instant: number;
  if (dateOnly) {
    const year = Number(dateOnly[1]), month = Number(dateOnly[2]) - 1, day = Number(dateOnly[3]);
    const date = new Date(0);
    date.setFullYear(year, month, day);
    date.setHours(23, 59, 59, 999);
    if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) return null;
    instant = date.getTime();
  } else instant = Date.parse(value);
  return Number.isFinite(instant) ? instant : null;
}
export function statusCounts(rows: readonly TaskRow[]): Record<WorkItemStatus, number> {
  const counts = Object.fromEntries(TASK_STATUSES.map(status => [status, 0])) as Record<WorkItemStatus, number>;
  for (const row of rows) counts[row.item.status]++;
  return counts;
}
export function reconcileSelection(selected: ReadonlySet<string>, rows: readonly TaskRow[]): Set<string> {
  return new Set(rows.filter(row => selected.has(row.key)).map(row => row.key));
}
export function visibleRange(count: number, scrollTop: number, viewport: number, rowHeight = 40, overscan = 4) {
  const height = Math.max(1, rowHeight);
  const start = Math.max(0, Math.min(count, Math.floor(Math.max(0, scrollTop) / height) - overscan));
  const end = Math.max(start, Math.min(count, Math.ceil((Math.max(0, scrollTop) + Math.max(0, viewport)) / height) + overscan));
  return { start, end, offset: start * height, totalHeight: count * height };
}
export function moveActiveIndex(index: number, key: string, count: number): number {
  if (!count) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return Math.max(0, Math.min(count - 1, index + (key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0)));
}
