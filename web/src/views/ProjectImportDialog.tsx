import { useEffect, useMemo, useRef, useState } from 'react';
import '../i18n/dialogCatalogs';
import { Download, FolderInput, RefreshCw, Search, X } from 'lucide-react';
import {
  api, ApiError,
  type Host, type LogicalProject, type PaseoImportResult, type ProjectInfo,
  type ProjectImportResult, type SessionSummary, type Workspace,
} from '../lib/api';
import type { DiscoveredWorkspace, DiscoveredWorkspaceSource } from '../lib/api/projects';
import {
  defaultImportSelection, deriveProjectImportCandidates, filterGroupsBySource,
  isSelectableImportCandidate, importCandidateStateLabel, summarizeImportSelection,
  type ProjectImportCandidate, type ProjectImportHostGroup,
} from '../lib/projectImport';
import {
  loadWorkspaceSnapshot,
  mergeWorkspaceState,
  refreshWorkspaceState,
  subscribeWorkspaceState,
  triggerBackgroundWorkspaceVerifies,
  type WorkspaceStateChangeDetail,
} from '../lib/workspaceState';
import { FieldError, IconButton, Spinner, StatusDot } from '../components/ui';
import { useT } from '../i18n/store';

if (typeof window !== 'undefined') {
  void import('../styles/components/47-paseo-import-live.css');
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export type ImportBulkSelectionMode = 'all' | 'none' | 'invert';

export function filterImportHostGroups(
  groups: readonly ProjectImportHostGroup[],
  query: string,
): ProjectImportHostGroup[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...groups];
  return groups
    .map((group) => {
      const hostMatched = group.hostName.toLowerCase().includes(needle);
      const candidates = hostMatched
        ? group.candidates
        : group.candidates.filter(
            (candidate) =>
              candidate.name.toLowerCase().includes(needle) ||
              candidate.cwd.toLowerCase().includes(needle),
          );
      return { ...group, candidates };
    })
    .filter((group) => group.candidates.length > 0);
}

export function applyImportBulkSelection(
  current: ReadonlySet<string>,
  visibleCandidates: readonly ProjectImportCandidate[],
  mode: ImportBulkSelectionMode,
): Set<string> {
  const next = new Set(current);
  const selectable = visibleCandidates.filter(isSelectableImportCandidate);
  for (const candidate of selectable) {
    if (mode === 'all') {
      next.add(candidate.key);
    } else if (mode === 'none') {
      next.delete(candidate.key);
    } else if (next.has(candidate.key)) {
      next.delete(candidate.key);
    } else {
      next.add(candidate.key);
    }
  }
  return next;
}

export function ProjectImportDialog({
  hosts,
  logicalProjects,
  onClose,
  onImported,
  onPaseoImported,
  initialGroups,
  initialQuery = '',
}: {
  hosts: Host[];
  logicalProjects: LogicalProject[];
  onClose: () => void;
  onImported: (result: ProjectImportResult) => void;
  onPaseoImported?: (result: PaseoImportResult) => void;
  initialGroups?: ProjectImportHostGroup[];
  initialQuery?: string;
}) {
  const { t } = useT();
  const [groups, setGroups] = useState<ProjectImportHostGroup[]>(() => initialGroups ?? []);
  const [selected, setSelected] = useState<Set<string>>(() =>
    initialGroups ? defaultImportSelection(initialGroups) : new Set(),
  );
  const [searchQuery, setSearchQuery] = useState(initialQuery);
  const [sourceFilter, setSourceFilter] = useState<'all' | DiscoveredWorkspaceSource>('all');
  const [loading, setLoading] = useState(!initialGroups);
  const [reloadTick, setReloadTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [paseoBusy, setPaseoBusy] = useState(false);
  const [paseoMessage, setPaseoMessage] = useState('');
  const [paseoError, setPaseoError] = useState('');
  const [error, setError] = useState('');
  const [workspaceVerifications, setWorkspaceVerifications] = useState<
    Record<string, string>
  >({});
  const [conflicts, setConflicts] = useState<Array<{ hostId: string; cwd: string; reason: string }>>(
    [],
  );
  const [targetMode, setTargetMode] = useState<'new' | 'existing'>('new');
  const [targetProjectId, setTargetProjectId] = useState(logicalProjects[0]?.id ?? '');
  const [name, setName] = useState('');
  const subscribedWorkspaceState = useRef<{
    complete: { workspaces: Workspace[]; generation: number } | null;
    partials: WorkspaceStateChangeDetail[];
  }>({ complete: null, partials: [] });

  const localHost = useMemo(
    () => hosts.find((host) => host.kind === 'local' && host.enabled !== false) ?? null,
    [hosts],
  );

  useEffect(
    () =>
      subscribeWorkspaceState((detail) => {
        const current = subscribedWorkspaceState.current;
        if (detail.workspaces !== undefined) {
          current.complete = {
            workspaces: detail.workspaces,
            generation: detail.generation,
          };
          current.partials = [];
        } else if (
          detail.workspace &&
          (!current.complete || detail.generation > current.complete.generation)
        ) {
          current.partials.push(detail);
          if (current.partials.length > 100) current.partials.shift();
        }
      }),
    [],
  );

  const runPaseoImport = async () => {
    if (!localHost || paseoBusy) return;
    setPaseoBusy(true);
    setPaseoError('');
    setPaseoMessage('');
    try {
      const result = await api.importPaseoHost(localHost.id);
      if (result.addedWorkspaces > 0 || result.syncedTitles > 0 || result.linkedSessions > 0) {
        setPaseoMessage(
          t('dialog.projectImport.paseoSuccess', {
            added: result.addedWorkspaces,
            skipped: result.skippedWorkspaces,
            titles: result.syncedTitles,
            linked: result.linkedSessions,
          }),
        );
      } else {
        setPaseoMessage(
          t('dialog.projectImport.paseoEmpty', { scanned: result.scannedAgents }),
        );
      }
      onPaseoImported?.(result);
      setReloadTick((tick) => tick + 1);
    } catch (cause) {
      setPaseoError(messageOf(cause, t('dialog.projectImport.paseoError')));
    } finally {
      setPaseoBusy(false);
    }
  };

  useEffect(() => {
    if (initialGroups && reloadTick === 0) return;
    let active = true;
    setLoading(true);
    setError('');
    void Promise.all([
      loadWorkspaceSnapshot(),
      Promise.all(
        hosts
          .filter((host) => host.enabled !== false)
          .map(async (host) => {
            const errors: string[] = [];
            let projects: ProjectInfo[] = [];
            let sessions: SessionSummary[] = [];
            let discovered: DiscoveredWorkspace[] = [];
            try { projects = (await api.projects(host.id)).projects; }
            catch (cause) { errors.push(messageOf(cause, t('dialog.projectImport.error.hostProjects', { host: host.name }))); }
            try { sessions = (await api.indexedSessions({ host: host.id, archived: 'all', limit: 500 })).sessions; }
            catch (cause) { errors.push(messageOf(cause, t('dialog.projectImport.error.hostSessions', { host: host.name }))); }
            try { discovered = (await api.discoveredWorkspaces(host.id)).workspaces; }
            catch { /* discovery endpoint is additive; older hosts still show projects/sessions */ }
            return { hostId: host.id, projects, sessions, discovered, error: errors.join(' · ') };
          }),
      ),
    ])
      .then(async ([workspaceResult, hostResults]) => {
        if (!active) return;
        if (!workspaceResult.authCurrent) return;
        let snapshot: { workspaces: Workspace[]; generation: number } | null = null;
        let subscribed = subscribedWorkspaceState.current;
        if (
          subscribed.complete &&
          subscribed.complete.generation > workspaceResult.generation
        ) {
          snapshot = subscribed.complete;
        } else if (workspaceResult.current) {
          snapshot = {
            workspaces: workspaceResult.workspaces,
            generation: workspaceResult.generation,
          };
        } else if (subscribed.complete) {
          snapshot = subscribed.complete;
        } else {
          try {
            const retried = await refreshWorkspaceState();
            subscribed = subscribedWorkspaceState.current;
            if (retried.published) {
              snapshot = {
                workspaces: retried.workspaces,
                generation: retried.generation,
              };
            } else if (subscribed.complete) {
              snapshot = subscribed.complete;
            } else {
              return;
            }
          } catch (refreshError) {
            if (!subscribedWorkspaceState.current.complete) throw refreshError;
            snapshot = subscribedWorkspaceState.current.complete;
          }
        }
        if (!active || !snapshot) return;
        subscribed = subscribedWorkspaceState.current;
        if (
          subscribed.complete &&
          subscribed.complete.generation > snapshot.generation
        ) {
          snapshot = subscribed.complete;
        }
        let workspaces = snapshot.workspaces;
        for (const detail of subscribed.partials) {
          if (detail.generation > snapshot.generation) {
            workspaces = mergeWorkspaceState(workspaces, detail);
          }
        }
        const projectsByHost = new Map<string, ProjectInfo[]>();
        const sessionsByHost = new Map<string, SessionSummary[]>();
        const discoveredByHost = new Map<string, DiscoveredWorkspace[]>();
        const errorsByHost = new Map<string, string>();
        for (const result of hostResults) {
          projectsByHost.set(result.hostId, result.projects);
          sessionsByHost.set(result.hostId, result.sessions);
          discoveredByHost.set(result.hostId, result.discovered);
          if (result.error) errorsByHost.set(result.hostId, result.error);
        }
        const derived = deriveProjectImportCandidates(
          { hosts, projectsByHost, sessionsByHost, discoveredByHost, logicalProjects, workspaces, errorsByHost },
          t,
        );
        setGroups(derived.groups);
        setSelected(defaultImportSelection(derived.groups));
        setWorkspaceVerifications(
          Object.fromEntries(
            workspaces.map((workspace) => [
              workspace.id,
              workspace.verification?.state ?? 'unverified',
            ]),
          ),
        );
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
  }, [hosts, initialGroups, logicalProjects, reloadTick]);

  const summary = summarizeImportSelection(groups, selected);
  const candidates = useMemo(() => groups.flatMap((group) => group.candidates), [groups]);
  const allSelectableCount = useMemo(
    () => candidates.filter(isSelectableImportCandidate).length,
    [candidates],
  );
  const hasSelectable = allSelectableCount > 0;
  const visibleGroups = useMemo(
    () => filterImportHostGroups(filterGroupsBySource(groups, sourceFilter), searchQuery),
    [groups, sourceFilter, searchQuery],
  );
  const visibleCandidates = useMemo(
    () => visibleGroups.flatMap((group) => group.candidates),
    [visibleGroups],
  );
  const visibleSelectable = useMemo(
    () => visibleCandidates.filter(isSelectableImportCandidate),
    [visibleCandidates],
  );
  const visibleSelectedCount = useMemo(
    () => visibleSelectable.filter((candidate) => selected.has(candidate.key)).length,
    [visibleSelectable, selected],
  );
  const allVisibleSelected =
    visibleSelectable.length > 0 && visibleSelectedCount === visibleSelectable.length;

  const applyBulk = (mode: ImportBulkSelectionMode) => {
    setSelected((current) => applyImportBulkSelection(current, visibleCandidates, mode));
  };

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
      void triggerBackgroundWorkspaceVerifies(result.workspaces, hosts);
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
          <div className="dialog-head-actions">
            <IconButton
              icon={RefreshCw}
              label={t('dialog.projectImport.refreshPreview')}
              data-testid="project-import-refresh"
              disabled={loading || busy}
              onClick={() => setReloadTick((tick) => tick + 1)}
            />
            <IconButton icon={X} label={t('dialog.projectImport.close')} onClick={onClose} />
          </div>
        </header>

        <div className="dialog-body project-import-body">
          {localHost ? (
            <section
              className="project-import-paseo"
              data-testid="project-import-paseo"
              aria-label={t('dialog.projectImport.paseoTitle')}
            >
              <div className="project-import-paseo__copy">
                <strong className="project-import-paseo__title">
                  {t('dialog.projectImport.paseoTitle')}
                </strong>
                <span className="project-import-paseo__detail">
                  {t('dialog.projectImport.paseoDetail')}
                </span>
                {paseoMessage ? (
                  <span
                    className="project-import-paseo__status"
                    role="status"
                    data-testid="project-import-paseo-status"
                  >
                    {paseoMessage}
                  </span>
                ) : null}
                {paseoError ? <FieldError>{paseoError}</FieldError> : null}
              </div>
              <button
                type="button"
                className="button button--small button--accent"
                data-testid="project-import-paseo-button"
                disabled={paseoBusy || busy}
                onClick={() => void runPaseoImport()}
              >
                {paseoBusy ? <Spinner /> : <Download size={12} aria-hidden="true" />}
                {paseoBusy
                  ? t('dialog.projectImport.paseoBusy')
                  : t('dialog.projectImport.paseoAction')}
              </button>
            </section>
          ) : null}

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

              {groups.length > 0 ? (
                <div
                  className="project-import-toolbar"
                  data-testid="project-import-toolbar"
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    padding: '6px 8px',
                    border: '1px solid var(--line)',
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--surface-recessed)',
                  }}
                >
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      flex: '1 1 180px',
                      minWidth: 0,
                      height: '26px',
                      padding: '0 8px',
                      border: '1px solid var(--line)',
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--bg)',
                      color: 'var(--muted)',
                    }}
                  >
                    <Search size={12} aria-hidden="true" />
                    <input
                      type="search"
                      value={searchQuery}
                      placeholder={t('dialog.projectImport.searchPlaceholder')}
                      aria-label={t('dialog.projectImport.searchLabel')}
                      data-testid="project-import-search"
                      onChange={(event) => setSearchQuery(event.target.value)}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        border: 0,
                        outline: 0,
                        background: 'transparent',
                        color: 'var(--text)',
                        fontSize: 'var(--fs-xs)',
                      }}
                    />
                  </label>
                  <div className="segmented" role="group" data-testid="project-import-source-pills">
                    {([
                      ['all', 'dialog.projectImport.sourceAll'],
                      ['codex', 'dialog.projectImport.sourceCodex'],
                      ['claude', 'dialog.projectImport.sourceClaude'],
                      ['agy', 'dialog.projectImport.sourceAgy'],
                      ['paseo', 'dialog.projectImport.sourcePaseo'],
                    ] as const).map(([id, lk]) => (
                      <button
                        key={id}
                        type="button"
                        data-import-source={id}
                        className={`segment${sourceFilter === id ? ' segment--active' : ''}`}
                        onClick={() => setSourceFilter(id)}
                      >
                        {t(lk)}
                      </button>
                    ))}
                  </div>
                  <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '5px' }}>
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      data-testid="project-import-select-all"
                      disabled={busy || visibleSelectable.length === 0 || allVisibleSelected}
                      onClick={() => applyBulk('all')}
                    >
                      {t('dialog.projectImport.selectAll')}
                    </button>
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      data-testid="project-import-select-none"
                      disabled={busy || visibleSelectedCount === 0}
                      onClick={() => applyBulk('none')}
                    >
                      {t('dialog.projectImport.selectNone')}
                    </button>
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      data-testid="project-import-invert"
                      disabled={busy || visibleSelectable.length === 0}
                      onClick={() => applyBulk('invert')}
                    >
                      {t('dialog.projectImport.invertSelection')}
                    </button>
                    <span
                      data-testid="project-import-selection-count"
                      style={{
                        color: 'var(--muted)',
                        fontSize: 'var(--fs-xs)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {t('dialog.projectImport.selectionRatio', {
                        selected: summary.total,
                        selectable: allSelectableCount,
                      })}
                      {searchQuery.trim()
                        ? ` · ${t('dialog.projectImport.visibleRatio', {
                            selected: visibleSelectedCount,
                            selectable: visibleSelectable.length,
                          })}`
                        : ''}
                    </span>
                  </div>
                </div>
              ) : null}

              {groups.length === 0 ? (
                <div className="settings-loading">{t('dialog.projectImport.noHosts')}</div>
              ) : visibleGroups.length === 0 ? (
                <div className="project-import-empty" data-testid="project-import-no-matches">
                  {t('dialog.projectImport.noMatches')}
                </div>
              ) : (
                visibleGroups.map((group) => (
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
                          const workspaceVerification = candidate.registeredWorkspaceId
                            ? workspaceVerifications[candidate.registeredWorkspaceId]
                            : undefined;
                          return (
                            <label
                              className={`project-import-row${
                                selectable ? '' : ' project-import-row--locked'
                              }`}
                              key={candidate.key}
                              data-workspace-verification-state={
                                workspaceVerification ?? undefined
                              }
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
                                {candidate.discoveryNotes?.length ? (
                                  <span className="account-card__sub">{candidate.discoveryNotes.join(' · ')}</span>
                                ) : null}
                              </span>
                              <span className="project-import-row__meta">
                                {candidate.sources?.map((src) => (
                                  <span className="chip" key={src} data-source-badge={src}>
                                    {src.toUpperCase()}
                                  </span>
                                ))}
                                <span
                                  className={`project-import-state project-import-state--${candidate.state}`}
                                >
                                  {importCandidateStateLabel(candidate.state, t)}
                                </span>
                                {workspaceVerification === 'verified' ? (
                                  <span
                                    className="chip chip--ok"
                                    data-import-workspace-verified
                                  >
                                    {t('dialog.projectImport.workspaceVerified')}
                                  </span>
                                ) : null}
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
