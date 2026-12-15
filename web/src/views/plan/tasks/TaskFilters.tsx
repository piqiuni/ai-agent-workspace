import * as React from 'react';
import { ArrowDown, ArrowUp, Columns3, Kanban, List, Save, Calendar, GitBranch, GanttChart } from 'lucide-react';
import '../../../i18n/timeViewCatalogs';
import { useT } from '../../../i18n/store';
import { TASK_STATUSES, type TaskFilter, type TaskProject } from './model';
import { type TaskView } from './preferences';

export function TaskFilters({ view, projects, update, onSave }: {
  view: TaskView; projects: readonly TaskProject[];
  update: (view: TaskView) => void; onSave: () => void;
}) {
  const { t } = useT();
  const filter = (patch: Partial<TaskFilter>) => update({ ...view, filter: { ...view.filter, ...patch } });
  const values = (event: React.ChangeEvent<HTMLSelectElement>) => [...event.target.selectedOptions].map(option => option.value);
  const items = projects.flatMap(project => project.items);
  return <div className="pm-tasks__filters">
    <div role="group" aria-label={t('pm.tasks.mode')}>{([
      ['list', List], ['table', Columns3], ['board', Kanban],
      ['timeline', GanttChart], ['calendar', Calendar], ['dependencies', GitBranch],
    ] as const).map(([mode, Icon]) => <button key={mode} title={t(`pm.tasks.${mode}`)}
      aria-label={t(`pm.tasks.${mode}`)} aria-pressed={view.mode === mode}
      onClick={() => update({ ...view, mode })}><Icon size={16} /></button>)}</div>
    <input type="search" value={view.filter.search} aria-label={t('pm.board.search')} placeholder={t('pm.board.search')}
      onChange={event => filter({ search: event.target.value })} />
    <details><summary>{t('pm.tasks.filters')}</summary><div className="pm-tasks__filter-fields">
      <label>{t('pm.settings.project')}<select multiple value={view.filter.projects} onChange={event => filter({ projects: values(event) })}>
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
      <label>{t('pm.detail.status')}<select multiple value={view.filter.statuses}
        onChange={event => filter({ statuses: values(event) as TaskFilter['statuses'] })}>
        {TASK_STATUSES.map(status => <option key={status} value={status}>{t(`pm.board.col.${status}`)}</option>)}</select></label>
      <label>{t('pm.board.priority')}<select multiple value={view.filter.priorities}
        onChange={event => filter({ priorities: values(event) as TaskFilter['priorities'] })}>
        {['p0', 'p1', 'p2', 'p3'].map(priority => <option key={priority} value={priority}>{priority.toUpperCase()}</option>)}</select></label>
      <label>{t('pm.tasks.labels')}<select multiple value={view.filter.labels} onChange={event => filter({ labels: values(event) })}>
        {[...new Set(items.flatMap(item => item.labels ?? []))].sort().map(label => <option key={label}>{label}</option>)}</select></label>
      <label>{t('pm.tasks.keyResults')}<select multiple value={view.filter.keyResults} onChange={event => filter({ keyResults: values(event) })}>
        {[...new Set(items.flatMap(item => item.keyResultRefs ?? []))].sort().map(ref => <option key={ref}>{ref}</option>)}</select></label>
      <label>{t('pm.edit.dueDate')}<select value={view.filter.due} onChange={event => filter({ due: event.target.value as TaskFilter['due'] })}>
        {(['any', 'none', 'overdue', 'dated'] as const).map(due => <option key={due} value={due}>{t(`pm.tasks.due.${due}`)}</option>)}</select></label>
    </div></details>
    <details><summary>{t('pm.tasks.columns')}</summary>{view.columns.map((column, index) => <div key={column} className="pm-tasks__column">
      <span>{t(`pm.tasks.column.${column}`)}</span>{([-1, 1] as const).map(direction => <button key={direction}
        title={t(direction === -1 ? 'pm.tasks.moveUp' : 'pm.tasks.moveDown')}
        aria-label={`${t(direction === -1 ? 'pm.tasks.moveUp' : 'pm.tasks.moveDown')} ${t(`pm.tasks.column.${column}`)}`}
        disabled={index + direction < 0 || index + direction >= view.columns.length} onClick={() => {
          const columns = [...view.columns];
          [columns[index], columns[index + direction]] = [columns[index + direction]!, columns[index]!];
          update({ ...view, columns });
        }}>{direction === -1 ? <ArrowUp size={14} /> : <ArrowDown size={14} />}</button>)}</div>)}</details>
    <input value={view.name} maxLength={120} aria-label={t('pm.tasks.viewName')} placeholder={t('pm.tasks.viewName')}
      onChange={event => update({ ...view, name: event.target.value })} />
    <button title={t('pm.tasks.saveView')} aria-label={t('pm.tasks.saveView')} onClick={onSave}><Save size={16} /></button>
  </div>;
}
