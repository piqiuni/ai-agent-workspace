import * as React from 'react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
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
      <WindowRows mode={mode} rows={subset} columns={['ref', 'title', 'project', 'priority']} selected={selected}
        onToggle={onToggle} onOpen={onOpen} /></section>;
  })}</div>;
  return <WindowRows mode={mode} rows={rows} columns={mode === 'list' ? ['ref', 'title', 'project', 'status'] : columns}
    selected={selected} onToggle={onToggle} onOpen={onOpen} />;
}

function WindowRows({ rows, columns, selected, onToggle, onOpen, mode }: {
  rows: readonly TaskRow[]; columns: TaskColumn[]; selected: ReadonlySet<string>; mode: TaskView['mode'];
  onToggle: (key: string) => void; onOpen: (row: TaskRow) => void;
}) {
  const { t } = useT();
  const viewport = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState(0);
  const [height, setHeight] = useState(480);
  const [active, setActive] = useState(0);
  const [width, setWidth] = useState(0);
  const compact = mode === 'board' || (mode === 'list' && width < 620);
  const rowHeight = compact ? 64 : 40;
  const headerHeight = compact ? 0 : 32;
  const previousHeight = useRef(rowHeight);
  const range = visibleRange(rows.length, scroll, height, rowHeight);
  const gridTemplateColumns = mode === 'list'
    ? '24px 86px minmax(0, 1fr) minmax(90px, 20%) 108px'
    : `28px repeat(${columns.length}, minmax(100px, 1fr))`;
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const measure = () => {
      setHeight(node.clientHeight);
      setWidth(node.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const node = viewport.current;
    const previous = previousHeight.current;
    if (!node || previous === rowHeight) return;
    // Preserve the first visible record, or the active record when it was in view.
    const target = Math.floor(scroll / previous) * rowHeight;
    const wasVisible = active * previous >= scroll && active * previous < scroll + height;
    node.scrollTop = wasVisible
      ? Math.max(target, (active + 1) * rowHeight + headerHeight - height)
      : target;
    setScroll(node.scrollTop);
    previousHeight.current = rowHeight;
  }, [active, height, rowHeight, headerHeight, scroll]);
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
    data-compact={compact} data-mode={mode}
    style={{ '--task-row-height': `${rowHeight}px`, '--task-header-height': `${headerHeight}px` } as React.CSSProperties}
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
          const top = next * rowHeight;
          const bottom = top + rowHeight + headerHeight;
          if (top < node.scrollTop) node.scrollTop = top;
          else if (bottom > node.scrollTop + node.clientHeight) node.scrollTop = bottom - node.clientHeight;
          setScroll(node.scrollTop);
        }
      } else if (event.key === ' ' && rows[active]) { event.preventDefault(); onToggle(rows[active]!.key); }
      else if (event.key === 'Enter' && rows[active]) onOpen(rows[active]!);
    }}>
    {!compact && <div role="row" className="pm-tasks__row pm-tasks__head"
      style={{ gridTemplateColumns }}>
      <span />{columns.map(column => <span key={column} role="columnheader">{t(`pm.tasks.column.${column}`)}</span>)}
    </div>}
    <div className="pm-tasks__spacer" style={{ height: range.totalHeight }}>
      <div style={{ transform: `translateY(${range.offset}px)` }}>
        {rows.slice(range.start, range.end).map((row, offset) => <div key={row.key} role="row"
          aria-rowindex={range.start + offset + 1} aria-selected={selected.has(row.key)}
          className={`pm-tasks__row${active === range.start + offset ? ' pm-tasks__row--active' : ''}`}
          data-task-row={row.key} style={compact ? undefined : { gridTemplateColumns }}>
          <span role="gridcell"><input type="checkbox" checked={selected.has(row.key)}
            aria-label={t('pm.tasks.select', { ref: `${row.projectName}/${row.item.ref}` })}
            onChange={() => onToggle(row.key)} /></span>
          {columns.map(column => <span role="gridcell" key={column} data-column={column} title={String(cell(row, column))}>
            {column === 'title' ? <button onClick={() => onOpen(row)}>{row.item.title}</button> : cell(row, column)}
          </span>)}
        </div>)}
      </div>
    </div>
  </div>;
}
