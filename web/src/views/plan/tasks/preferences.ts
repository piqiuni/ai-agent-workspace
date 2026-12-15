import { emptyFilter, TASK_STATUSES, type TaskFilter } from './model';

export const TASK_COLUMNS = ['ref', 'title', 'project', 'status', 'priority', 'dueDate', 'labels', 'keyResults'] as const;
export type TaskColumn = typeof TASK_COLUMNS[number];
export interface TaskView {
  name: string;
  mode: 'list' | 'table' | 'board' | 'timeline' | 'calendar' | 'dependencies';
  filter: TaskFilter;
  columns: TaskColumn[];
}
export function defaultTaskView(): TaskView {
  return { name: '', mode: 'table', filter: emptyFilter(), columns: [...TASK_COLUMNS] };
}
export function preferenceKey(userId: string, scope: string): string {
  return `pm-task-views:v1:${JSON.stringify([userId, scope])}`;
}
export function parseTaskView(raw: string | null): TaskView {
  const fallback = defaultTaskView();
  if (!raw || raw.length > 50_000) return fallback;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || value.version !== 1) return fallback;
    const input = value.view;
    if (!input || typeof input !== 'object') return fallback;
    const strings = (entry: unknown): string[] => Array.isArray(entry)
      ? [...new Set(entry.filter((part): part is string => typeof part === 'string' && part.length <= 1024))].slice(0, 500) : [];
    const f = input.filter ?? {};
    const columns = strings(input.columns).filter((column): column is TaskColumn => TASK_COLUMNS.includes(column as TaskColumn));
    return {
      name: typeof input.name === 'string' ? input.name.slice(0, 120) : '',
      mode: ['list', 'table', 'board', 'timeline', 'calendar', 'dependencies'].includes(input.mode) ? input.mode : fallback.mode,
      columns: [...columns, ...TASK_COLUMNS.filter(column => !columns.includes(column))],
      filter: {
        search: typeof f.search === 'string' ? f.search.slice(0, 1024) : '',
        projects: strings(f.projects), labels: strings(f.labels), keyResults: strings(f.keyResults),
        statuses: strings(f.statuses).filter((status): status is TaskFilter['statuses'][number] => TASK_STATUSES.includes(status as TaskFilter['statuses'][number])),
        priorities: strings(f.priorities).filter((priority): priority is TaskFilter['priorities'][number] => ['p0', 'p1', 'p2', 'p3'].includes(priority)),
        due: ['any', 'none', 'overdue', 'dated'].includes(f.due) ? f.due : 'any',
      },
    };
  } catch { return fallback; }
}
export function serializeTaskView(view: TaskView): string {
  return JSON.stringify({ version: 1, view });
}
