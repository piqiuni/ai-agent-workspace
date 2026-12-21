import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitBranch, RefreshCw, Settings, Trash2, X } from 'lucide-react';
import { api, type TaskWorkspace } from '../../lib/api';
import type { TaskWorkspaceGitContext } from '../../lib/api/taskWorkspaces';
import type { GitWorktreeEntry } from '../../lib/api/git';
import { IconButton } from '../../components/ui';
import { useT } from '../../i18n/store';
import { isWorkspaceScopeError, localizedWorkspaceError } from '../../lib/workspaceVerification';

const queue: Array<() => void> = [];
let running = 0;
const cache = new Map<string, { at: number; value: TaskWorkspaceGitContext }>();
const pending = new Map<string, Promise<TaskWorkspaceGitContext>>();
const contextKey = (workspace: TaskWorkspace) => JSON.stringify([workspace.userId, workspace.id, workspace.worktreePath]);
function pump() {
  while (running < 2 && queue.length) { running++; queue.shift()!(); }
}
function loadContext(workspace: TaskWorkspace, refresh = false): Promise<TaskWorkspaceGitContext> {
  const id = workspace.id;
  const key = contextKey(workspace);
  const cached = cache.get(key);
  if (!refresh && cached && Date.now() - cached.at < 15_000) return Promise.resolve(cached.value);
  const active = pending.get(key);
  if (active) return active;
  const result = new Promise<TaskWorkspaceGitContext>((resolve, reject) => {
    queue.push(() => {
      void api.taskWorkspaceGitContext(id).then(({ gitContext }) => {
        if (cache.size > 500) cache.delete(cache.keys().next().value!);
        cache.set(key, { at: Date.now(), value: gitContext });
        resolve(gitContext);
      }, reject).finally(() => { running--; pending.delete(key); pump(); });
    });
  });
  pending.set(key, result); pump();
  return result;
}

export function TaskWorkspaceGitLine({ workspace, context }: {
  workspace: TaskWorkspace; context?: TaskWorkspaceGitContext;
}) {
  const { t } = useT();
  const state = context?.state ?? (workspace.worktreePath ? 'unknown' : 'unbound');
  const branch = (context ? context.branch : workspace.branchName) ?? t('workspace.worktree.noBranch');
  const target = context?.path ?? workspace.worktreePath ?? workspace.projectCwd;
  return <span className="task-ws-git" title={`${branch}\n${target}\n${t(`workspace.worktree.${state}`)}`}>
    <GitBranch size={11} aria-hidden="true" />
    <span className="task-ws-git__branch">{branch}</span>
    <span className="task-ws-git__path">{target}</span>
    <span data-git-state={state}>{t(`workspace.worktree.${state}`)}</span>
  </span>;
}

export function TaskWorkspaceWorktreeControl({ workspace }: { workspace: TaskWorkspace }) {
  const { t } = useT();
  const anchor = useRef<HTMLSpanElement>(null);
  const [context, setContext] = useState<TaskWorkspaceGitContext>();
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState(workspace);
  const [entries, setEntries] = useState<GitWorktreeEntry[]>([]);
  const [target, setTarget] = useState('');
  const [branch, setBranch] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLSpanElement>(null);
  const generation = useRef(0);
  const bindingKey = useRef(contextKey(workspace));
  useEffect(() => {
    const key = contextKey(workspace);
    if (key !== bindingKey.current) setContext(undefined);
    bindingKey.current = key;
    setCurrent(workspace);
  }, [workspace]);
  async function refresh(force = true) {
    const revision = generation.current;
    const key = contextKey(current);
    try {
      const value = await loadContext(current, force);
      if (generation.current === revision && bindingKey.current === key) setContext(value);
    }
    catch {
      if (generation.current === revision && bindingKey.current === key) {
        setContext({ state: 'unknown', path: current.worktreePath, branch: current.branchName, changed: null });
      }
    }
  }
  useEffect(() => {
    let alive = true;
    let visible = false;
    const update = () => {
      if (!visible || document.visibilityState === 'hidden') return;
      const key = contextKey(current);
      void loadContext(current).then(value => {
        if (alive && bindingKey.current === key) setContext(value);
      }, () => {});
    };
    const observer = new IntersectionObserver(([entry]) => { visible = entry?.isIntersecting ?? false; update(); });
    if (anchor.current) observer.observe(anchor.current);
    const timer = window.setInterval(update, 15_000);
    window.addEventListener('focus', update);
    return () => { alive = false; observer.disconnect(); window.clearInterval(timer); window.removeEventListener('focus', update); };
  }, [current.id, current.worktreePath]);
  useEffect(() => {
    if (!open) return;
    const revision = ++generation.current;
    const previousFocus = trigger.current?.querySelector<HTMLButtonElement>('button') ?? document.activeElement as HTMLElement | null;
    setConfirmed(false); setError(''); setTarget('');
    void refresh();
    void api.gitWorktrees(current.hostId, current.projectCwd)
      .then(result => { if (generation.current === revision) setEntries(result.worktrees.filter(item => !item.isMain && !item.locked && !item.prunable && !item.bare)); })
      .catch(cause => { if (generation.current === revision) setError(isWorkspaceScopeError(cause) ? localizedWorkspaceError(cause, t) : String(cause.message ?? cause)); });
    dialog.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busyRef.current) setOpen(false);
      if (event.key !== 'Tab') return;
      const nodes = dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)');
      if (!nodes?.length) return;
      const first = nodes[0]; const last = nodes[nodes.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    window.addEventListener('keydown', escape);
    return () => { generation.current++; window.removeEventListener('keydown', escape); previousFocus?.focus(); };
  }, [open]);
  async function change(action: 'bind' | 'cleanup' | 'unbind', create = false) {
    setBusy(true); setError('');
    try {
      let selected = target;
      if (create) {
        // A successfully created checkout is retained if binding fails; never create it twice.
        const created = await api.gitCreateWorktree(current.hostId, { cwd: current.projectCwd, branchName: branch || undefined });
        selected = created.worktreePath;
        setTarget(selected);
        setBranch('');
        const listed = await api.gitWorktrees(current.hostId, current.projectCwd);
        setEntries(listed.worktrees.filter(item => !item.isMain));
      }
      const result = await api.changeTaskWorkspaceWorktree(current.id, {
        action, worktreePath: selected, expectedPath: current.worktreePath, confirmed,
      });
      const bindKey = contextKey(result.taskWorkspace);
      bindingKey.current = bindKey;
      setCurrent(result.taskWorkspace); setConfirmed(false);
      cache.delete(contextKey(current));
      setContext(undefined);
      window.dispatchEvent(new Event('task-workspace-binding-changed'));
      void loadContext(result.taskWorkspace, true).then(value => {
        if (bindingKey.current === bindKey) setContext(value);
      }, () => {});
      setOpen(false);
    } catch (cause) { setError(isWorkspaceScopeError(cause) ? localizedWorkspaceError(cause, t) : cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  const blocked = busy || current.sessions.length > 0 || !confirmed ||
    (current.worktreePath !== null && context?.state !== 'clean');
  return <>
    <span ref={anchor} className="task-ws-worktree-control">
      <TaskWorkspaceGitLine workspace={current} context={context} />
      <span ref={trigger}><IconButton icon={Settings} iconSize={12} label={t('workspace.worktree.manage')} onClick={() => setOpen(true)} /></span>
    </span>
    {open ? createPortal(<div className="dialog-layer" role="presentation">
      <div ref={dialog} className="dialog task-ws-dialog" role="dialog" aria-modal="true" aria-label={t('workspace.worktree.manage')}>
        <header className="dialog-head"><h2>{current.title}</h2>
          <IconButton icon={X} disabled={busy} label={t('common.action.close')} onClick={() => setOpen(false)} />
        </header>
        <div className="dialog-body">
          <TaskWorkspaceGitLine workspace={current} context={context} />
          <IconButton icon={RefreshCw} label={t('workspace.worktree.refresh')} onClick={() => void refresh()} />
          {current.sessions.length ? <p>{t('workspace.worktree.busy')}</p> : null}
          {error ? <p role="alert">{error}</p> : null}
          <label className="field"><span>{t('workspace.worktree.target')}</span>
            <select value={target} onChange={event => setTarget(event.target.value)}>
              <option value="">{t('workspace.worktree.choose')}</option>
              {entries.map(entry => <option key={entry.path} value={entry.path}>{entry.branch ?? entry.head} · {entry.path}</option>)}
            </select>
          </label>
          <label className="field"><span>{t('workspace.taskDialog.branchLabel')}</span>
            <input value={branch} onChange={event => setBranch(event.target.value)} />
          </label>
          <label><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
            {t('workspace.worktree.confirm')}</label>
          <div className="dialog-foot task-ws-worktree-actions">
            <button className="button button--small button--accent" type="button" disabled={blocked || !target} onClick={() => void change('bind')}>{t('workspace.worktree.bind')}</button>
            <button className="button button--small" type="button" disabled={blocked || !branch.trim()} onClick={() => void change('bind', true)}>{t('workspace.worktree.create')}</button>
            <button className="button button--small" type="button" disabled={blocked || !current.worktreePath} onClick={() => void change('unbind')}>{t('workspace.worktree.unbind')}</button>
            <button className="button button--small" type="button" disabled={blocked || !current.worktreePath} onClick={() => void change('cleanup')}><Trash2 size={13} />{t('workspace.worktree.cleanup')}</button>
          </div>
        </div>
      </div>
    </div>, document.body) : null}
  </>;
}
