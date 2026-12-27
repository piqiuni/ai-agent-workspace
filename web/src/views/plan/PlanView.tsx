import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ClipboardList, FileText, Inbox, Kanban, Layers, MessageSquare, PanelsTopLeft, RefreshCw, Settings, Sparkles, Target, UploadCloud } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type LogicalProject,
  type OwnerFileConflict,
  type PhaseSummary,
  type PmCapabilities,
  type PmDocEntry,
  type ProjectDefinitionSelection,
  type ProjectPmConfig,
  type WorkItem,
  type WorkItemInput,
  type WorkItemPriority,
  type WorkItemStatus,
} from '../../lib/api';
import { Spinner } from '../../components/ui';
import type { ActivityId } from '../shell/activityRegistry';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import { PlanBoardTab } from './PlanBoardTab';
import { PlanDocsTab } from './PlanDocsTab';
import { PlanReviewsTab } from './PlanReviewsTab';
import { ProjectAutomation } from './automation/ProjectAutomation';
import { PlanPhasesTab } from './PlanPhasesTab';
import { ProjectDefinitionSourcePanel } from './ProjectDefinitionSourcePanel';
import { PlanMilestonesTab } from './PlanMilestonesTab';
import { PlanArtifactsTab } from './PlanArtifactsTab';
import { PlanSettingsBar } from './PlanSettingsBar';
import { PlanSourcesSidebar } from './PlanSourcesSidebar';
import type { ManagedPmCatalog, ManagedPmCatalogWorkspace } from '../../lib/api/pm';
import { IntakeInboxPanel } from './IntakeInboxPanel';
import { PlanOverview } from './PlanOverview';
import { isMissingProjectError } from './planLoadErrors';
import { PlanTemplatesModal } from './PlanTemplatesModal';
import { PlanProgressBar } from './PlanProgressBar';
import { PlanOkr } from './okr/PlanOkr';
import { PlanWorkbench, RecentArtifacts } from './workbench/PlanWorkbench';
import { useWorkbenchReturn } from './workbench/useWorkbenchReturn';
import { PlanTasks } from './tasks/PlanTasks';
import { ProjectLayouts } from '../shell/projectLayouts/ProjectLayouts';
import { ProjectContext } from './context/ProjectContext';
const ProjectExtensions = React.lazy(() => import('./projectExtensions/ProjectExtensions'));
import type { PmRunView } from '../../lib/api/types/pmRuns';
import type { ChatSource } from './chatIntake';
import { parseItemRef } from './workItemEdit';
import {
  dispatchPmOpenDetail,
  dispatchPmOpenIntake,
  dispatchPmOpenPromote,
  dispatchPmOpenStartWork,
  SOVREL_PM_CHANGED_EVENT,
  type PmChangedDetail,
} from '../console/usePmConsoleCoupling';

export type PlanSubTab = 'overview' | 'board' | 'phases' | 'docs' | 'reviews' | 'okr' | 'tasks' | 'artifacts' | 'layout';

export interface PlanInitialData {
  config: ProjectPmConfig;
  capabilities: PmCapabilities;
  items: WorkItem[];
  conflicts: OwnerFileConflict[];
  phases: PhaseSummary[];
  docs: PmDocEntry[];
  selectedDoc?: { path: string; content: string; updatedAt: number } | null;
}

export interface PlanViewProps {
  userId?: string;
  hosts?: readonly Host[];
  logicalProjects?: readonly LogicalProject[];
  onSelectActivity?: (id: ActivityId) => void;
  onOpenInbox?: () => void;
  onOpenSession?: (hostId: string, sessionId: string) => void;
  onOpenChatSource?: (source: ChatSource) => void;
  initialTab?: PlanSubTab;
  initialData?: PlanInitialData;
  headerActions?: React.ReactNode;
  onSelectWorkItem?: (projectId: string, item: WorkItem) => void;
  onStartWorkItem?: (projectId: string, item: WorkItem) => void;
}

export function PlanView({
  userId = '',
  hosts = [],
  logicalProjects: passedProjects,
  initialTab = 'overview',
  initialData,
  headerActions,
  onSelectWorkItem,
  onStartWorkItem,
  onOpenSession,
  onOpenChatSource,
  onSelectActivity,
  onOpenInbox,
}: PlanViewProps) {
  const { t } = useT();
  const [projects, setProjects] = useState<readonly LogicalProject[]>(passedProjects ?? []);
  const [projectId, setProjectId] = useState<string>(
    initialData?.config.projectId ?? passedProjects?.[0]?.id ?? '',
  );
  const [tab, setTab] = useState<PlanSubTab>(initialTab);
  const [config, setConfig] = useState<ProjectPmConfig | null>(initialData?.config ?? null);
  const [definitionSelection, setDefinitionSelection] =
    useState<ProjectDefinitionSelection | null>(null);
  const [capabilities, setCapabilities] = useState<PmCapabilities | null>(
    initialData?.capabilities ?? null,
  );
  const [items, setItems] = useState<WorkItem[]>(initialData?.items ?? []);
  const [conflicts, setConflicts] = useState<OwnerFileConflict[]>(initialData?.conflicts ?? []);
  const [phases, setPhases] = useState<PhaseSummary[]>(initialData?.phases ?? []);
  const [docs, setDocs] = useState<PmDocEntry[]>(initialData?.docs ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [resourceErrors, setResourceErrors] = useState<string[]>([]);
  const [projectMissing, setProjectMissing] = useState(false);
  const [catalog, setCatalog] = useState<ManagedPmCatalog | null>(null);
  const [catalogSettled, setCatalogSettled] = useState(Boolean(initialData));
  const [catalogBusyId, setCatalogBusyId] = useState<string | null>(null);
  const catalogRef = useRef<ManagedPmCatalog | null>(null);
  catalogRef.current = catalog;
  const autoSyncedProjectsRef = useRef<Set<string>>(new Set());
  const inFlightSyncProjectRef = useRef<string | null>(null);
  const [runs, setRuns] = useState<PmRunView[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [createFirst, setCreateFirst] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'' | WorkItemStatus>('');
  const [priorityFilter, setPriorityFilter] = useState<'' | WorkItemPriority>('');
  const [phaseFilter, setPhaseFilter] = useState('');
  const clearFilters = useCallback(() => {
    setStatusFilter('');
    setPriorityFilter('');
    setPhaseFilter('');
  }, []);
  useEffect(() => {
    clearFilters();
  }, [clearFilters, projectId]);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update); window.addEventListener('offline', update);
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update); };
  }, []);
  const canvas = useRef<HTMLDivElement>(null);
  useWorkbenchReturn(canvas, userId, projectId, tab, loading);
  const loadGeneration = useRef(0);
  useEffect(() => {
    const restore = () => {
      const value = new URL(window.location.href).searchParams.get('pmItem');
      const parsed = value ? parseItemRef(value) : null;
      if (parsed && projects.some(project => project.id === parsed.projectId)) setProjectId(parsed.projectId);
    };
    restore();
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [projects]);

  useEffect(() => {
    if (!projectId || initialData) return;
    const lease = crypto.randomUUID();
    let closed = false;
    const release = () => api.pmCloseDocumentIndex(projectId, lease).catch(() => {});
    void api.pmOpenDocumentIndex(projectId, lease).then(() => {
      if (closed) void release();
    }).catch(() => {});
    return () => {
      closed = true;
      void release();
    };
  }, [projectId, initialData]);

  useEffect(() => {
    if (passedProjects) {
      setProjects(passedProjects);
      setProjectId(prev => passedProjects.some(project => project.id === prev) ? prev : passedProjects[0]?.id || '');
      return;
    }
    if (initialData) return;
    let active = true;
    void api
      .logicalProjects()
      .then((res) => {
        if (!active) return;
        setProjects(res.projects);
        setProjectId((prev) => prev || res.projects[0]?.id || '');
      })
      .catch(() => { if (active) setError(t('pm.error.load')); });
    return () => {
      active = false;
    };
  }, [initialData, passedProjects]);

  const loadProjectData = useCallback(
    async (targetId: string) => {
      if (!targetId) return;
      const generation = ++loadGeneration.current;
      setLoading(true);
      setError('');
      setResourceErrors([]);
      setProjectMissing(false);
      setDefinitionSelection(null);
      setConfig(null); setCapabilities(null); setItems([]); setConflicts([]);
      setPhases([]); setDocs([]); setRuns([]);
      let selection: ProjectDefinitionSelection;
      try {
        selection = await api.projectDefinitionSelection(targetId);
      } catch (cause) {
        if (generation !== loadGeneration.current) return;
        if (isMissingProjectError(cause)) setProjectMissing(true);
        else setError(cause instanceof Error ? cause.message : t('pm.error.load'));
        setLoading(false);
        return;
      }
      if (generation !== loadGeneration.current) return;
      setDefinitionSelection(selection);
      if (selection.requiresWorkspaceSelection) {
        setLoading(false);
        return;
      }
      const results = await Promise.allSettled([
          api.pmConfig(targetId),
          api.pmCapabilities(targetId),
          api.pmBoard(targetId), api.pmPhases(targetId), api.pmDocs(targetId), api.pmRuns(targetId),
        ]);
      if (generation !== loadGeneration.current) return;
      const [cfg, cap, board, phase, documents, history] = results;
      if (cfg.status === 'fulfilled') setConfig(cfg.value.config);
      if (cap.status === 'fulfilled') setCapabilities(cap.value.capabilities);
      if (board.status === 'fulfilled') { setItems(board.value.items); setConflicts(board.value.conflicts); }
      if (phase.status === 'fulfilled') setPhases(phase.value.phases);
      if (documents.status === 'fulfilled') setDocs(documents.value.docs);
      if (history.status === 'fulfilled') setRuns(history.value.runs);
      const names = ['pm.settings.mode', 'pm.overview.capabilities', 'pm.tabs.board', 'pm.tabs.phases', 'pm.tabs.docs', 'pm.overview.runs'] as const;
      if (results.every(result => result.status === 'rejected' && isMissingProjectError(result.reason))) setProjectMissing(true);
      setResourceErrors(results.flatMap((result, i) => result.status === 'rejected' && !isMissingProjectError(result.reason)
        ? [`${t(names[i]!)}: ${result.reason instanceof Error ? result.reason.message : t('pm.error.load')}`] : []));
      setLoading(false);
    },
    [t],
  );

  const loadCatalog = useCallback(async () => {
    if (initialData) return;
    try { setCatalog(await api.pmCatalog()); }
    catch { /* fail soft when offline or in legacy mocked environments */ }
    finally { setCatalogSettled(true); }
  }, [initialData]);
  useEffect(() => { void loadCatalog(); }, [loadCatalog]);

  const handleToggleSyncGitHub = useCallback(async (
    targetProjectId: string,
    enabled: boolean,
    detectedRepo: string | null,
  ) => {
    const prevCatalog = catalogRef.current;
    const prevConfig = config;
    const currentProj = prevCatalog?.projects.find((entry) => entry.id === targetProjectId);
    const repoPatch =
      enabled && !currentProj?.githubRepo && detectedRepo ? { githubRepo: detectedRepo } : {};
    autoSyncedProjectsRef.current.add(targetProjectId);
    inFlightSyncProjectRef.current = targetProjectId;
    setCatalogBusyId(targetProjectId);
    setError('');
    setCatalog((prev) => prev ? {
      ...prev,
      projects: prev.projects.map((p) => p.id === targetProjectId ? {
        ...p,
        mode: enabled ? 'github' : p.mode,
        syncGitHubBoard: enabled,
        githubRepo: enabled ? (p.githubRepo ?? detectedRepo ?? null) : p.githubRepo,
        pmConfigured: true,
      } : p),
    } : prev);
    if (targetProjectId === projectId) {
      setConfig((prev) => prev ? {
        ...prev,
        mode: enabled ? 'github' : prev.mode,
        syncGitHubBoard: enabled,
        githubRepo: enabled ? (prev.githubRepo ?? detectedRepo ?? null) : prev.githubRepo,
      } : prev);
    }
    const shouldReloadTarget = targetProjectId === projectId || enabled;
    if (enabled && targetProjectId !== projectId) setProjectId(targetProjectId);
    try {
      const res = await api.updatePmConfig(targetProjectId, {
        ...(enabled ? { mode: 'github' as const } : {}),
        syncGitHubBoard: enabled,
        ...repoPatch,
      });
      if (shouldReloadTarget) setConfig(res.config);
      await Promise.all([
        shouldReloadTarget ? loadProjectData(targetProjectId) : Promise.resolve(),
        loadCatalog(),
      ]);
    } catch (cause) {
      setCatalog(prevCatalog);
      if (targetProjectId === projectId) setConfig(prevConfig);
      setError(cause instanceof ApiError ? cause.message : t('pm.error.save'));
    } finally {
      if (inFlightSyncProjectRef.current === targetProjectId) inFlightSyncProjectRef.current = null;
      setCatalogBusyId(null);
    }
  }, [config, loadCatalog, loadProjectData, projectId, t]);

  useEffect(() => {
    if (initialData || !projectId || !catalogSettled) return;
    if (inFlightSyncProjectRef.current === projectId) return;
    const entry = catalogRef.current?.projects.find((p) => p.id === projectId);
    if (
      entry &&
      entry.pmConfigured === false &&
      entry.detectedGithubRepo &&
      !entry.hasSovrelDocs &&
      !autoSyncedProjectsRef.current.has(projectId)
    ) {
      void handleToggleSyncGitHub(entry.id, true, entry.detectedGithubRepo);
      return;
    }
    void loadProjectData(projectId);
    return () => { loadGeneration.current += 1; };
  }, [catalogSettled, handleToggleSyncGitHub, initialData, loadProjectData, projectId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPmChanged = (event: Event) => {
      const detail = (event as CustomEvent<PmChangedDetail>).detail;
      if (detail?.projectId && detail.projectId === projectId) {
        void loadProjectData(projectId);
      }
    };
    window.addEventListener(SOVREL_PM_CHANGED_EVENT, onPmChanged);
    return () => window.removeEventListener(SOVREL_PM_CHANGED_EVENT, onPmChanged);
  }, [loadProjectData, projectId]);

  const handleSelectWorkItem =
    onSelectWorkItem ??
    ((pid: string, item: WorkItem) => {
      dispatchPmOpenDetail({ projectId: pid, workItemRef: item.ref, initialItem: item });
    });

  const handleStartWorkItem =
    onStartWorkItem ??
    ((pid: string, item: WorkItem) => {
      dispatchPmOpenStartWork({ projectId: pid, item, conflicts,
        tracker: config?.mode === 'markdown' ? 'markdown' : config ? `github:${config.githubRepo}` : undefined });
    });

  const phaseNames = useMemo(() => {
    const names = new Set<string>();
    for (const phase of phases) {
      if (phase.id && phase.id !== 'unscheduled') names.add(phase.id);
    }
    for (const item of items) {
      if (item.phase) names.add(item.phase);
    }
    return [...names];
  }, [items, phases]);

  const handleCreateItem = async (input: WorkItemInput) => {
    if (!projectId) return;
    setError('');
    try { await api.createPmItem(projectId, input); await loadProjectData(projectId); }
    catch (cause) { setError(cause instanceof ApiError ? cause.message : t('pm.error.save')); throw cause; }
  };
  const handleUpdateStatus = async (ref: string, status: WorkItemStatus) => {
    if (!projectId) return;
    setError('');
    try {
      const item = items.find(entry => entry.ref === ref);
      await api.updatePmItem(projectId, ref, { status, expectedDigest: item?.contentDigest, expectedUpdatedAt: item?.updatedAt });
      await loadProjectData(projectId);
    } catch (cause) { setError(cause instanceof ApiError ? cause.message : t('pm.error.save')); }
  };
  const handleToggleDod = async (ref: string, dodIndex: number, checked: boolean) => {
    if (!projectId) return;
    setError('');
    try {
      const item = items.find(entry => entry.ref === ref);
      await api.updatePmItem(projectId, ref, { dodIndex, dodChecked: checked, expectedDigest: item?.contentDigest, expectedUpdatedAt: item?.updatedAt });
      await loadProjectData(projectId);
    } catch (cause) { setError(cause instanceof ApiError ? cause.message : t('pm.error.save')); }
  };

  const handleBindWorkspace = async (workspace: ManagedPmCatalogWorkspace) => {
    if (workspace.projectId && workspace.projectId !== projectId) {
      setProjectId(workspace.projectId);
      return;
    }
    if (!projectId || !workspace.verified) return;
    setCatalogBusyId(projectId);
    setError('');
    try {
      const opId = crypto.randomUUID();
      const preview = await api.previewProjectDefinitionSource(projectId, workspace.id, opId);
      await api.confirmProjectDefinitionSource(
        projectId,
        workspace.id,
        preview.previewDigest,
        crypto.randomUUID(),
      );
      await Promise.all([loadProjectData(projectId), loadCatalog()]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('pm.definition.errorConfirm'));
    } finally {
      setCatalogBusyId(null);
    }
  };

  return (
    <div ref={canvas} className="plan-canvas" data-testid="plan-view" data-activity-canvas="plan">
      <div className="plan-workspace-layout">
        <div className="plan-workspace-main">
      <header className="plan-header">
        <div className="plan-header__title">
          <ClipboardList size={18} aria-hidden="true" />
          <div>
            <h2>{t('pm.title')}</h2>
            <p>{t('pm.subtitle')}</p>
          </div>
        </div>

        {definitionSelection?.requiresWorkspaceSelection ? null : (
        <nav className="plan-subtabs" role="tablist" aria-label={t('pm.title')}>
          <button type="button" role="tab" aria-selected={tab === 'layout'}
            className={`plan-subtab${tab === 'layout' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="layout" onClick={() => setTab('layout')}>
            <PanelsTopLeft size={13} /><span>{t('pm.layout.title')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'tasks'}
            className={`plan-subtab${tab === 'tasks' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="tasks" onClick={() => setTab('tasks')}>
            <ClipboardList size={13} /><span>{t('pm.tasks.title')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'reviews'}
            className={`plan-subtab${tab === 'reviews' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="reviews" onClick={() => setTab('reviews')}>
            <FileText size={13} /><span>{t('pm.reviews.title')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'artifacts'}
            className={`plan-subtab${tab === 'artifacts' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="artifacts" onClick={() => setTab('artifacts')}>
            <FileText size={13} /><span>{t('pm.artifacts.title')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'okr'}
            className={`plan-subtab${tab === 'okr' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="okr" title={t('pm.okr.title')} onClick={() => setTab('okr')}>
            <Target size={13} /><span>{t('pm.okr.tab')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'overview'}
            className={`plan-subtab${tab === 'overview' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="overview" onClick={() => setTab('overview')}>
            <ClipboardList size={13} /><span>{t('pm.tabs.overview')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'board'}
            className={`plan-subtab${tab === 'board' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="board" onClick={() => setTab('board')}>
            <Kanban size={13} aria-hidden="true" /><span>{t('pm.tabs.board')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'phases'}
            className={`plan-subtab${tab === 'phases' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="phases" onClick={() => setTab('phases')}>
            <Layers size={13} aria-hidden="true" /><span>{t('pm.tabs.phases')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'docs'}
            className={`plan-subtab${tab === 'docs' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="docs" onClick={() => setTab('docs')}>
            <FileText size={13} aria-hidden="true" /><span>{t('pm.tabs.docs')}</span>
          </button>
        </nav>
        )}
      </header>

      {definitionSelection?.requiresWorkspaceSelection ? (
        <ProjectDefinitionSourcePanel
          projectId={projectId}
          projectName={projects.find((project) => project.id === projectId)?.name ?? ''}
          selection={definitionSelection}
          hosts={hosts}
          onConfirmed={() => void loadProjectData(projectId)}
        />
      ) : (
        <>
      {!online ? <div className="plan-alert" role="status">{t('pm.workbench.offline')}</div> : null}
      <div className="plan-workbench__navigation">
        <label>{t('pm.settings.project')}<select value={projectId} disabled={!projects.length}
          onChange={event => setProjectId(event.target.value)}>
          {!projects.length ? <option value="">{t('pm.settings.noProjects')}</option> :
            projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        <button type="button" className="button button--small button--ghost" disabled={!onOpenInbox} onClick={onOpenInbox}><Inbox size={14} />{t('pm.workbench.approvals')}</button>
        <button type="button" className="button button--small button--ghost" disabled={!projectId} aria-expanded={inboxOpen}
          onClick={() => setInboxOpen(value => !value)}><FileText size={14} />{t('pm.workbench.drafts')}</button>
        <button type="button" className="button button--small button--ghost" disabled={!onSelectActivity}
          onClick={() => onSelectActivity?.('sessions')}><MessageSquare size={14} />{t('pm.workbench.sessions')}</button>
        <button type="button" className="button button--small button--ghost" aria-expanded={settingsOpen}
          onClick={() => setSettingsOpen(value => !value)}><Settings size={14} />{t('pm.workbench.settings')}</button>
        <button type="button" className="button button--small button--ghost" disabled={!projectId || loading}
          onClick={() => void loadProjectData(projectId)}><RefreshCw size={14} />{t('pm.actions.refresh')}</button>
      </div>
      <div hidden={!settingsOpen}><PlanSettingsBar
        projects={projects}
        projectId={projectId}
        onSelectProject={setProjectId}
        config={config}
        capabilities={capabilities}
        detectedGithubRepo={catalog?.projects.find((p) => p.id === projectId)?.detectedGithubRepo ?? null}
        onConfigSaved={(next) => {
          setConfig(next);
          void loadProjectData(next.projectId);
        }}
        onReload={() => void loadProjectData(projectId)}
        onOpenTemplates={projectId ? () => setTemplatesOpen(true) : undefined}
        headerActions={
          <>
            <button type="button" className="button button--small button--ghost" disabled={!projectId}
              onClick={() => dispatchPmOpenIntake({ projectId, phases: phaseNames })} data-testid="plan-intake-btn">
              <Sparkles size={12} aria-hidden="true" /><span>{t('pm.actions.intakeChat')}</span>
            </button>
            <button type="button" className="button button--small button--ghost" disabled={!projectId}
              onClick={() => dispatchPmOpenPromote({
                projectId, githubRepo: config?.githubRepo ?? null,
                githubProjectNumber: config?.githubProjectNumber ?? null, phases: phaseNames,
              })} data-testid="plan-promote-btn">
              <UploadCloud size={12} aria-hidden="true" /><span>{t('pm.actions.promote')}</span>
            </button>
            {headerActions}
          </>
        }
      /></div>
      {settingsOpen && projectId ? <React.Suspense fallback={null}>
        <ProjectExtensions key={`${userId}:${projectId}`} userId={userId} projectId={projectId}
          onNavigate={action => {
            if (action === 'open-project-settings') setSettingsOpen(true);
            else setTab(action === 'open-project-tasks' ? 'tasks'
              : action === 'open-project-roadmap' ? 'phases'
              : action === 'open-project-okr' ? 'okr'
              : action === 'open-project-artifacts' ? 'artifacts' : 'overview');
          }} />
      </React.Suspense> : null}

      {error ? (
        <div className="plan-alert plan-alert--error plan-alert--inline" role="alert" title={error}>
          <span>{t('pm.error.load')}</span>
          <button type="button" className="button button--small button--ghost" disabled={!projectId || loading}
            onClick={() => void loadProjectData(projectId)}>{t('pm.error.retry')}</button>
        </div>
      ) : null}
      {projectId && config?.mode === 'github' && config.syncGitHubBoard !== true ? (
        <section className="plan-empty-guide plan-empty-guide--compact" data-testid="plan-github-optin-banner">
          <div className="plan-empty-guide__head">
            <Sparkles size={15} aria-hidden="true" />
            <div>
              <h3>{t('pm.github.optInTitle')}</h3>
              <p>{t('pm.github.optInDesc')}</p>
            </div>
          </div>
          <div className="plan-empty-guide__actions">
            <button
              type="button"
              className="button button--small button--accent"
              disabled={catalogBusyId === projectId}
              data-testid="plan-github-optin-btn"
              onClick={() =>
                void handleToggleSyncGitHub(
                  projectId,
                  true,
                  catalog?.projects.find((p) => p.id === projectId)?.detectedGithubRepo ?? null,
                )
              }
            >
              {t('pm.github.optInEnable')}
            </button>
          </div>
        </section>
      ) : null}
      {resourceErrors.map(message => <div key={message} className="plan-alert plan-alert--error" role="alert">{message}</div>)}
      {projectId && config?.mode === 'markdown' ? <details className="plan-project-context">
        <summary>{t('projectContext.title')}</summary>
        <ProjectContext key={projectId} projectId={projectId} />
      </details> : null}

      {inboxOpen ? <section className="plan-workbench__drafts">
        <h3>{t('pm.workbench.drafts')}</h3>
        <button type="button" disabled={!projectId} onClick={() => dispatchPmOpenIntake({ projectId, phases: phaseNames })}>
          <Sparkles size={14} />{t('pm.actions.intakeChat')}
        </button>
        {!items.some(item => item.status === 'inbox') ? <p className="plan-muted-note">{t('pm.overview.empty')}</p> : null}
      </section> : null}
      {(tab === 'board' || inboxOpen) && projects.find(project => project.id === projectId) ? <IntakeInboxPanel
        key={projectId} userId={userId} project={projects.find(project => project.id === projectId)!} items={items}
        onChanged={() => void loadProjectData(projectId)}
        onSelect={item => handleSelectWorkItem(projectId, item)} onOpenSession={onOpenChatSource}
      /> : null}

      {projectMissing && !loading && !error ? (
        <section className="plan-onboarding" data-testid="plan-onboarding-empty">
          <ClipboardList size={22} aria-hidden="true" className="plan-onboarding__icon" />
          <h3>{t('pm.notFound.title')}</h3>
          <p>{t('pm.notFound.desc')}</p>
          <div className="plan-onboarding__actions">
            <button type="button" className="button button--small button--accent"
              onClick={() => { setProjectMissing(false); setCreateFirst(true); setTab('board'); }}>
              {t('pm.empty.createFirst')}
            </button>
            <button type="button" className="button button--small button--ghost"
              onClick={() => setSettingsOpen(true)}>
              {t('pm.empty.linkRepo')}
            </button>
          </div>
        </section>
      ) : tab === 'tasks' ? (
        <PlanTasks userId={userId} projects={passedProjects ?? projects} onSelectItem={handleSelectWorkItem} />
      ) : tab === 'layout' ? (
        <ProjectLayouts userId={userId} project={projects.find(project => project.id === projectId)}
          hosts={hosts} items={config?.projectId === projectId ? items : []}
          docs={config?.projectId === projectId ? docs : []} runs={runs}
          tracker={config?.projectId !== projectId ? '' : config?.mode === 'markdown' ? 'markdown' : config ? `github:${config.githubRepo}` : ''}
          onOpenTask={item => handleSelectWorkItem(projectId, item)} onOpenSession={onOpenSession} />
      ) : tab === 'artifacts' ? (
        <PlanArtifactsTab key={`${userId}:${projectId}`} userId={userId} projectId={projectId} />
      ) : tab === 'okr' ? (
        <PlanOkr key={userId} userId={userId} projects={passedProjects ?? projects} onSelectItem={handleSelectWorkItem} />
      ) : loading ? (
        <div className="plan-loading">
          <Spinner size={18} />
        </div>
      ) : tab === 'reviews' ? (
        <>
          <PlanReviewsTab key={projectId} projectId={projectId} />
          <ProjectAutomation projectId={projectId} userId={userId} />
        </>
      ) : tab === 'overview' ? (
        <>
        <PlanProgressBar
          items={items}
          phases={phases}
          runs={runs}
          config={config}
          capabilities={capabilities}
          statusFilter={statusFilter}
          priorityFilter={priorityFilter}
          phaseFilter={phaseFilter}
          onStatusFilterChange={setStatusFilter}
          onPriorityFilterChange={setPriorityFilter}
          onPhaseFilterChange={setPhaseFilter}
          onClearFilters={clearFilters}
          onOpenSettings={() => setSettingsOpen(true)}
          onRefresh={projectId ? () => void loadProjectData(projectId) : undefined}
          onOpenBoard={() => setTab('board')}
          showBoardJump
        />
        {projectId ? <React.Suspense fallback={null}>
          <ProjectExtensions key={`slot:${userId}:${projectId}`} userId={userId}
            projectId={projectId} slotOnly />
        </React.Suspense> : null}
        <PlanWorkbench projectId={projectId} items={items} runs={runs}
          tracker={config?.mode === 'markdown' ? 'markdown' : config ? `github:${config.githubRepo}` : ''}
          onSelect={item => handleSelectWorkItem(projectId, item)}
          onCreate={() => { setCreateFirst(true); setTab('board'); }} onDocs={() => setTab('docs')} />
        <RecentArtifacts key={`${userId}:${projectId}`} userId={userId} projectId={projectId}
          onOpen={() => setTab('artifacts')} />
        <PlanOverview items={items} phases={phases} docs={docs} runs={runs} projectId={projectId}
          tracker={config?.mode === 'markdown' ? 'markdown' : config ? `github:${config.githubRepo}` : ''}
          config={config}
          statusFilter={statusFilter}
          priorityFilter={priorityFilter}
          phaseFilter={phaseFilter}
          onSelect={item => handleSelectWorkItem(projectId, item)}
          onDocs={() => setTab('docs')}
          onCreateFirst={() => { setCreateFirst(true); setTab('board'); }}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenTemplates={projectId ? () => setTemplatesOpen(true) : undefined}
          onOpenIntake={projectId ? () => dispatchPmOpenIntake({ projectId, phases: phaseNames }) : undefined}
          onRefresh={projectId ? () => void loadProjectData(projectId) : undefined}
          onClearFilters={clearFilters} />
        </>
      ) : tab === 'board' ? (
        <>
        <PlanProgressBar
          items={items}
          phases={phases}
          runs={runs}
          config={config}
          capabilities={capabilities}
          statusFilter={statusFilter}
          priorityFilter={priorityFilter}
          phaseFilter={phaseFilter}
          onStatusFilterChange={setStatusFilter}
          onPriorityFilterChange={setPriorityFilter}
          onPhaseFilterChange={setPhaseFilter}
          onClearFilters={clearFilters}
          onOpenSettings={() => setSettingsOpen(true)}
          onRefresh={projectId ? () => void loadProjectData(projectId) : undefined}
        />
        <PlanBoardTab
          projectId={projectId}
          initialCreating={createFirst}
          items={items}
          conflicts={conflicts}
          phases={phaseNames}
          runs={runs}
          config={config}
          statusFilter={statusFilter}
          priorityFilter={priorityFilter}
          phaseFilter={phaseFilter}
          onStatusFilterChange={setStatusFilter}
          onPriorityFilterChange={setPriorityFilter}
          onPhaseFilterChange={setPhaseFilter}
          onCreateItem={handleCreateItem}
          onUpdateStatus={handleUpdateStatus}
          onToggleDod={handleToggleDod}
          onSelectItem={(item) => handleSelectWorkItem(projectId, item)}
          onStartWorkItem={(item) => handleStartWorkItem(projectId, item)}
          onOpenSettings={() => setSettingsOpen(true)}
          onRefresh={projectId ? () => void loadProjectData(projectId) : undefined}
          onOpenIntake={projectId ? () => dispatchPmOpenIntake({ projectId, phases: phaseNames }) : undefined}
        />
        </>
      ) : tab === 'phases' ? (
        <>
        <PlanProgressBar
          items={items}
          phases={phases}
          runs={runs}
          config={config}
          capabilities={capabilities}
          statusFilter={statusFilter}
          priorityFilter={priorityFilter}
          phaseFilter={phaseFilter}
          onStatusFilterChange={setStatusFilter}
          onPriorityFilterChange={setPriorityFilter}
          onPhaseFilterChange={setPhaseFilter}
          onClearFilters={clearFilters}
          onOpenSettings={() => setSettingsOpen(true)}
          onRefresh={projectId ? () => void loadProjectData(projectId) : undefined}
          onOpenBoard={() => setTab('board')}
          showBoardJump
        />
        <PlanMilestonesTab projectId={projectId} mode={config?.mode ?? 'markdown'}
          onSelectItem={(item) => handleSelectWorkItem(projectId, item)}
          onSettings={() => setSettingsOpen(true)} />
        <h3 className="pm-milestones__compatibility">{t('pm.milestones.compatibility')}</h3>
        <PlanPhasesTab
          projectId={projectId}
          phases={phases}
          onSelectItem={(item) => handleSelectWorkItem(projectId, item)}
        />
        </>
      ) : (
        <PlanDocsTab
          projectId={projectId}
          docs={docs}
          initialSelectedDoc={initialData?.selectedDoc ?? null}
        />
      )}
      <PlanTemplatesModal
        open={templatesOpen}
        projectId={projectId}
        onClose={() => setTemplatesOpen(false)}
        onApplied={() => void loadProjectData(projectId)}
      />
        </>
      )}
        </div>
        <PlanSourcesSidebar
          projects={projects}
          projectId={projectId}
          catalog={catalog}
          busyProjectId={catalogBusyId}
          onSelectProject={setProjectId}
          onToggleSyncGitHub={(id, enabled, repo) => void handleToggleSyncGitHub(id, enabled, repo)}
          onBindWorkspace={(ws) => void handleBindWorkspace(ws)}
          onRefresh={() => void loadCatalog()}
        />
      </div>
    </div>
  );
}
