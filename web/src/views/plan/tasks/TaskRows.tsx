import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../../i18n/store';
import { moveActiveIndex, TASK_STATUSES, visibleRange, type TaskRow } from './model';
import { type TaskColumn, type TaskView } from './preferences';

export function TaskRows({ rows, mode, columns, selected, onToggle, onOpen }: {
  rows: readonly TaskRow[]; mode: TaskView['mode']; columns: TaskColumn[];
  selected: ReadonlySet<string>; onToggle: (key: string) => void; onOpen: (row: TaskRow) => void;
}) {
  const { t } = useT();
  if (mode === 'board') return <div className="pm-tasks__board">{TASK_STATUSES.map(status => {
    const subset = rows.filter(row => row.item.status === status);
    return <section key={status}><h4>{t(`pm.board.col.${status}`)} <output>{subset.length}</output></h4>
      <WindowRows rows={subset} columns={['ref', 'title', 'project', 'priority']} selected={selected}
        onToggle={onToggle} onOpen={onOpen} /></section>;
  })}</div>;
  return <WindowRows rows={rows} columns={mode === 'list' ? ['ref', 'title', 'project', 'status'] : columns}
    selected={selected} onToggle={onToggle} onOpen={onOpen} />;
}

function WindowRows({ rows, columns, selected, onToggle, onOpen }: {
  rows: readonly TaskRow[]; columns: TaskColumn[]; selected: ReadonlySet<string>;
  onToggle: (key: string) => void; onOpen: (row: TaskRow) => void;
}) {
  const { t } = useT();
  const viewport = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState(0);
  const [height, setHeight] = useState(480);
  const [active, setActive] = useState(0);
  const range = visibleRange(rows.length, scroll, height);
  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const observer = new ResizeObserver(() => setHeight(node.clientHeight));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { setActive(index => Math.min(Math.max(0, rows.length - 1), index)); }, [rows.length]);
  const cell = (row: TaskRow, column: TaskColumn) => {
    const item = row.item;
    switch (column) {
      case 'project': return row.projectName;
      case 'status': return t(`pm.board.col.${item.status}`);
      case 'priority': return item.priority.toUpperCase();
      case 'dueDate': return item.dueDate ?? '';
      case 'labels': return item.labels?.join(', ') ?? '';
      case 'keyResults': return item.keyResultRefs?.join(', ') ?? '';
      default: return item[column];
    }
  };
  return <div className="pm-tasks__window" ref={viewport} tabIndex={0} role="grid"
    aria-label={t('pm.tasks.results')} aria-rowcount={rows.length} data-task-window
    onScroll={event => setScroll(event.currentTarget.scrollTop)}
    onKeyDown={event => {
      if (event.target !== event.currentTarget) return;
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const next = moveActiveIndex(active, event.key, rows.length);
        setActive(next);
        if (next >= 0 && viewport.current) {
          const node = viewport.current;
          if (next * 40 < node.scrollTop) node.scrollTop = next * 40;
          else if ((next + 1) * 40 + 32 > node.scrollTop + node.clientHeight) node.scrollTop = (next + 1) * 40 + 32 - node.clientHeight;
        }
      } else if (event.key === ' ' && rows[active]) { event.preventDefault(); onToggle(rows[active]!.key); }
      else if (event.key === 'Enter' && rows[active]) onOpen(rows[active]!);
    }}>
    <div role="row" className="pm-tasks__row pm-tasks__head"
      style={{ gridTemplateColumns: `28px repeat(${columns.length}, minmax(100px, 1fr))`, minWidth: 'max-content' }}>
      <span />{columns.map(column => <span key={column} role="columnheader">{t(`pm.tasks.column.${column}`)}</span>)}
    </div>
    <div className="pm-tasks__spacer" style={{ height: range.totalHeight }}>
      <div style={{ transform: `translateY(${range.offset}px)` }}>
        {rows.slice(range.start, range.end).map((row, offset) => <div key={row.key} role="row"
          aria-rowindex={range.start + offset + 1} aria-selected={selected.has(row.key)}
          className={`pm-tasks__row${active === range.start + offset ? ' pm-tasks__row--active' : ''}`}
          data-task-row={row.key} style={{ gridTemplateColumns: `28px repeat(${columns.length}, minmax(100px, 1fr))` }}>
          <span role="gridcell"><input type="checkbox" checked={selected.has(row.key)}
            aria-label={t('pm.tasks.select', { ref: `${row.projectName}/${row.item.ref}` })}
            onChange={() => onToggle(row.key)} /></span>
          {columns.map(column => <span role="gridcell" key={column} title={String(cell(row, column))}>
            {column === 'title' ? <button onClick={() => onOpen(row)}>{row.item.title}</button> : cell(row, column)}
          </span>)}
        </div>)}
      </div>
    </div>
  </div>;
}
