import * as React from 'react';
import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useT } from '../../../../i18n/store';
import '../../../../i18n/timeViewCatalogs';
import { moveActiveIndex, visibleRange, type TaskRow } from '../model';
import { calendarDay, moveWindow, validDay, windowDays } from './dates';
import { dependencyStates } from './dependencies';

export function TimeViews({ rows, mode, onOpen }: {
  rows: readonly TaskRow[]; mode: 'timeline' | 'calendar' | 'dependencies'; onOpen: (row: TaskRow) => void;
}) {
  const { t } = useT();
  const [anchor, setAnchor] = useState(() => new Date().toISOString().slice(0, 10));
  const [scale, setScale] = useState<'week' | 'month'>('month');
  const days = windowDays(anchor, scale), first = days[0]!, last = days[days.length - 1]!;
  const entries = useMemo(() => rows.map(row => {
    const start = calendarDay(row.item.startDate, row.timeZone);
    const due = calendarDay(row.item.dueDate, row.timeZone);
    if (start && due && start > due) return { row, start: null, end: null };
    return { row, start: start ?? due, end: due ?? start };
  }), [rows]);
  const states = useMemo(() => dependencyStates(rows), [rows]);
  const planned = entries.filter(entry => entry.start && entry.end && entry.start <= last && entry.end >= first);
  const plannedByKey = new Map(planned.map(entry => [entry.row.key, entry]));
  const unplanned = entries.filter(entry => !entry.start);
  const open = (row: TaskRow) => onOpen(row);
  return <section className="pm-time" data-testid={`task-${mode}`}>
    {mode !== 'dependencies' ? <div className="pm-time__toolbar">
      <button title={t('pm.time.previous')} aria-label={t('pm.time.previous')} onClick={() => setAnchor(moveWindow(anchor, scale, -1))}><ChevronLeft size={16} /></button>
      <input type="date" aria-label={t('pm.time.anchor')} value={anchor} onChange={event => { if (validDay(event.target.value)) setAnchor(event.target.value); }} />
      <button title={t('pm.time.next')} aria-label={t('pm.time.next')} onClick={() => setAnchor(moveWindow(anchor, scale, 1))}><ChevronRight size={16} /></button>
      <select aria-label={t('pm.tasks.mode')} value={scale} onChange={event => setScale(event.target.value as typeof scale)}>
        <option value="week">{t('pm.time.week')}</option><option value="month">{t('pm.time.month')}</option>
      </select>
      <output>{first} / {last}</output>
    </div> : null}
    {mode === 'calendar' ? <div className="pm-time__calendar">{days.map(day => {
      // Each task appears once, on its first visible day, even across month boundaries.
      const matches = planned.filter(entry => (entry.start! < first ? first : entry.start) === day);
      return <section key={day}><h4><time dateTime={day} title={day}>{day.slice(5)}</time>
        {matches.length > 0 && <output>{matches.length}</output>}</h4>
        {matches.length > 0 && <CompactRows rows={matches.map(entry => entry.row)} onOpen={open} />}</section>;
    })}</div> : null}
    {mode === 'timeline' ? <CompactRows rows={planned.map(entry => entry.row)} onOpen={open} render={row => {
      const entry = plannedByKey.get(row.key)!;
      const start = Math.max(0, days.findIndex(day => day >= entry.start!));
      const end = entry.end! >= last ? days.length : Math.max(start + 1, days.findIndex(day => day > entry.end!));
      return <span className="pm-time__dates">{entry.start} / {entry.end}
        <span className="pm-time__track"><span style={{ marginInlineStart: `${start / days.length * 100}%`, width: `${(end - start) / days.length * 100}%` }} /></span>
      </span>;
    }} /> : null}
    {mode === 'dependencies' ? <CompactRows rows={rows} onOpen={open} render={row => {
      const state = states.get(row.key)!;
      return <span className="pm-time__deps" style={{ paddingInlineStart: state.level * 8 }}>
        {state.dependencies.map(key => states.get(key)!.row.item.ref).join(', ')}
        {state.cycle ? ` · ${t('pm.time.cycle')}` : ''}
        {state.blocked ? ` · ${t('pm.time.blocked')}` : ''}
        {state.unknown.length ? ` · ${t('pm.time.unknown')}: ${state.unknown.join(', ')}` : ''}
      </span>;
    }} /> : null}
    {mode !== 'dependencies' ? <section><h4>{t('pm.time.unplanned')} <output>{unplanned.length}</output></h4>
      <CompactRows rows={unplanned.map(entry => entry.row)} onOpen={open} /></section> : null}
  </section>;
}

function CompactRows({ rows, onOpen, render }: {
  rows: readonly TaskRow[]; onOpen: (row: TaskRow) => void; render?: (row: TaskRow) => React.ReactNode;
}) {
  const { t } = useT();
  const [scroll, setScroll] = useState(0), [active, setActive] = useState(0);
  const range = visibleRange(rows.length, scroll, 240, 56, 2);
  if (!rows.length) return <p className="pm-time__empty">{t('pm.time.empty')}</p>;
  return <div className="pm-time__window" role="list" tabIndex={0} aria-label={t('pm.tasks.results')}
    onScroll={event => setScroll(event.currentTarget.scrollTop)} onKeyDown={event => {
      if (event.target !== event.currentTarget) return;
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault(); const next = moveActiveIndex(active, event.key, rows.length);
        setActive(next); event.currentTarget.scrollTop = Math.max(0, next * 56 - 112);
      } else if (event.key === 'Enter' && rows[active]) onOpen(rows[active]!);
    }}>
    <div style={{ height: range.totalHeight, position: 'relative' }}>
      <div style={{ transform: `translateY(${range.offset}px)` }}>{rows.slice(range.start, range.end).map(row =>
        <div role="listitem" key={row.key} className="pm-time__row" data-active={rows[active]?.key === row.key} data-time-task={row.key}>
          <button title={`${row.projectName} / ${row.item.ref}: ${row.item.title}`} onClick={() => onOpen(row)}>
            <span>{row.item.title}</span><small>{row.projectName} / {row.item.ref}</small>
          </button>{render?.(row)}
        </div>)}</div>
    </div>
  </div>;
}
