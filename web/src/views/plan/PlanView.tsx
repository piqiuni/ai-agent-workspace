import * as React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ClipboardList, FileText, Kanban, Layers, Sparkles, UploadCloud } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type LogicalProject,
  type OwnerFileConflict,
  type PhaseSummary,
  type PmCapabilities,
  type PmDocEntry,
  type ProjectPmConfig,
  type WorkItem,
  type WorkItemInput,
  type WorkItemStatus,
} from '../../lib/api';
import { Spinner } from '../../components/ui';
import type { ActivityId } from '../shell/activityRegistry';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import { PlanBoardTab } from './PlanBoardTab';
import { PlanDocsTab } from './PlanDocsTab';
import { PlanPhasesTab } from './PlanPhasesTab';
import { PlanSettingsBar } from './PlanSettingsBar';
import { IntakeInboxPanel } from './IntakeInboxPanel';
import type { ChatSource } from './chatIntake';
import {
  dispatchPmOpenDetail,
  dispatchPmOpenIntake,
  dispatchPmOpenPromote,
  dispatchPmOpenStartWork,
  SOVREL_PM_CHANGED_EVENT,
  type PmChangedDetail,
} from '../console/usePmConsoleCoupling';

export type PlanSubTab = 'board' | 'phases' | 'docs';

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
  logicalProjects: passedProjects,
  initialTab = 'board',
  initialData,
  headerActions,
  onSelectWorkItem,
  onStartWorkItem,
  onOpenSession,
  onOpenChatSource,
}: PlanViewProps) {
  const { t } = useT();
  const [projects, setProjects] = useState<readonly LogicalProject[]>(passedProjects ?? []);
  const [projectId, setProjectId] = useState<string>(
    initialData?.config.projectId ?? passedProjects?.[0]?.id ?? '',
  );
  const [tab, setTab] = useState<PlanSubTab>(initialTab);
  const [config, setConfig] = useState<ProjectPmConfig | null>(initialData?.config ?? null);
  const [capabilities, setCapabilities] = useState<PmCapabilities | null>(
    initialData?.capabilities ?? null,
  );
  const [items, setItems] = useState<WorkItem[]>(initialData?.items ?? []);
  const [conflicts, setConflicts] = useState<OwnerFileConflict[]>(initialData?.conflicts ?? []);
  const [phases, setPhases] = useState<PhaseSummary[]>(initialData?.phases ?? []);
  const [docs, setDocs] = useState<PmDocEntry[]>(initialData?.docs ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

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
    if (passedProjects && passedProjects.length > 0) {
      setProjects(passedProjects);
      setProjectId((prev) => prev || passedProjects[0]?.id || '');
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
      .catch(() => {
        /* ignore if unauthenticated/fixture */
      });
    return () => {
      active = false;
    };
  }, [initialData, passedProjects]);

  const loadProjectData = useCallback(
    async (targetId: string) => {
      if (!targetId) return;
      setLoading(true);
      setError('');
      try {
        const [cfgRes, capRes, boardRes, phaseRes, docsRes] = await Promise.all([
          api.pmConfig(targetId),
          api.pmCapabilities(targetId),
          api.pmBoard(targetId).catch(() => ({ items: [] as WorkItem[], conflicts: [] as OwnerFileConflict[] })),
          api.pmPhases(targetId).catch(() => ({ phases: [] as PhaseSummary[] })),
          api.pmDocs(targetId).catch(() => ({ docs: [] as PmDocEntry[] })),
        ]);
        setConfig(cfgRes.config);
        setCapabilities(capRes.capabilities);
        setItems(boardRes.items);
        setConflicts(boardRes.conflicts);
        setPhases(phaseRes.phases);
        setDocs(docsRes.docs);
      } catch (cause) {
        setError(cause instanceof ApiError ? cause.message : t('pm.error.load'));
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    if (initialData || !projectId) return;
    void loadProjectData(projectId);
  }, [initialData, loadProjectData, projectId]);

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
      dispatchPmOpenStartWork({ projectId: pid, item, conflicts });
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
    try {
      await api.createPmItem(projectId, input);
      await loadProjectData(projectId);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t('pm.error.save'));
    }
  };

  const handleUpdateStatus = async (ref: string, status: WorkItemStatus) => {
    if (!projectId) return;
    setError('');
    try {
      await api.updatePmItem(projectId, ref, { status });
      await loadProjectData(projectId);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t('pm.error.save'));
    }
  };

  const handleToggleDod = async (ref: string, dodIndex: number, checked: boolean) => {
    if (!projectId) return;
    setError('');
    try {
      await api.updatePmItem(projectId, ref, { dodIndex, dodChecked: checked });
      await loadProjectData(projectId);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t('pm.error.save'));
    }
  };

  return (
    <div className="plan-canvas" data-testid="plan-view" data-activity-canvas="plan">
      <header className="plan-header">
        <div className="plan-header__title">
          <ClipboardList size={18} aria-hidden="true" />
          <div>
            <h2>{t('pm.title')}</h2>
            <p>{t('pm.subtitle')}</p>
          </div>
        </div>

        <nav className="plan-subtabs" role="tablist" aria-label={t('pm.title')}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'board'}
            className={`plan-subtab${tab === 'board' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="board"
            onClick={() => setTab('board')}
          >
            <Kanban size={13} aria-hidden="true" />
            <span>{t('pm.tabs.board')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'phases'}
            className={`plan-subtab${tab === 'phases' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="phases"
            onClick={() => setTab('phases')}
          >
            <Layers size={13} aria-hidden="true" />
            <span>{t('pm.tabs.phases')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'docs'}
            className={`plan-subtab${tab === 'docs' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="docs"
            onClick={() => setTab('docs')}
          >
            <FileText size={13} aria-hidden="true" />
            <span>{t('pm.tabs.docs')}</span>
          </button>
        </nav>
      </header>

      <PlanSettingsBar
        projects={projects}
        projectId={projectId}
        onSelectProject={setProjectId}
        config={config}
        capabilities={capabilities}
        onConfigSaved={(next) => {
          setConfig(next);
          void loadProjectData(next.projectId);
        }}
        onReload={() => void loadProjectData(projectId)}
        headerActions={
          <>
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={!projectId}
              onClick={() =>
                dispatchPmOpenIntake({ projectId, phases: phaseNames })
              }
              data-testid="plan-intake-btn"
            >
              <Sparkles size={12} aria-hidden="true" />
              <span>{t('pm.actions.intakeChat')}</span>
            </button>
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={!projectId}
              onClick={() =>
                dispatchPmOpenPromote({
                  projectId,
                  githubRepo: config?.githubRepo ?? null,
                  githubProjectNumber: config?.githubProjectNumber ?? null,
                  phases: phaseNames,
                })
              }
              data-testid="plan-promote-btn"
            >
              <UploadCloud size={12} aria-hidden="true" />
              <span>{t('pm.actions.promote')}</span>
            </button>
            {headerActions}
          </>
        }
      />

      {error ? (
        <div className="plan-alert plan-alert--error" role="alert">
          {error}
        </div>
      ) : null}

      {tab === 'board' && projects.find(project => project.id === projectId) ? <IntakeInboxPanel
        key={projectId} userId={userId} project={projects.find(project => project.id === projectId)!} items={items}
        onChanged={() => void loadProjectData(projectId)}
        onSelect={item => handleSelectWorkItem(projectId, item)} onOpenSession={onOpenChatSource}
      /> : null}

      {loading ? (
        <div className="plan-loading">
          <Spinner size={18} />
        </div>
      ) : tab === 'board' ? (
        <PlanBoardTab
          items={items}
          conflicts={conflicts}
          phases={phaseNames}
          onCreateItem={handleCreateItem}
          onUpdateStatus={handleUpdateStatus}
          onToggleDod={handleToggleDod}
          onSelectItem={(item) => handleSelectWorkItem(projectId, item)}
          onStartWorkItem={(item) => handleStartWorkItem(projectId, item)}
        />
      ) : tab === 'phases' ? (
        <PlanPhasesTab
          projectId={projectId}
          phases={phases}
          onSelectItem={(item) => handleSelectWorkItem(projectId, item)}
        />
      ) : (
        <PlanDocsTab
          projectId={projectId}
          docs={docs}
          initialSelectedDoc={initialData?.selectedDoc ?? null}
        />
      )}
    </div>
  );
}
