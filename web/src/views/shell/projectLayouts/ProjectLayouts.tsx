import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { Maximize2, X } from 'lucide-react';
import type { Host, LogicalProject, WorkItem } from '../../../lib/api';
import type { PmRunView } from '../../../lib/api/types/pmRuns';
import { useT } from '../../../i18n/store';
import '../../../i18n/projectLayoutCatalogs';
import { clampSplitRatio, computeKeyboardRatio } from '../../console/useConsoleSplitPane';
import { LayoutContent } from './LayoutContent';
import { emptyLayout, layoutKey, parseLayout, serializeLayout, type LayoutRef } from './model';

export interface ProjectLayoutsProps {
  userId: string; project: LogicalProject | undefined; hosts: readonly Host[];
  tracker: string; items: readonly WorkItem[]; docs: readonly { path: string; title: string }[];
  runs: readonly PmRunView[]; onOpenTask: (item: WorkItem) => void;
  onOpenSession?: (hostId: string, sessionId: string) => void;
}
export function ProjectLayouts(props: ProjectLayoutsProps) {
  return <LayoutScope key={JSON.stringify([props.userId, props.project?.id])} {...props} />;
}
function LayoutScope(props: ProjectLayoutsProps) {
  const { t } = useT();
  const key = layoutKey(props.userId, props.project?.id ?? '');
  const [layout, setLayout] = useState(() => {
    try { return parseLayout(localStorage.getItem(key)); } catch { return emptyLayout(); }
  });
  const [storageError, setStorageError] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const observer = new ResizeObserver(entries => setWidth(entries[0]?.contentRect.width ?? 0));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const update = (next: typeof layout) => {
    setLayout(next);
    try { localStorage.setItem(key, serializeLayout(next)); setStorageError(false); }
    catch { setStorageError(true); }
  };
  const options: { label: string; ref: LayoutRef }[] = [
    ...props.items.map(item => ({ label: `${t('pm.layout.task')}: ${item.ref} ${item.title}`,
      ref: { kind: 'task' as const, ref: item.ref, tracker: props.tracker } })),
    ...props.docs.map(doc => ({ label: `${t('pm.layout.doc')}: ${doc.title}`, ref: { kind: 'doc' as const, path: doc.path } })),
    ...props.runs.filter(run => run.projectId === props.project?.id && run.sessionId
      && props.hosts.some(host => host.id === run.hostId)).map(run => ({
      label: `${t('pm.layout.session')}: ${run.nativeRef} / ${run.sessionId}`,
      ref: { kind: 'session' as const, runId: run.id } })),
    ...(props.project?.workspaces ?? []).filter(workspace => workspace.projectId === props.project?.id
      && props.hosts.some(host => host.id === workspace.hostId)).map(workspace => ({
      label: `${t('pm.layout.diff')}: ${workspace.branch ?? workspace.id}`,
      ref: { kind: 'diff' as const, workspaceId: workspace.id } })),
  ];
  const split = width >= 1000;
  const focus = layout.focus;
  return <div ref={container} className="pm-layout" data-testid="project-layout">
    {storageError ? <p role="status">{t('pm.layout.storage')}</p> : null}
    <div className="pm-layout__focus">{(['primary', 'secondary'] as const).map(pane =>
      <button key={pane} aria-pressed={focus === pane} onClick={() => update({ ...layout, focus: pane })}>
        <Maximize2 size={14} />{t(`pm.layout.${pane}`)}</button>)}</div>
    <div className="pm-layout__panes" data-split={split} style={split
      ? { gridTemplateColumns: `minmax(0,${layout.ratio}fr) 8px minmax(0,${1 - layout.ratio}fr)` } : undefined}>
      {(['primary', 'secondary'] as const).map((pane, index) => <React.Fragment key={pane}>
        {index === 1 && split ? <div role="separator" aria-orientation="vertical"
          aria-label={t('pm.layout.ratio')} aria-valuemin={25} aria-valuemax={75}
          aria-valuenow={Math.round(layout.ratio * 100)} tabIndex={0} className="pm-layout__separator"
          onKeyDown={event => {
            const ratio = computeKeyboardRatio(layout.ratio, event.key, event.shiftKey);
            if (ratio !== null) { event.preventDefault(); update({ ...layout, ratio }); }
          }} onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); }}
          onPointerMove={event => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const bounds = container.current!.getBoundingClientRect();
            update({ ...layout, ratio: clampSplitRatio((event.clientX - bounds.left) / bounds.width) });
          }} onPointerUp={event => event.currentTarget.releasePointerCapture(event.pointerId)} /> : null}
        <section className="pm-layout__pane" hidden={!split && focus !== pane}
          aria-label={t(`pm.layout.${pane}`)} onFocusCapture={() => {
            if (focus !== pane) update({ ...layout, focus: pane });
          }}>
          <header><select aria-label={t(`pm.layout.${pane}`)} value={layout[pane] ? JSON.stringify(layout[pane]) : ''}
            onChange={event => update({ ...layout, [pane]: event.target.value ? JSON.parse(event.target.value) as LayoutRef : null })}>
            <option value="">{t('pm.layout.empty')}</option>
            {layout[pane] && !options.some(option => JSON.stringify(option.ref) === JSON.stringify(layout[pane]))
              ? <option value={JSON.stringify(layout[pane])}>{t('pm.layout.unavailable')}</option> : null}
            {options.map(option => <option key={JSON.stringify(option.ref)} value={JSON.stringify(option.ref)}>{option.label}</option>)}
          </select><button title={t('pm.layout.close')} aria-label={t('pm.layout.close')}
            onClick={() => update({ ...layout, [pane]: null })}><X size={16} /></button></header>
          <div className="pm-layout__content">{!props.project ? <p>{t('pm.layout.unavailable')}</p> :
            layout[pane] ? <LayoutContent key={JSON.stringify(layout[pane])} {...props} project={props.project} locator={layout[pane]} />
              : <p>{t('pm.layout.empty')}</p>}</div>
        </section>
      </React.Fragment>)}
    </div>
  </div>;
}
