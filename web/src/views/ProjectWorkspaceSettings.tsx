import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  Folder,
  FolderPlus,
  FolderSearch,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import '../i18n/dialogCatalogs';
import '../i18n/settingsCatalogs';
import {
  api,
  ApiError,
  type Host,
  type LogicalProject,
  type Workspace,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import {
  loadProjectRulePrefs,
  saveProjectRulePrefs,
  subscribeProjectRulePrefs,
  type DefaultCwdPolicy,
  type ProjectRulePrefs,
} from '../lib/projectPrefs';
import {
  dedupeWorkspaces,
  disambiguatedWorkspaceNames,
} from '../lib/workspaceIdentity';
import { FieldError, Spinner } from '../components/ui';
import { tNow, useT } from '../i18n/store';
import {
  isWorkspaceRetryState,
  isWorkspaceScopeError,
  localizedWorkspaceError,
  describeWorkspaceVerification,
} from '../lib/workspaceVerification';
import {
  mergeWorkspaceState,
  refreshWorkspaceState,
  subscribeVerifyingWorkspaces,
  subscribeWorkspaceState,
  triggerBackgroundWorkspaceVerify,
  verifyWorkspaceAndRefresh,
} from '../lib/workspaceState';
import { MemoryIndexSection } from './settings/projects/MemoryIndexSection';
import { ProjectListSection } from './settings/projects/ProjectListSection';
import { WorkspaceDeletionDialog } from './settings/projects/WorkspaceDeletionDialog';
import { hostKindName } from './settings/projects/types';
import { DiscoveredWorkspacesStrip } from './settings/projects/DiscoveredWorkspacesStrip';
import { UserMemoryIndexSection } from './settings/projects/UserMemoryIndexSection';
import { useUserMemoryIndex } from './settings/projects/useUserMemoryIndex';

function messageOf(cause: unknown, fallback: string): string {
  if (isWorkspaceScopeError(cause)) return localizedWorkspaceError(cause, tNow);
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function ProjectWorkspaceSettings({
  hosts,
  projects,
  onProjectsChange,
  onNewSession,
  onImportProjects,
  onProjectsImported,
  revision = 0,
  initialWorkspaces,
}: {
  hosts: Host[];
  projects: LogicalProject[];
  onProjectsChange: (projects: LogicalProject[]) => void;
  onNewSession?: (projectId: string) => void;
  onImportProjects?: () => void;
  onProjectsImported?: () => void;
  revision?: number;
  initialWorkspaces?: Workspace[];
}) {
  const { t } = useT();
  const [workspaces, setWorkspaces] = useState<Workspace[]>(() => initialWorkspaces ?? []);
  const [loading, setLoading] = useState(!initialWorkspaces);
  const [busy, setBusy] = useState(false);
  const [busyWorkspaceId, setBusyWorkspaceId] = useState<string | null>(null);
  const [verifyingWorkspaceId, setVerifyingWorkspaceId] = useState<string | null>(null);
  const [globalVerifyingIds, setGlobalVerifyingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [removeWorkspace, setRemoveWorkspace] = useState<Workspace | null>(null);
  const [error, setError] = useState('');
  const [statusNote, setStatusNote] = useState('');

  // Quick manual add drawer
  const [manualOpen, setManualOpen] = useState(false);
  const [manualHostId, setManualHostId] = useState(hosts[0]?.id ?? '');
  const [manualPath, setManualPath] = useState('');
  const [manualName, setManualName] = useState('');

  // Paseo one-click import state
  const [paseoBusy, setPaseoBusy] = useState(false);
  const [paseoNote, setPaseoNote] = useState('');
  const [paseoError, setPaseoError] = useState('');

  // Default execution rules (persisted)
  const [rules, setRules] = useState<ProjectRulePrefs>(() => loadProjectRulePrefs());

  // Advanced disclosure states (legacy logical projects & memory index)
  const [newProjectName, setNewProjectName] = useState('');
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [projectNameDraft, setProjectNameDraft] = useState('');
  const [deleteProjectId, setDeleteProjectId] = useState<string | null>(null);
  const userMemory = useUserMemoryIndex();

  useEffect(() => subscribeProjectRulePrefs(setRules), []);
  useEffect(() => subscribeWorkspaceState((detail) => setWorkspaces((current) => mergeWorkspaceState(current, detail))), []);
  useEffect(() => subscribeVerifyingWorkspaces(setGlobalVerifyingIds), []);

  const localHost = useMemo(
    () => hosts.find((host) => host.kind === 'local' && host.enabled !== false) ?? null,
    [hosts],
  );

  const hostById = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);
  const visibleWorkspaces = useMemo(
    () => dedupeWorkspaces(workspaces),
    [workspaces],
  );
  const workspaceNames = useMemo(
    () => disambiguatedWorkspaceNames(visibleWorkspaces, projects),
    [visibleWorkspaces, projects],
  );

  const refresh = async () => {
    setLoading(true);
    setError('');
    try {
      const [projectResult, workspaceResult] = await Promise.all([
        api.logicalProjects(),
        refreshWorkspaceState(),
      ]);
      onProjectsChange(projectResult.projects);
      return dedupeWorkspaces(workspaceResult.workspaces);
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.load')));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (initialWorkspaces) return;
    void refresh();
  }, []);

  useEffect(() => {
    if (revision > 0) void refresh();
  }, [revision]);

  useEffect(() => {
    if (!manualHostId && hosts[0]) {
      setManualHostId(hosts[0].id);
    }
  }, [hosts, manualHostId]);

  const handleCopyPath = async (workspace: Workspace) => {
    try {
      await desktopBridge.copyText(workspace.cwd);
      setStatusNote(t('settings.projects.pathCopied', { path: workspace.cwd }));
    } catch {
      setStatusNote(workspace.cwd);
    }
  };

  const handleVerifyWorkspace = async (workspace: Workspace) => {
    setVerifyingWorkspaceId(workspace.id);
    setError('');
    setStatusNote('');
    try {
      await verifyWorkspaceAndRefresh(workspace.id);
      setStatusNote(t('settings.projects.verifySucceeded', { path: workspace.cwd }));
      onProjectsImported?.();
    } catch (cause) {
      setError(localizedWorkspaceError(cause, t, 'settings.projects.error.verifyPath'));
    } finally {
      setVerifyingWorkspaceId(null);
    }
  };

  const handleWorkspaceDeleted = async (workspaceId: string) => {
    setRemoveWorkspace(null);
    setBusyWorkspaceId(workspaceId);
    setError('');
    try {
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.load')));
    } finally {
      setBusyWorkspaceId(null);
    }
  };

  const handleManualAdd = async () => {
    const cwd = manualPath.trim();
    if (!manualHostId || !cwd) return;
    setBusy(true);
    setError('');
    try {
      let projectId: string | null = null;
      const customName = manualName.trim();
      if (customName) {
        const existing = projects.find(
          (entry) => entry.name.toLowerCase() === customName.toLowerCase(),
        );
        if (existing) {
          projectId = existing.id;
        } else {
          const created = await api.createProject(customName);
          projectId = created.project.id;
        }
      }
      const created = await api.createWorkspace({
        projectId,
        hostId: manualHostId,
        cwd,
        branch: null,
        kind: rules.preferWorktree ? 'worktree' : 'checkout',
        parentWorkspaceId: null,
      });
      setManualPath('');
      setManualName('');
      setManualOpen(false);
      await refresh();
      onProjectsImported?.();
      void triggerBackgroundWorkspaceVerify(created.workspace, hostById.get(manualHostId));
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.addWorkspace')));
    } finally {
      setBusy(false);
    }
  };

  const handlePaseoImport = async () => {
    if (!localHost || paseoBusy) return;
    setPaseoBusy(true);
    setPaseoError('');
    setPaseoNote('');
    try {
      const result = await api.importPaseoHost(localHost.id);
      if (result.addedWorkspaces > 0 || result.syncedTitles > 0 || result.linkedSessions > 0) {
        setPaseoNote(
          t('dialog.projectImport.paseoSuccess', {
            added: result.addedWorkspaces,
            skipped: result.skippedWorkspaces,
            titles: result.syncedTitles,
            linked: result.linkedSessions,
          }),
        );
      } else {
        setPaseoNote(t('dialog.projectImport.paseoEmpty', { scanned: result.scannedAgents }));
      }
      await refresh();
      onProjectsImported?.();
    } catch (cause) {
      setPaseoError(messageOf(cause, t('dialog.projectImport.paseoError')));
    } finally {
      setPaseoBusy(false);
    }
  };

  const updateRules = (patch: Partial<ProjectRulePrefs>) => {
    setRules(saveProjectRulePrefs(patch));
  };

  const createProject = async () => {
    const name = newProjectName.trim();
    if (!name) return;
    setBusy(true);
    setError('');
    try {
      await api.createProject(name);
      setNewProjectName('');
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.create')));
    } finally {
      setBusy(false);
    }
  };

  const saveProjectName = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await api.updateProject(id, projectNameDraft);
      setEditingProjectId(null);
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.rename')));
    } finally {
      setBusy(false);
    }
  };

  const removeProject = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await api.deleteProject(id);
      setDeleteProjectId(null);
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.delete')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="project-hub-stack" data-settings-section="projects-workspaces">
      {/* Card 1: Managed workspace folders */}
      <section className="settings-section" data-project-card="managed-workspaces">
        <div className="settings-section-head">
          <Folder size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.projects.managedTitle')}</h3>
          <span className="settings-section-count">{visibleWorkspaces.length}</span>
          <button
            type="button"
            className="button button--small button--ghost"
            data-settings-workspace-refresh
            disabled={loading}
            onClick={() => void refresh()}
          >
            {loading ? (
              <Spinner size={12} />
            ) : (
              <RefreshCw size={12} aria-hidden="true" />
            )}
            {t('common.action.refresh')}
          </button>
        </div>
        <p className="settings-note">{t('settings.projects.managedDesc')}</p>

        {statusNote ? (
          <div className="project-status-banner" role="status">
            <Check size={13} aria-hidden="true" />
            <span>{statusNote}</span>
          </div>
        ) : null}

        {loading ? (
          <div className="settings-loading">
            <Spinner /> {t('settings.projects.loading')}
          </div>
        ) : visibleWorkspaces.length === 0 ? (
          <div className="project-empty-box" data-testid="managed-workspaces-empty">
            {t('settings.projects.managedEmpty')}
          </div>
        ) : (
          <div className="project-workspace-list" data-testid="managed-workspaces-list">
            {visibleWorkspaces.map((workspace) => {
              const host = hostById.get(workspace.hostId);
              const displayName =
                workspaceNames.get(workspace.id) || workspace.cwd;
              const isVerifying =
                verifyingWorkspaceId === workspace.id ||
                globalVerifyingIds.has(workspace.id);
              const verificationView = describeWorkspaceVerification(host, workspace, {
                t,
                verifying: isVerifying,
                allWorkspaces: visibleWorkspaces,
                hosts,
              });
              const vState = verificationView.state;
              const vBadgeClass =
                verificationView.tone === 'ok'
                  ? 'chip chip--ok'
                  : verificationView.tone === 'bad'
                    ? 'chip chip--bad'
                    : verificationView.tone === 'warn'
                      ? 'chip chip--warn'
                      : 'chip';
              const vBadgeLabel = verificationView.label;
              const otherHostId =
                vState === 'verified_on_other_host'
                  ? workspace.verificationContext?.verifiedHostId ?? null
                  : null;
              return (
                <div
                  className="project-workspace-row"
                  key={workspace.id}
                  data-managed-workspace={workspace.id}
                  data-workspace-verification-state={vState}
                >
                  <div className="project-workspace-row__icon" aria-hidden="true">
                    <Folder size={15} />
                  </div>
                  <div className="project-workspace-row__body">
                    <div className="project-workspace-row__title-line">
                      <span className="project-workspace-row__name">{displayName}</span>
                      <span
                        className="chip"
                        data-workspace-host-badge={workspace.hostId}
                      >
                        {host
                          ? `${host.name} · ${hostKindName(host.kind)}`
                          : t('settings.projects.hostUnknown')}
                      </span>
                      <span
                        className={vBadgeClass}
                        title={verificationView.detail ?? undefined}
                      >
                        {vBadgeLabel}
                      </span>
                    </div>
                    {workspace.cwd.length > 30 ? (
                      <details className="project-path" title={workspace.cwd}>
                        <summary>
                          <ChevronRight size={14} aria-hidden="true" />
                          <code className="project-workspace-row__path">{workspace.cwd}</code>
                        </summary>
                      </details>
                    ) : (
                      <code className="project-workspace-row__path">{workspace.cwd}</code>
                    )}
                    {vState !== 'verified' ? (
                      <div
                        className="muted"
                        style={{ fontSize: 'var(--fs-xs)' }}
                        data-workspace-verification-detail={vState}
                      >
                        {verificationView.detail ?? t('settings.projects.verifyHint')}
                      </div>
                    ) : null}
                  </div>
                  <div className="project-workspace-row__actions">
                    {vState !== 'verified' ? (
                      <button
                        type="button"
                        className="button button--small"
                        data-workspace-verify={workspace.id}
                        disabled={!verificationView.canVerify || isVerifying}
                        onClick={() => void handleVerifyWorkspace(workspace)}
                      >
                        {isVerifying ? (
                          <Spinner size={12} />
                        ) : (
                          <ShieldCheck size={13} aria-hidden="true" />
                        )}
                        <span>
                          {isVerifying
                            ? t('settings.projects.verifying')
                            : isWorkspaceRetryState(vState)
                              ? t('common.workspacePreview.retryVerify')
                              : t('settings.projects.verifyPath')}
                        </span>
                      </button>
                    ) : null}
                    {otherHostId && hostById.has(otherHostId) ? (
                      <button
                        type="button"
                        className="button button--small button--ghost"
                        data-workspace-add-other-host={otherHostId}
                        onClick={() => {
                          setManualHostId(otherHostId);
                          setManualPath(workspace.cwd);
                          setManualName(
                            projects.find((project) => project.id === workspace.projectId)?.name ?? '',
                          );
                          setManualOpen(true);
                        }}
                      >
                        {t('settings.projects.addOnVerifiedHost')}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      onClick={() => void handleCopyPath(workspace)}
                    >
                      <Copy size={13} aria-hidden="true" />
                      <span>{t('common.contextMenu.copyPath')}</span>
                    </button>
                    <button
                      type="button"
                      className="button button--small button--ghost project-workspace-row__remove"
                      disabled={busyWorkspaceId === workspace.id}
                      onClick={() => setRemoveWorkspace(workspace)}
                    >
                      {busyWorkspaceId === workspace.id ? (
                        <Spinner size={12} />
                      ) : (
                        <Trash2 size={13} aria-hidden="true" />
                      )}
                      <span>{t('settings.projects.removeAction')}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Card 2: Quick add & import */}
      <section className="settings-section" data-project-card="quick-add-import">
        <div className="settings-section-head">
          <FolderPlus size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.projects.quickAddTitle')}</h3>
        </div>
        <p className="settings-note">{t('settings.projects.quickAddDesc')}</p>

        <div className="project-quick-grid">
          <button
            type="button"
            className={`project-quick-tile${manualOpen ? ' project-quick-tile--active' : ''}`}
            data-project-action="manual-add"
            onClick={() => setManualOpen((open) => !open)}
          >
            <span className="project-quick-tile__icon" aria-hidden="true">
              <Plus size={16} />
            </span>
            <span className="project-quick-tile__title">
              {t('settings.projects.manualAddTitle')}
            </span>
            <span className="project-quick-tile__desc">
              {t('settings.projects.manualAddDesc')}
            </span>
          </button>

          <button
            type="button"
            className="project-quick-tile"
            data-project-action="scan-local"
            disabled={!onImportProjects}
            onClick={() => onImportProjects?.()}
          >
            <span className="project-quick-tile__icon" aria-hidden="true">
              <FolderSearch size={16} />
            </span>
            <span className="project-quick-tile__title">
              {t('settings.projects.scanLocalTitle')}
            </span>
            <span className="project-quick-tile__desc">
              {t('settings.projects.scanLocalDesc')}
            </span>
          </button>

          <button
            type="button"
            className="project-quick-tile"
            data-project-action="import-paseo"
            disabled={!localHost || paseoBusy}
            title={!localHost ? t('settings.projects.paseoNoLocalHost') : undefined}
            onClick={() => void handlePaseoImport()}
          >
            <span className="project-quick-tile__icon" aria-hidden="true">
              {paseoBusy ? <Spinner size={15} /> : <Download size={16} />}
            </span>
            <span className="project-quick-tile__title">
              {paseoBusy
                ? t('settings.projects.paseoImporting')
                : t('settings.projects.paseoImportTitle')}
            </span>
            <span className="project-quick-tile__desc">
              {localHost
                ? t('settings.projects.paseoImportDesc')
                : t('settings.projects.paseoNoLocalHost')}
            </span>
          </button>
        </div>

        {paseoNote ? (
          <div className="project-status-banner" role="status" data-testid="paseo-import-status">
            <Check size={13} aria-hidden="true" />
            <span>{paseoNote}</span>
          </div>
        ) : null}
        <FieldError>{paseoError}</FieldError>
        <DiscoveredWorkspacesStrip
          host={localHost ?? hosts[0] ?? null}
          onQuickAdd={async (cwd, hostId) => {
            try {
              const created = await api.createWorkspace({ hostId, cwd, branch: null, kind: rules.preferWorktree ? 'worktree' : 'checkout', parentWorkspaceId: null });
              await refresh(); onProjectsImported?.();
              void triggerBackgroundWorkspaceVerify(created.workspace, hostById.get(hostId));
            } catch (cause) { setError(messageOf(cause, t('settings.projects.error.addWorkspace'))); }
          }}
        />

        {manualOpen ? (
          <div className="project-manual-drawer" data-testid="manual-add-form">
            {hosts.length === 0 ? (
              <div className="settings-loading">{t('settings.projects.addHostFirst')}</div>
            ) : (
              <>
                <div className="project-manual-grid">
                  <label className="field">
                    <span className="field-label">{t('settings.projects.workspaceHost')}</span>
                    <select
                      value={manualHostId}
                      aria-label={t('settings.projects.workspaceHost')}
                      onChange={(event) => setManualHostId(event.target.value)}
                    >
                      {hosts.map((host) => (
                        <option value={host.id} key={host.id}>
                          {host.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span className="field-label">{t('settings.projects.project')}</span>
                    <input
                      value={manualName}
                      maxLength={100}
                      placeholder={t('settings.projects.manualNamePlaceholder')}
                      aria-label={t('settings.projects.project')}
                      onChange={(event) => setManualName(event.target.value)}
                    />
                  </label>
                  <label className="field workspace-settings-full">
                    <span className="field-label">{t('settings.projects.absolutePath')}</span>
                    <input
                      value={manualPath}
                      maxLength={2048}
                      placeholder="C:\Projects\repo or /home/user/repo"
                      aria-label={t('settings.projects.workspacePath')}
                      onChange={(event) => setManualPath(event.target.value)}
                    />
                  </label>
                </div>
                <div className="project-manual-actions">
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    onClick={() => setManualOpen(false)}
                  >
                    {t('common.action.cancel')}
                  </button>
                  <button
                    type="button"
                    className="button button--small"
                    disabled={busy || !manualHostId || !manualPath.trim()}
                    onClick={() => void handleManualAdd()}
                  >
                    {busy ? <Spinner size={12} /> : <Plus size={12} aria-hidden="true" />}
                    <span>{t('settings.projects.manualSubmit')}</span>
                  </button>
                </div>
              </>
            )}
          </div>
        ) : null}
      </section>

      {/* Card 3: Default execution rules */}
      <section className="settings-section" data-project-card="default-rules">
        <div className="settings-section-head">
          <SlidersHorizontal size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.projects.rulesTitle')}</h3>
        </div>
        <p className="settings-note">{t('settings.projects.rulesDesc')}</p>

        <div className="project-rules-list">
          <div className="settings-pref-row project-rule-row">
            <div className="settings-row-copy">
              <span className="settings-row-title">{t('settings.projects.ruleCwdPolicy')}</span>
              <span className="settings-row-desc">{t('settings.projects.ruleCwdPolicyDesc')}</span>
            </div>
            <div
              className="segmented"
              role="group"
              aria-label={t('settings.projects.ruleCwdPolicy')}
            >
              {(
                [
                  ['last-used', 'settings.projects.ruleCwdLastUsed'],
                  ['project-root', 'settings.projects.ruleCwdProjectRoot'],
                  ['ask', 'settings.projects.ruleCwdAsk'],
                ] as readonly [DefaultCwdPolicy, Parameters<typeof t>[0]][]
              ).map(([policy, labelKey]) => (
                <button
                  type="button"
                  key={policy}
                  data-cwd-policy={policy}
                  className={`segment${rules.defaultCwdPolicy === policy ? ' segment--active' : ''}`}
                  aria-pressed={rules.defaultCwdPolicy === policy}
                  onClick={() => updateRules({ defaultCwdPolicy: policy })}
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-pref-row project-rule-row">
            <div className="settings-row-copy">
              <span className="settings-row-title">
                {t('settings.projects.rulePreferWorktree')}
              </span>
              <span className="settings-row-desc">
                {t('settings.projects.rulePreferWorktreeDesc')}
              </span>
            </div>
            <button
              type="button"
              className={`toggle${rules.preferWorktree ? ' is-on' : ''}`}
              data-project-rule="prefer-worktree"
              aria-pressed={rules.preferWorktree}
              aria-label={t('settings.projects.rulePreferWorktree')}
              onClick={() => updateRules({ preferWorktree: !rules.preferWorktree })}
            >
              <span className="toggle-knob" aria-hidden="true" />
            </button>
          </div>

          <div className="settings-pref-row project-rule-row">
            <div className="settings-row-copy">
              <span className="settings-row-title">
                {t('settings.projects.ruleRememberTabs')}
              </span>
              <span className="settings-row-desc">
                {t('settings.projects.ruleRememberTabsDesc')}
              </span>
            </div>
            <button
              type="button"
              className={`toggle${rules.rememberLastTabs ? ' is-on' : ''}`}
              data-project-rule="remember-tabs"
              aria-pressed={rules.rememberLastTabs}
              aria-label={t('settings.projects.ruleRememberTabs')}
              onClick={() => updateRules({ rememberLastTabs: !rules.rememberLastTabs })}
            >
              <span className="toggle-knob" aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>

      {/* Collapsible power-user section for project groups & memory index */}
      <details className="project-advanced-details">
        <summary className="project-advanced-summary">
          <ChevronRight size={13} aria-hidden="true" />
          <span>{t('settings.projects.advancedTitle')}</span>
        </summary>
        <div className="project-advanced-body">
          <ProjectListSection
            projects={projects}
            workspaces={workspaces}
            busy={busy}
            editingProjectId={editingProjectId}
            projectNameDraft={projectNameDraft}
            deleteProjectId={deleteProjectId}
            newProjectName={newProjectName}
            onNewSession={onNewSession}
            onStartRename={(project) => {
              setEditingProjectId(project.id);
              setProjectNameDraft(project.name);
              setDeleteProjectId(null);
            }}
            onNameDraftChange={setProjectNameDraft}
            onSaveName={(id) => void saveProjectName(id)}
            onCancelRename={() => setEditingProjectId(null)}
            onRequestDelete={setDeleteProjectId}
            onCancelDelete={() => setDeleteProjectId(null)}
            onDelete={(id) => void removeProject(id)}
            onNewNameChange={setNewProjectName}
            onCreate={() => void createProject()}
          />
          <MemoryIndexSection projects={projects} hosts={hosts} />
          <UserMemoryIndexSection memory={userMemory} />
        </div>
      </details>

      {removeWorkspace ? (
        <WorkspaceDeletionDialog
          workspace={removeWorkspace}
          onClose={() => setRemoveWorkspace(null)}
          onDeleted={handleWorkspaceDeleted}
        />
      ) : null}
      <FieldError>{error}</FieldError>
    </div>
  );
}
