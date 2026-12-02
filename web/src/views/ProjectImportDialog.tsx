import { useEffect, useState } from 'react';
import { FolderInput, X } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type LogicalProject,
  type ProjectInfo,
  type ProjectImportResult,
  type SessionSummary,
  type Workspace,
} from '../lib/api';
import {
  defaultImportSelection,
  deriveProjectImportCandidates,
  isSelectableImportCandidate,
  summarizeImportSelection,
  type ProjectImportCandidate,
  type ProjectImportCandidateState,
  type ProjectImportHostGroup,
} from '../lib/projectImport';
import { FieldError, IconButton, Spinner, StatusDot } from '../components/ui';
import { useT } from '../i18n/store';
import type { MessageKey } from '../i18n/types';

const CANDIDATE_STATE_LABELS: Record<ProjectImportCandidateState, MessageKey> = {
  new: 'dialog.projectImport.state.new',
  'registered-unassigned': 'dialog.projectImport.state.registeredUnassigned',
  'partially-imported': 'dialog.projectImport.state.partiallyImported',
  imported: 'dialog.projectImport.state.imported',
};

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function ProjectImportDialog({
  hosts,
  logicalProjects,
  onClose,
  onImported,
}: {
  hosts: Host[];
  logicalProjects: LogicalProject[];
  onClose: () => void;
  onImported: (result: ProjectImportResult) => void;
}) {
  const { t } = useT();
  const [groups, setGroups] = useState<ProjectImportHostGroup[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflicts, setConflicts] = useState<Array<{ hostId: string; cwd: string; reason: string }>>(
    [],
  );
  const [targetMode, setTargetMode] = useState<'new' | 'existing'>('new');
  const [targetProjectId, setTargetProjectId] = useState(logicalProjects[0]?.id ?? '');
  const [name, setName] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void Promise.all([
      api.workspaces(),
      Promise.all(
        hosts
          .filter((host) => host.enabled !== false)
          .map(async (host) => {
            const errors: string[] = [];
            let projects: ProjectInfo[] = [];
            let sessions: SessionSummary[] = [];
            try {
              projects = (await api.projects(host.id)).projects;
            } catch (cause) {
              errors.push(
                messageOf(
                  cause,
                  t('dialog.projectImport.error.hostProjects', { host: host.name }),
                ),
              );
            }
            try {
              sessions = (
                await api.indexedSessions({ host: host.id, archived: 'all', limit: 500 })
              ).sessions;
            } catch (cause) {
              errors.push(
                messageOf(
                  cause,
                  t('dialog.projectImport.error.hostSessions', { host: host.name }),
                ),
              );
            }
            return { hostId: host.id, projects, sessions, error: errors.join(' · ') };
          }),
      ),
    ])
      .then(([workspaceResult, hostResults]) => {
        if (!active) return;
        const projectsByHost = new Map<string, ProjectInfo[]>();
        const sessionsByHost = new Map<string, SessionSummary[]>();
        const errorsByHost = new Map<string, string>();
        for (const result of hostResults) {
          projectsByHost.set(result.hostId, result.projects);
          sessionsByHost.set(result.hostId, result.sessions);
          if (result.error) errorsByHost.set(result.hostId, result.error);
        }
        const derived = deriveProjectImportCandidates({
          hosts,
          projectsByHost,
          sessionsByHost,
          logicalProjects,
          workspaces: workspaceResult.workspaces,
          errorsByHost,
        });
        setGroups(derived.groups);
        setSelected(defaultImportSelection(derived.groups));
      })
      .catch((cause) => {
        if (active) setError(messageOf(cause, t('dialog.projectImport.error.load')));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [hosts, logicalProjects]);

  const summary = summarizeImportSelection(groups, selected);
  const candidates = groups.flatMap((group) => group.candidates);
  const hasSelectable = candidates.some(isSelectableImportCandidate);

  const toggle = (candidate: ProjectImportCandidate) => {
    if (!isSelectableImportCandidate(candidate)) return;
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(candidate.key)) next.delete(candidate.key);
      else next.add(candidate.key);
      return next;
    });
  };

  const submit = async () => {
    if (summary.workspaces.length === 0) {
      setError(t('dialog.projectImport.error.select'));
      return;
    }
    if (targetMode === 'existing' && !targetProjectId) {
      setError(t('dialog.projectImport.error.existing'));
      return;
    }
    setBusy(true);
    setError('');
    setConflicts([]);
    try {
      const result = await api.importProjects({
        targetProjectId: targetMode === 'existing' ? targetProjectId : null,
        name: name.trim() || undefined,
        workspaces: summary.workspaces,
      });
      onImported(result);
      onClose();
    } catch (cause) {
      const payload = cause instanceof ApiError ? cause.payload : null;
      const reported = Array.isArray(payload?.conflicts)
        ? (payload.conflicts as Array<{ hostId: string; cwd: string; reason: string }>)
        : [];
      setConflicts(reported);
      setError(messageOf(cause, t('dialog.projectImport.error.import')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-layer" role="presentation">
      <div
        className="dialog project-import"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-import-title"
      >
        <header className="dialog-head">
          <h2 id="project-import-title">{t('dialog.projectImport.title')}</h2>
          <div className="dialog-head-meta">
            <FolderInput size={13} aria-hidden="true" />
            <span>{t('dialog.projectImport.selected', { count: summary.total })}</span>
          </div>
          <IconButton icon={X} label={t('dialog.projectImport.close')} onClick={onClose} />
        </header>

        <div className="dialog-body project-import-body">
          {loading ? (
            <div className="settings-loading">
              <Spinner />
              {t('dialog.projectImport.loading')}
            </div>
          ) : (
            <>
              <div className="project-import-target">
                <div
                  className="project-import-segmented"
                  role="tablist"
                  aria-label={t('dialog.projectImport.target')}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={targetMode === 'new'}
                    className={targetMode === 'new' ? 'is-active' : ''}
                    onClick={() => setTargetMode('new')}
                  >
                    {t('dialog.projectImport.new')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={targetMode === 'existing'}
                    className={targetMode === 'existing' ? 'is-active' : ''}
                    disabled={logicalProjects.length === 0}
                    onClick={() => setTargetMode('existing')}
                  >
                    {t('dialog.projectImport.existing')}
                  </button>
                </div>
                {targetMode === 'new' ? (
                  <input
                    value={name}
                    maxLength={100}
                    placeholder={t('dialog.projectImport.projectName')}
                    aria-label={t('dialog.projectImport.projectName')}
                    onChange={(event) => setName(event.target.value)}
                  />
                ) : (
                  <select
                    value={targetProjectId}
                    aria-label={t('dialog.projectImport.existing')}
                    onChange={(event) => setTargetProjectId(event.target.value)}
                  >
                    {logicalProjects.map((project) => (
                      <option value={project.id} key={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {groups.length === 0 ? (
                <div className="settings-loading">{t('dialog.projectImport.noHosts')}</div>
              ) : (
                groups.map((group) => (
                  <section className="project-import-host" key={group.hostId}>
                    <header className="project-import-host__head">
                      <StatusDot status={group.status} />
                      <span className="project-import-host__name">{group.hostName}</span>
                      <span className="project-import-host__count">
                        {group.candidates.length}
                      </span>
                    </header>
                    {group.warnings.map((warning) => (
                      <div className="project-import-warning" key={warning}>
                        {warning}
                      </div>
                    ))}
                    {group.candidates.length === 0 ? (
                      <div className="project-import-empty">
                        {t('dialog.projectImport.noPaths')}
                      </div>
                    ) : (
                      <div className="project-import-list">
                        {group.candidates.map((candidate) => {
                          const selectable = isSelectableImportCandidate(candidate);
                          return (
                            <label
                              className={`project-import-row${
                                selectable ? '' : ' project-import-row--locked'
                              }`}
                              key={candidate.key}
                            >
                              <input
                                type="checkbox"
                                checked={selected.has(candidate.key)}
                                disabled={!selectable || busy}
                                aria-label={t('dialog.projectImport.importCandidate', {
                                  name: candidate.name,
                                })}
                                onChange={() => toggle(candidate)}
                              />
                              <span className="project-import-row__copy">
                                <span className="project-import-name">{candidate.name}</span>
                                <span className="project-import-path">{candidate.cwd}</span>
                              </span>
                              <span className="project-import-row__meta">
                                <span
                                  className={`project-import-state project-import-state--${candidate.state}`}
                                >
                                  {t(CANDIDATE_STATE_LABELS[candidate.state])}
                                </span>
                                {candidate.sessionCount > 0 ? (
                                  <span className="project-import-sessions">
                                    {candidate.sessionCount}
                                  </span>
                                ) : null}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </section>
                ))
              )}

              {conflicts.length > 0 ? (
                <ul className="project-import-conflicts">
                  {conflicts.map((conflict) => (
                    <li key={`${conflict.hostId}:${conflict.cwd}`}>
                      <span>{conflict.cwd}</span>
                      <span>{conflict.reason}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              <FieldError>{error}</FieldError>
            </>
          )}
        </div>

        <footer className="dialog-foot">
          <span className="project-import-preview">
            {summary.reuseCount > 0
              ? t('dialog.projectImport.previewReused', {
                  count: summary.createCount,
                  reused: summary.reuseCount,
                })
              : t('dialog.projectImport.preview', { count: summary.createCount })}
          </span>
          <button type="button" className="button button--small" onClick={onClose}>
            {t('common.action.cancel')}
          </button>
          <button
            type="button"
            className="button button--small button--accent"
            disabled={busy || loading || !hasSelectable || summary.total === 0}
            onClick={() => void submit()}
          >
            {busy ? <Spinner /> : null}
            {t('common.action.import')}
          </button>
        </footer>
      </div>
    </div>
  );
}
