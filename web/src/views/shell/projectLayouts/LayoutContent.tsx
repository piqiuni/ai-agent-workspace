import * as React from 'react';
import { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { api, type LogicalProject, type Host, type WorkItem, type GitFileDiff } from '../../../lib/api';
import type { PmRunView } from '../../../lib/api/types/pmRuns';
import { Markdown } from '../../../lib/markdown';
import { GitDiffFileCard } from '../../../components/GitDiffFileCard';
import { useT } from '../../../i18n/store';
import '../../../i18n/pmCatalogs';
import type { LayoutRef } from './model';

export interface LayoutContentProps {
  project: LogicalProject; hosts: readonly Host[]; locator: LayoutRef; items: readonly WorkItem[];
  tracker: string; docs: readonly { path: string }[]; runs: readonly PmRunView[];
  onOpenTask: (item: WorkItem) => void;
  onOpenSession?: (hostId: string, sessionId: string) => void;
}
export function LayoutContent(props: LayoutContentProps) {
  const { t } = useT();
  const { locator, project, items, tracker, docs, runs, hosts } = props;
  const item = locator.kind === 'task' && locator.tracker === tracker ? items.find(row => row.ref === locator.ref) : null;
  const run = locator.kind === 'session' ? runs.find(row => row.id === locator.runId && row.projectId === project.id) : null;
  const workspace = locator.kind === 'diff' ? project.workspaces.find(row => row.id === locator.workspaceId && row.projectId === project.id) : null;
  const host = hosts.find(row => row.id === (workspace?.hostId ?? run?.hostId));
  const available = locator.kind === 'task' ? !!item :
    locator.kind === 'doc' ? docs.some(row => row.path === locator.path) :
    locator.kind === 'session' ? !!run?.sessionId && !!host : !!workspace && !!host && host.kind === 'local';
  const identity = JSON.stringify([project.id, locator, available, host?.id, workspace?.cwd, run?.sessionId]);
  const [result, setResult] = useState<{ identity: string; content: React.ReactNode } | null>(null);
  useEffect(() => {
    if (!available || locator.kind === 'task') return;
    let active = true;
    const load = async () => {
      try {
        let content: React.ReactNode;
        if (locator.kind === 'doc') {
          const response = await api.pmDocContent(project.id, locator.path);
          content = <Markdown source={response.doc.content} />;
        } else if (locator.kind === 'session' && run?.hostId && run.sessionId) {
          const response = await api.session(run.hostId, run.sessionId, { turns: 6 });
          content = <>{response.turns.map(turn => <section key={turn.id}>{turn.items.map(entry =>
            entry.text ? <Markdown key={entry.id} source={entry.text} /> : null)}</section>)}</>;
        } else if (workspace) {
          const response = await api.gitDiff(workspace.hostId, workspace.cwd, 'unstaged');
          content = response.files.length ? response.files.map(file =>
            <ReadOnlyDiff key={file.path} file={file} />) : <p>{t('git.diff.empty')}</p>;
        }
        if (active) setResult({ identity, content });
      } catch {
        if (active) setResult({ identity, content: <p role="status">{t('pm.layout.unavailable')}</p> });
      }
    };
    void load();
    return () => { active = false; };
  }, [identity, t]);
  if (!available) return <p role="status">{t('pm.layout.unavailable')}</p>;
  if (item) return <article><h3>{item.title}</h3><p>{item.ref} · {t(`pm.board.col.${item.status}`)}</p>
    <Markdown source={item.body} /><ul>{item.dod.map((entry, i) => <li key={i}>
      <input type="checkbox" checked={entry.checked} readOnly />{entry.text}</li>)}</ul>
    <button onClick={() => props.onOpenTask(item)}><ExternalLink size={14} />{t('pm.layout.open')}</button></article>;
  return <>{locator.kind === 'session' && run?.hostId && run.sessionId ? <button
    disabled={!props.onOpenSession} onClick={() => props.onOpenSession?.(run.hostId!, run.sessionId!)}>
    <ExternalLink size={14} />{t('pm.layout.open')}</button> : null}
    {result?.identity === identity ? result.content : <p role="status">{t('pm.detail.loading')}</p>}</>;
}

function ReadOnlyDiff({ file }: { file: GitFileDiff }) {
  const [expanded, setExpanded] = useState(true);
  return <GitDiffFileCard file={file} expanded={expanded} onToggle={() => setExpanded(value => !value)} />;
}
