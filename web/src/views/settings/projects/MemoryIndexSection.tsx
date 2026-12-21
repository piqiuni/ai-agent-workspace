import { useState } from 'react';
import { Search } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type LogicalProject,
  type MemoryIndexResponse,
} from '../../../lib/api';
import { FieldError, Spinner } from '../../../components/ui';
import { tNow, useT } from '../../../i18n/store';
import {
  isWorkspaceScopeError,
  localizedWorkspaceError,
} from '../../../lib/workspaceVerification';
import '../../../i18n/settingsCatalogs';

export function MemoryIndexSection({
  projects,
  hosts,
}: {
  projects: LogicalProject[];
  hosts: Host[];
}) {
  const { t } = useT();
  const [memoryIndexQuery, setMemoryIndexQuery] = useState({
    projectId: '',
    hostId: '',
    provider: '',
    q: '',
  });
  const [memoryIndex, setMemoryIndex] = useState<MemoryIndexResponse | null>(null);
  const [memoryIndexBusy, setMemoryIndexBusy] = useState(false);
  const [memoryIndexError, setMemoryIndexError] = useState('');

  const searchMemoryIndex = async () => {
    setMemoryIndexBusy(true);
    setMemoryIndexError('');
    try {
      const result = await api.memoryIndex({
        projectId: memoryIndexQuery.projectId || undefined,
        hostId: memoryIndexQuery.hostId || undefined,
        provider: memoryIndexQuery.provider || undefined,
        q: memoryIndexQuery.q.trim() || undefined,
      });
      setMemoryIndex(result);
    } catch (cause) {
      setMemoryIndex(null);
      setMemoryIndexError(messageOf(cause, t('settings.projects.error.memoryIndex')));
    } finally {
      setMemoryIndexBusy(false);
    }
  };

  return (
    <>
      <div className="project-settings-subhead">{t('settings.projects.memoryIndex')}</div>
      <div className="memory-index-toolbar">
        <input
          value={memoryIndexQuery.q}
          placeholder={t('settings.projects.keyword')}
          aria-label={t('settings.projects.memoryIndexKeyword')}
          maxLength={100}
          onChange={(event) =>
            setMemoryIndexQuery((current) => ({ ...current, q: event.target.value }))
          }
        />
        <select
          value={memoryIndexQuery.projectId}
          aria-label={t('settings.projects.memoryIndexProject')}
          onChange={(event) =>
            setMemoryIndexQuery((current) => ({ ...current, projectId: event.target.value }))
          }
        >
          <option value="">{t('settings.projects.allProjects')}</option>
          {projects.map((project) => (
            <option value={project.id} key={project.id}>{project.name}</option>
          ))}
        </select>
        <select
          value={memoryIndexQuery.hostId}
          aria-label={t('settings.projects.memoryIndexHost')}
          onChange={(event) =>
            setMemoryIndexQuery((current) => ({ ...current, hostId: event.target.value }))
          }
        >
          <option value="">{t('settings.projects.allHosts')}</option>
          {hosts.map((host) => (
            <option value={host.id} key={host.id}>{host.name}</option>
          ))}
        </select>
        <select
          value={memoryIndexQuery.provider}
          aria-label={t('settings.projects.memoryIndexProvider')}
          onChange={(event) =>
            setMemoryIndexQuery((current) => ({ ...current, provider: event.target.value }))
          }
        >
          <option value="">{t('settings.projects.allProviders')}</option>
          {Array.from(new Set(hosts.flatMap((host) => host.providers ?? [])))
            .sort()
            .map((provider) => (
              <option value={provider} key={provider}>{provider}</option>
            ))}
        </select>
        <button
          type="button"
          className="button button--small"
          disabled={memoryIndexBusy}
          onClick={() => void searchMemoryIndex()}
        >
          {memoryIndexBusy ? <Spinner size={12} /> : <Search size={12} aria-hidden="true" />}
          Search
        </button>
      </div>
      {memoryIndexError ? <FieldError>{memoryIndexError}</FieldError> : null}
      {memoryIndex ? (
        <>
          <div className="memory-index-summary">
            <span>
              {memoryIndex.totals.entriesReturned} of {memoryIndex.totals.entriesMatched} entries
            </span>
            <span className="muted">
              {memoryIndex.totals.workspacesScanned} scanned ·{' '}
              {memoryIndex.totals.skipped} skipped · {memoryIndex.totals.errors} error(s)
            </span>
            {memoryIndex.totals.truncated ? (
              <span className="chip chip--warn">{t('settings.projects.truncated')}</span>
            ) : (
              <span className="chip">{t('settings.projects.readOnly')}</span>
            )}
          </div>
          {memoryIndex.entries.length > 0 ? (
            <div className="memory-index-list">
              {memoryIndex.entries.map((entry) => {
                const projectName =
                  projects.find((project) => project.id === entry.projectId)?.name ??
                  entry.projectId ??
                  'Unassigned';
                return (
                  <div className="memory-index-entry" key={entry.id}>
                    <div className="memory-index-entry-head">
                      <strong>{entry.title}</strong>
                      {entry.status === 'stale' ? (
                        <span className="chip chip--warn">{t('settings.projects.stale')}</span>
                      ) : null}
                    </div>
                    <div className="memory-index-entry-meta">
                      {projectName} · {entry.hostName} · {entry.date} · {entry.appliesTo}
                    </div>
                    <div className="memory-index-entry-source">{entry.source}</div>
                    {entry.summary ? (
                      <div className="memory-index-entry-summary">{entry.summary}</div>
                    ) : null}
                    {entry.staleReason ? (
                      <div className="memory-index-entry-stale">{entry.staleReason}</div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="settings-loading">
              {t('settings.projects.noMatchingMemory')}
            </div>
          )}
          {memoryIndex.sources.some((source) => source.status === 'error') ? (
            <div className="memory-index-errors">
              {memoryIndex.sources
                .filter((source) => source.status === 'error')
                .map((source) => (
                  <div className="memory-index-error" key={source.workspaceId}>
                    <code>{source.workspaceCwd}</code>
                    <span>
                      {source.hostName} · {source.errorCode ?? 'error'} ·{' '}
                      {source.errorCode === 'path_unverified'
                        ? t('common.workspaceError.pathUnverified')
                        : source.errorCode === 'host_offline'
                          ? t('common.workspaceError.hostOffline')
                          : t('common.workspaceStatus.failedDetail')}
                    </span>
                  </div>
                ))}
            </div>
          ) : null}
        </>
      ) : null}
    </>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (isWorkspaceScopeError(cause)) return localizedWorkspaceError(cause, tNow);
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
