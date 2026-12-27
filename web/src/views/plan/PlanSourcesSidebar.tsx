import * as React from 'react';
import { useState } from 'react';
import {
  Folder,
  FolderGit2,
  GitBranch,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
} from 'lucide-react';
import type { LogicalProject } from '../../lib/api';
import type {
  ManagedPmCatalog,
  ManagedPmCatalogProject,
  ManagedPmCatalogWorkspace,
} from '../../lib/api/pm';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';

export interface PlanSourcesSidebarProps {
  projects: readonly LogicalProject[];
  projectId: string;
  catalog: ManagedPmCatalog | null;
  loading?: boolean;
  busyProjectId?: string | null;
  onSelectProject: (projectId: string) => void;
  onToggleSyncGitHub: (projectId: string, enabled: boolean, detectedRepo: string | null) => void;
  onBindWorkspace: (workspace: ManagedPmCatalogWorkspace) => void;
  onRefresh?: () => void;
}

export function PlanSourcesSidebar({
  projects,
  projectId,
  catalog,
  loading = false,
  busyProjectId = null,
  onSelectProject,
  onToggleSyncGitHub,
  onBindWorkspace,
  onRefresh,
}: PlanSourcesSidebarProps) {
  const { t } = useT();
  const [mobileOpen, setMobileOpen] = useState(false);

  const projectRows: ManagedPmCatalogProject[] = catalog?.projects ?? projects.map((project) => ({
    id: project.id,
    name: project.name,
    mode: 'markdown',
    syncGitHubBoard: false,
    pmConfigured: false,
    githubRepo: null,
    githubProjectNumber: null,
    definitionWorkspaceId: null,
    workspaceCount: project.workspaces?.length ?? 0,
    detectedGithubRepo: null,
    hasSovrelDocs: false,
    workspaces: [],
  }));
  const workspaces = catalog?.workspaces ?? [];
  const activeProject = projectRows.find((entry) => entry.id === projectId) ?? null;

  return (
    <aside
      className={`plan-sources-sidebar${mobileOpen ? ' is-open' : ''}`}
      aria-label={t('pm.sidebar.title')}
      data-testid="plan-sources-sidebar"
    >
      <div className="plan-sources-sidebar__head">
        <div className="plan-sources-sidebar__title">
          <FolderGit2 size={14} aria-hidden="true" />
          <h3>{t('pm.sidebar.title')}</h3>
        </div>
        <div className="plan-sources-sidebar__head-actions">
          {onRefresh ? (
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={loading}
              aria-label={t('pm.actions.refresh')}
              onClick={onRefresh}
            >
              <RefreshCw size={12} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className="button button--small button--ghost plan-sources-sidebar__collapse-btn"
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen((value) => !value)}
          >
            {mobileOpen ? <PanelRightClose size={13} aria-hidden="true" /> : <PanelRightOpen size={13} aria-hidden="true" />}
            <span>{t('pm.sidebar.toggle')}</span>
          </button>
        </div>
      </div>

      <p className="plan-sources-sidebar__note">{t('pm.sidebar.managedOnlyNote')}</p>

      <div className="plan-sources-sidebar__body">
        <section className="plan-sources-group" data-testid="plan-sidebar-projects">
          <h4 className="plan-sources-group__title">{t('pm.sidebar.projects')}</h4>
          {projectRows.length === 0 ? (
            <p className="plan-sources-empty">{t('pm.sidebar.noProjects')}</p>
          ) : (
            <ul className="plan-sources-list">
              {projectRows.map((project) => {
                const isActive = project.id === projectId;
                const repoSlug = project.githubRepo ?? project.detectedGithubRepo;
                const toggleDisabled = busyProjectId === project.id;
                return (
                  <li
                    key={project.id}
                    className={`plan-sources-item${isActive ? ' is-active' : ''}`}
                    data-sidebar-project={project.id}
                  >
                    <button
                      type="button"
                      className="plan-sources-item__main"
                      onClick={() => onSelectProject(project.id)}
                    >
                      <span className="plan-sources-item__name" title={project.name}>
                        {project.name}
                      </span>
                      <span className="plan-sources-item__chips">
                        <span className="canvas-chip">
                          {project.mode === 'github' ? 'GitHub' : 'Markdown'}
                        </span>
                        {project.hasSovrelDocs ? (
                          <span className="canvas-chip canvas-chip--ok">
                            {t('pm.sidebar.hasDocs')}
                          </span>
                        ) : null}
                      </span>
                      {repoSlug ? (
                        <span className="plan-sources-item__repo" title={repoSlug}>
                          <GitBranch size={11} aria-hidden="true" />
                          <span>{repoSlug}</span>
                        </span>
                      ) : null}
                    </button>

                    <label className="plan-sources-toggle">
                      <input
                        type="checkbox"
                        role="switch"
                        checked={project.syncGitHubBoard}
                        disabled={toggleDisabled}
                        data-sidebar-gh-toggle={project.id}
                        onChange={(event) =>
                          onToggleSyncGitHub(project.id, event.target.checked, project.detectedGithubRepo)
                        }
                      />
                      <span>{t('pm.sidebar.syncGitHubBoard')}</span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="plan-sources-group" data-testid="plan-sidebar-workspaces">
          <h4 className="plan-sources-group__title">{t('pm.sidebar.workspaces')}</h4>
          {workspaces.length === 0 ? (
            <p className="plan-sources-empty">{t('pm.sidebar.noWorkspaces')}</p>
          ) : (
            <ul className="plan-sources-list">
              {workspaces.map((ws) => {
                const isBound =
                  ws.projectId === projectId &&
                  activeProject?.definitionWorkspaceId === ws.id;
                const belongsOther = Boolean(ws.projectId && ws.projectId !== projectId);
                return (
                  <li
                    key={ws.id}
                    className={`plan-sources-item plan-sources-item--ws${isBound ? ' is-active' : ''}`}
                    data-sidebar-workspace={ws.id}
                  >
                    <div className="plan-sources-item__main">
                      <span className="plan-sources-item__name" title={ws.cwd}>
                        <Folder size={12} aria-hidden="true" />
                        <span>{ws.label}</span>
                      </span>
                      <span className="plan-sources-item__chips">
                        <span className="canvas-chip">{ws.hostName}</span>
                        {ws.branch ? <span className="canvas-chip">{ws.branch}</span> : null}
                        {!ws.projectId ? (
                          <span className="canvas-chip">{t('pm.sidebar.unassigned')}</span>
                        ) : null}
                      </span>
                      {ws.detectedGithubRepo ? (
                        <span className="plan-sources-item__repo" title={ws.detectedGithubRepo}>
                          <GitBranch size={11} aria-hidden="true" />
                          <span>{ws.detectedGithubRepo}</span>
                        </span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      className="button button--small button--ghost plan-sources-item__action"
                      disabled={isBound || (!belongsOther && !ws.verified)}
                      data-sidebar-bind-workspace={ws.id}
                      onClick={() => onBindWorkspace(ws)}
                    >
                      {isBound
                        ? t('pm.sidebar.activeSource')
                        : belongsOther
                          ? t('pm.sidebar.switchProject')
                          : t('pm.sidebar.useSource')}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </aside>
  );
}
