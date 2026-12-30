import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitBranch, MessageSquare, X } from 'lucide-react';
import { api, type Host, type SessionSummary, type TaskWorkspace, type Workspace } from '../../lib/api';
import type { GitWorktreeEntry } from '../../lib/api/git';
import { IconButton } from '../../components/ui';
import { AgentProviderBadge } from '../../components/AgentProviderBadge';
import { sanitizeSessionDisplayTitle } from '../../lib/sessionTitle';
import { normalizeWorkspacePath } from '../../lib/workspaceTabs';
import { useT } from '../../i18n/store';
import '../../i18n/uxOverhaulCatalogs';

interface UnboundWorktreeItem {
  hostId: string;
  hostName: string;
  projectCwd: string;
  entry: GitWorktreeEntry;
}

export interface WorkspaceImportDialogProps {
  hosts: readonly Host[];
  workspaces: readonly Workspace[];
  taskWorkspaces: readonly TaskWorkspace[];
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>;
  hostFilter: string;
  onClose: () => void;
}

function norm(raw: string | null | undefined): string {
  return normalizeWorkspacePath(raw).toLowerCase();
}

export function WorkspaceImportDialog({
  hosts,
  workspaces,
  taskWorkspaces,
  sessionsByHost,
  hostFilter,
  onClose,
}: WorkspaceImportDialogProps) {
  const { t } = useT();
  const [tab, setTab] = useState<'worktrees' | 'sessions'>('worktrees');
  const [worktrees, setWorktrees] = useState<UnboundWorktreeItem[]>([]);
  const [loadingWt, setLoadingWt] = useState(true);
  const [selectedWt, setSelectedWt] = useState<Set<string>>(() => new Set());
  const [selectedSessions, setSelectedSessions] = useState<Set<string>>(() => new Set());
  const [targetTaskId, setTargetTaskId] = useState<string>('__new__');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const hostById = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);
  const activeTasks = useMemo(
    () => taskWorkspaces.filter((tw) => !tw.archived && (hostFilter === 'all' || tw.hostId === hostFilter)),
    [taskWorkspaces, hostFilter],
  );
  const boundSessionKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const tw of taskWorkspaces) {
      for (const s of tw.sessions) keys.add(`${s.hostId}:${s.sessionId}`);
    }
    return keys;
  }, [taskWorkspaces]);

  const standaloneSessions = useMemo(() => {
    const items: Array<{ hostId: string; hostName: string; session: SessionSummary }> = [];
    for (const host of hosts) {
      if (hostFilter !== 'all' && host.id !== hostFilter) continue;
      for (const session of sessionsByHost.get(host.id) ?? []) {
        if (session.archived === true) continue;
        if (boundSessionKeys.has(`${host.id}:${session.id}`)) continue;
        items.push({ hostId: host.id, hostName: host.name, session });
      }
    }
    return items.sort((a, b) => (b.session.updatedAt ?? 0) - (a.session.updatedAt ?? 0)).slice(0, 80);
  }, [boundSessionKeys, hostFilter, hosts, sessionsByHost]);

  useEffect(() => {
    let active = true;
    const boundWtKeys = new Set(
      taskWorkspaces
        .filter((tw) => tw.worktreePath)
        .map((tw) => `${tw.hostId}::${norm(tw.worktreePath)}`),
    );
    const seen = new Set<string>();
    const roots = workspaces.filter((ws) => hostFilter === 'all' || ws.hostId === hostFilter);
    void (async () => {
      setLoadingWt(true);
      const found: UnboundWorktreeItem[] = [];
      for (const ws of roots) {
        if (!ws.cwd) continue;
        const rootKey = `${ws.hostId}::${norm(ws.cwd)}`;
        if (seen.has(rootKey)) continue;
        seen.add(rootKey);
        try {
          const res = await api.gitWorktrees(ws.hostId, ws.cwd);
          for (const entry of res.worktrees) {
            if (entry.isMain || entry.bare || entry.prunable || entry.locked) continue;
            const wtKey = `${ws.hostId}::${norm(entry.path)}`;
            if (boundWtKeys.has(wtKey) || seen.has(wtKey)) continue;
            seen.add(wtKey);
            found.push({
              hostId: ws.hostId,
              hostName: hostById.get(ws.hostId)?.name ?? ws.hostId,
              projectCwd: res.repoRoot ?? ws.cwd,
              entry,
            });
          }
        } catch {
          /* skip unreachable or non-git workspaces */
        }
      }
      if (active) {
        setWorktrees(found);
        setLoadingWt(false);
      }
    })();
    return () => { active = false; };
  }, [hostById, hostFilter, taskWorkspaces, workspaces]);

  const toggleKey = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleImport = async () => {
    setBusy(true);
    setError('');
    try {
      let count = 0;
      if (tab === 'worktrees') {
        for (const item of worktrees) {
          const key = `${item.hostId}::${item.entry.path}`;
          if (!selectedWt.has(key)) continue;
          const label = item.entry.branch || item.entry.path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || 'Worktree';
          await api.createTaskWorkspace({
            hostId: item.hostId,
            projectCwd: item.projectCwd,
            title: label,
            worktreePath: item.entry.path,
            branchName: item.entry.branch,
          });
          count += 1;
        }
      } else {
        const picked = standaloneSessions.filter((entry) =>
          selectedSessions.has(`${entry.hostId}:${entry.session.id}`),
        );
        for (const entry of picked) {
          const provider = entry.session.provider ?? 'codex';
          if (targetTaskId === '__new__') {
            const title = sanitizeSessionDisplayTitle(entry.session.customTitle || entry.session.title, {
              cwd: entry.session.cwd,
              untitledLabel: t('common.label.untitledSession'),
            });
            await api.createTaskWorkspace({
              hostId: entry.hostId,
              projectCwd: entry.session.cwd || '/',
              title,
              initialSessions: [{ hostId: entry.hostId, sessionId: entry.session.id, provider }],
            });
          } else {
            await api.updateTaskWorkspaceSession(targetTaskId, {
              action: 'bind',
              hostId: entry.hostId,
              sessionId: entry.session.id,
              provider,
            });
          }
          count += 1;
        }
      }
      if (count > 0) window.dispatchEvent(new Event('task-workspace-binding-changed'));
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const selectionCount = tab === 'worktrees' ? selectedWt.size : selectedSessions.size;

  return createPortal(
    <div className="dialog-layer" role="presentation">
      <div className="dialog task-ws-dialog" role="dialog" aria-modal="true" aria-label={t('workspace.import.title')} data-testid="workspace-import-dialog">
        <header className="dialog-head">
          <h2>{t('workspace.import.title')}</h2>
          <IconButton icon={X} disabled={busy} label={t('common.action.close')} onClick={onClose} />
        </header>
        <div className="dialog-body">
          <div className="dialog-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'worktrees'} className={`button button--small${tab === 'worktrees' ? ' button--accent' : ''}`} onClick={() => setTab('worktrees')}>
              <GitBranch size={12} aria-hidden="true" />
              <span>{t('workspace.import.worktreesTab')}</span>
            </button>
            <button type="button" role="tab" aria-selected={tab === 'sessions'} className={`button button--small${tab === 'sessions' ? ' button--accent' : ''}`} onClick={() => setTab('sessions')}>
              <MessageSquare size={12} aria-hidden="true" />
              <span>{t('workspace.import.sessionsTab')}</span>
            </button>
          </div>

          {error ? <p role="alert">{error}</p> : null}

          {tab === 'worktrees' ? (
            <div className="ws-import-list">
              {loadingWt ? <p className="muted">{t('rail.empty.loadingSessions')}</p> : worktrees.length === 0 ? (
                <p className="muted">{t('workspace.import.emptyWorktrees')}</p>
              ) : worktrees.map((item) => {
                const key = `${item.hostId}::${item.entry.path}`;
                return (
                  <label key={key} className="ws-import-row">
                    <input type="checkbox" checked={selectedWt.has(key)} onChange={() => toggleKey(setSelectedWt, key)} />
                    <span>{item.entry.branch ?? item.entry.head?.slice(0, 8) ?? 'HEAD'}</span>
                    <span className="ws-import-row__meta" title={item.entry.path}>{item.hostName} · {item.entry.path}</span>
                  </label>
                );
              })}
            </div>
          ) : (
            <>
              <label className="field">
                <span>{t('workspace.import.targetTask')}</span>
                <select value={targetTaskId} onChange={(e) => setTargetTaskId(e.target.value)}>
                  <option value="__new__">{t('workspace.import.newTaskOption')}</option>
                  {activeTasks.map((tw) => (
                    <option key={tw.id} value={tw.id}>{tw.title}</option>
                  ))}
                </select>
              </label>
              <div className="ws-import-list">
                {standaloneSessions.length === 0 ? (
                  <p className="muted">{t('workspace.import.emptySessions')}</p>
                ) : standaloneSessions.map(({ hostId, hostName, session }) => {
                  const key = `${hostId}:${session.id}`;
                  const title = sanitizeSessionDisplayTitle(session.customTitle || session.title, {
                    fallbackText: session.preview,
                    cwd: session.cwd,
                    untitledLabel: t('common.label.untitledSession'),
                  });
                  return (
                    <label key={key} className="ws-import-row">
                      <input type="checkbox" checked={selectedSessions.has(key)} onChange={() => toggleKey(setSelectedSessions, key)} />
                      <AgentProviderBadge session={session} compact />
                      <span>{title}</span>
                      <span className="ws-import-row__meta">{hostName}</span>
                    </label>
                  );
                })}
              </div>
            </>
          )}

          <div className="dialog-foot">
            <button type="button" className="button button--small" disabled={busy} onClick={onClose}>
              {t('common.action.cancel')}
            </button>
            <button type="button" className="button button--small button--accent" disabled={busy || selectionCount === 0} onClick={() => void handleImport()}>
              {t('workspace.import.importSelected')} ({selectionCount})
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
