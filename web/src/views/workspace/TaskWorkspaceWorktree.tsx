import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitBranch, RefreshCw, Settings, Trash2, X } from 'lucide-react';
import { api, type TaskWorkspace } from '../../lib/api';
import type { TaskWorkspaceGitContext } from '../../lib/api/taskWorkspaces';
import type { GitWorktreeEntry } from '../../lib/api/git';
import { IconButton } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/uxOverhaulCatalogs';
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

export function TaskWorkspaceWorktreeDialog({
  workspace,
  onClose,
  returnFocusRef,
}: {
  workspace: TaskWorkspace;
  onClose: () => void;
  returnFocusRef?: { current: HTMLElement | null };
}) {
  const { t } = useT();
  const [context, setContext] = useState<TaskWorkspaceGitContext>();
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
    const revision = ++generation.current;
    const previousFocus =
      returnFocusRef?.current?.querySelector<HTMLButtonElement>('button') ??
      returnFocusRef?.current ??
      (document.activeElement as HTMLElement | null);
    setConfirmed(false); setError(''); setTarget('');
    void refresh();
    void api.gitWorktrees(current.hostId, current.projectCwd)
      .then(result => { if (generation.current === revision) setEntries(result.worktrees.filter(item => !item.isMain && !item.locked && !item.prunable && !item.bare)); })
      .catch(cause => { if (generation.current === revision) setError(isWorkspaceScopeError(cause) ? localizedWorkspaceError(cause, t) : String(cause.message ?? cause)); });
    dialog.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busyRef.current) onClose();
      if (event.key !== 'Tab') return;
      const nodes = dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)');
      if (!nodes?.length) return;
      const first = nodes[0]; const last = nodes[nodes.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    window.addEventListener('keydown', escape);
    return () => { generation.current++; window.removeEventListener('keydown', escape); previousFocus?.focus(); };
  }, [current.id]);
  async function change(action: 'bind' | 'cleanup' | 'unbind', create = false, overrideTarget?: string) {
    setBusy(true); setError('');
    try {
      let selected = overrideTarget ?? target;
      if (create) {
        // A successfully created checkout is retained if binding fails; never create it twice.
        const baseBranch = context?.branch ?? current.branchName ?? undefined;
        const created = await api.gitCreateWorktree(current.hostId, {
          cwd: current.projectCwd,
          branchName: branch || undefined,
          baseBranch,
        });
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
      onClose();
    } catch (cause) { setError(isWorkspaceScopeError(cause) ? localizedWorkspaceError(cause, t) : cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  const blocked = busy || current.sessions.length > 0 || !confirmed ||
    (current.worktreePath !== null && context?.state !== 'clean');
  return createPortal(<div className="dialog-layer" role="presentation">
    <div ref={dialog} className="dialog task-ws-dialog" role="dialog" aria-modal="true" aria-label={t('workspace.worktree.manage')}>
      <header className="dialog-head"><h2>{current.title}</h2>
        <IconButton icon={X} disabled={busy} label={t('common.action.close')} onClick={onClose} />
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
          <button className="button button--small" type="button" disabled={blocked || !branch.trim()} onClick={() => void change('bind', true)}>{t('workspace.worktree.createDerived')}</button>
          <button className="button button--small" type="button" disabled={blocked || !current.worktreePath} onClick={() => void change('unbind')}>{t('workspace.worktree.unbind')}</button>
          <button className="button button--small" type="button" disabled={blocked || !current.worktreePath} onClick={() => void change('cleanup')}><Trash2 size={13} />{t('workspace.worktree.cleanup')}</button>
        </div>
        {(context?.repoWorktrees?.length || context?.branches?.length) ? (
          <section className="task-ws-repo-worktrees" data-testid="task-ws-repo-worktrees">
            <strong>{t('workspace.worktree.repoListTitle')}</strong>
            {context?.repoWorktrees?.map((wt) => (
              <div key={wt.path} className="task-ws-repo-worktrees__row">
                <GitBranch size={11} aria-hidden="true" />
                <span>{wt.branch ?? wt.head?.slice(0, 8) ?? 'HEAD'}</span>
                {wt.isMain ? <span className="canvas-chip">{t('workspace.worktree.mainBadge')}</span> : null}
                <span className="ws-import-row__meta" title={wt.path}>{wt.path}</span>
                {!wt.isMain && !wt.locked && !wt.prunable && !wt.bare && wt.path !== current.worktreePath ? (
                  <button
                    type="button"
                    className="button button--small"
                    disabled={blocked}
                    onClick={() => void change('bind', false, wt.path)}
                  >
                    {t('workspace.worktree.bindThis')}
                  </button>
                ) : null}
              </div>
            ))}
            {context?.branches?.length ? (
              <>
                <span className="ws-import-row__meta">{t('workspace.worktree.branchOnlyTitle')}</span>
                <div className="task-ws-repo-worktrees__row">
                  {context.branches.map((br) => (
                    <span key={br.name} className={br.current ? 'canvas-chip canvas-chip--ok' : 'canvas-chip'} title={br.worktreePath ?? undefined}>
                      {br.name}
                    </span>
                  ))}
                </div>
              </>
            ) : null}
          </section>
        ) : null}
      </div>
    </div>
  </div>, document.body);
}

export function TaskWorkspaceWorktreeControl({ workspace }: { workspace: TaskWorkspace }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLSpanElement>(null);
  return <>
    <span className="task-ws-worktree-control">
      <span ref={trigger}><IconButton icon={Settings} iconSize={12} label={t('workspace.worktree.manage')} onClick={() => setOpen(true)} /></span>
    </span>
    {open ? <TaskWorkspaceWorktreeDialog workspace={workspace} onClose={() => setOpen(false)} returnFocusRef={trigger} /> : null}
  </>;
}
