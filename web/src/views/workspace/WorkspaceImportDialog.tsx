import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Search, X } from 'lucide-react';
import { api, type Host, type SessionSummary, type TaskWorkspace } from '../../lib/api';
import { IconButton } from '../../components/ui';
import { AgentProviderBadge } from '../../components/AgentProviderBadge';
import { formatRelative } from '../../lib/format';
import { sanitizeSessionDisplayTitle } from '../../lib/sessionTitle';
import { normalizeWorkspacePath } from '../../lib/workspaceTabs';
import { useT } from '../../i18n/store';
import '../../i18n/uxOverhaulCatalogs';

export interface WorkspaceImportDialogProps {
  targetTask: TaskWorkspace;
  hosts: readonly Host[];
  taskWorkspaces: readonly TaskWorkspace[];
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>;
  onClose: () => void;
}

function norm(raw: string | null | undefined): string {
  return normalizeWorkspacePath(raw).toLowerCase();
}

function matchesTaskProjectDir(
  sessionCwd: string | null | undefined,
  task: TaskWorkspace,
): boolean {
  const sc = norm(sessionCwd);
  if (!sc) return false;
  const proj = norm(task.projectCwd);
  const wt = norm(task.worktreePath);
  return Boolean(
    (proj && (sc === proj || sc.startsWith(`${proj}/`))) ||
      (wt && (sc === wt || sc.startsWith(`${wt}/`))),
  );
}

export function WorkspaceImportDialog({
  targetTask,
  hosts,
  taskWorkspaces,
  sessionsByHost,
  onClose,
}: WorkspaceImportDialogProps) {
  const { t } = useT();
  const [query, setQuery] = useState('');
  const [sameProjectOnly, setSameProjectOnly] = useState(true);
  const [selectedSessions, setSelectedSessions] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const hostName = useMemo(
    () => hosts.find((h) => h.id === targetTask.hostId)?.name ?? targetTask.hostId,
    [hosts, targetTask.hostId],
  );

  const boundSessionKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const tw of taskWorkspaces) {
      for (const s of tw.sessions) keys.add(`${s.hostId}:${s.sessionId}`);
    }
    return keys;
  }, [taskWorkspaces]);

  const candidates = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list: SessionSummary[] = [];
    for (const session of sessionsByHost.get(targetTask.hostId) ?? []) {
      if (session.archived === true) continue;
      if (boundSessionKeys.has(`${targetTask.hostId}:${session.id}`)) continue;
      if (sameProjectOnly && !matchesTaskProjectDir(session.cwd, targetTask)) continue;
      if (needle) {
        const hay = `${session.customTitle ?? ''} ${session.title ?? ''} ${session.preview ?? ''} ${session.cwd ?? ''}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      list.push(session);
    }
    return list.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 100);
  }, [boundSessionKeys, query, sameProjectOnly, sessionsByHost, targetTask]);

  const toggleSession = (sessionId: string) => {
    setSelectedSessions((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const handleImport = async () => {
    if (selectedSessions.size === 0) return;
    setBusy(true);
    setError('');
    try {
      const chosen = candidates.filter((s) => selectedSessions.has(s.id));
      for (const session of chosen) {
        await api.updateTaskWorkspaceSession(targetTask.id, {
          action: 'bind',
          hostId: targetTask.hostId,
          sessionId: session.id,
          provider: session.provider ?? 'codex',
        });
      }
      if (chosen.length > 0) {
        window.dispatchEvent(new Event('task-workspace-binding-changed'));
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div className="dialog-layer" role="presentation">
      <div
        className="dialog task-ws-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('workspace.import.toTaskTitle', { title: targetTask.title })}
        data-testid="workspace-import-dialog"
      >
        <header className="dialog-head">
          <h2>{t('workspace.import.toTaskTitle', { title: targetTask.title })}</h2>
          <IconButton icon={X} disabled={busy} label={t('common.action.close')} onClick={onClose} />
        </header>
        <div className="dialog-body">
          <div className="ws-import-controls">
            <label className="ws-import-search">
              <Search size={12} aria-hidden="true" />
              <input
                type="search"
                value={query}
                placeholder={t('workspace.import.searchPlaceholder')}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <label className="ws-import-filter-row">
              <input
                type="checkbox"
                checked={sameProjectOnly}
                onChange={(e) => setSameProjectOnly(e.target.checked)}
              />
              <span>{t('workspace.import.sameProjectOnly')}</span>
            </label>
          </div>

          {error ? <p role="alert">{error}</p> : null}

          <div className="ws-import-list">
            {candidates.length === 0 ? (
              <p className="muted">
                {query.trim()
                  ? t('workspace.import.noMatchingSessions')
                  : t('workspace.import.emptySessions')}
              </p>
            ) : (
              candidates.map((session) => {
                const title = sanitizeSessionDisplayTitle(session.customTitle || session.title, {
                  fallbackText: session.preview,
                  cwd: session.cwd,
                  untitledLabel: t('common.label.untitledSession'),
                });
                return (
                  <label key={session.id} className="ws-import-row">
                    <input
                      type="checkbox"
                      checked={selectedSessions.has(session.id)}
                      onChange={() => toggleSession(session.id)}
                    />
                    <AgentProviderBadge session={session} compact />
                    <span>{title}</span>
                    <span className="ws-import-row__meta" title={session.cwd ?? undefined}>
                      {session.updatedAt ? formatRelative(session.updatedAt) : hostName}
                    </span>
                  </label>
                );
              })
            )}
          </div>

          <div className="dialog-foot">
            <button type="button" className="button button--small" disabled={busy} onClick={onClose}>
              {t('common.action.cancel')}
            </button>
            <button
              type="button"
              className="button button--small button--accent"
              disabled={busy || selectedSessions.size === 0}
              onClick={() => void handleImport()}
            >
              {`${t('workspace.import.importSelected')} (${selectedSessions.size})`}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
