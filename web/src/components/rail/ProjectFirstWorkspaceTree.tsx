import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight, FolderKanban } from 'lucide-react';
import type { Host } from '../../lib/api';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import type { ProjectFirstTreeModel } from '../../lib/projectFirstGroups';
import { useT } from '../../i18n/store';
import { NoProjectWorkspaceGroup } from './NoProjectWorkspaceGroup';

export interface ProjectFirstWorkspaceTreeProps {
  model: ProjectFirstTreeModel;
  selectedWorkspaceKey: string | null;
  collapsedProjects: ReadonlySet<string>;
  standaloneExpanded: boolean;
  unmanagedExpanded: boolean;
  onToggleProject: (projectId: string) => void;
  onToggleStandalone: () => void;
  onToggleUnmanaged: () => void;
  renderWorkspace: (
    ws: PaseoWorkspaceNode,
    unmanaged: boolean,
    host: Host,
    showHostBadge: boolean,
  ) => ReactNode;
  onSelectWorkspace: (node: PaseoWorkspaceNode) => void;
  onNewSessionForWorkspace?: (node: PaseoWorkspaceNode) => void;
  onCreateStandalone?: (hostId: string) => void;
  onToggleWorkspacePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
  onRequestArchiveWorkspace?: (node: PaseoWorkspaceNode) => void;
  defaultHostId?: string | null;
}

export function ProjectFirstWorkspaceTree({
  model,
  selectedWorkspaceKey,
  collapsedProjects,
  standaloneExpanded,
  unmanagedExpanded,
  onToggleProject,
  onToggleStandalone,
  onToggleUnmanaged,
  renderWorkspace,
  onSelectWorkspace,
  onNewSessionForWorkspace,
  onCreateStandalone,
  onToggleWorkspacePin,
  onRequestArchiveWorkspace,
  defaultHostId,
}: ProjectFirstWorkspaceTreeProps) {
  const { t } = useT();
  const standaloneHostByKey = new Map(
    model.standalone.map((entry) => [entry.node.workspaceKey, entry.host]),
  );
  const createStandaloneHandler =
    onCreateStandalone && defaultHostId
      ? () => onCreateStandalone(defaultHostId)
      : undefined;

  return (
    <div
      className="paseo-tree paseo-tree--by-project"
      role="tree"
      data-sidebar-grouping="by-project"
      aria-label={t('rail.title.workspaces')}
    >
      {model.projects.length === 0 &&
      model.standalone.length === 0 &&
      model.unmanaged.length === 0 ? (
        <div className="paseo-host__empty">{t('rail.host.noWorkspaces')}</div>
      ) : null}

      {model.projects.map((project) => {
        const collapsed = collapsedProjects.has(project.projectId);
        return (
          <section
            key={project.projectId}
            className="paseo-project"
            data-project-group={project.projectId}
            role="treeitem"
            aria-expanded={!collapsed}
          >
            <div className="paseo-project__head">
              <button
                type="button"
                className="paseo-project__toggle"
                aria-expanded={!collapsed}
                aria-label={
                  collapsed
                    ? t('rail.project.expandWorkspaces', { name: project.name })
                    : t('rail.project.collapseWorkspaces', { name: project.name })
                }
                data-project-toggle={project.projectId}
                title={project.name}
                onClick={() => onToggleProject(project.projectId)}
              >
                {collapsed ? (
                  <ChevronRight size={12} aria-hidden="true" />
                ) : (
                  <ChevronDown size={12} aria-hidden="true" />
                )}
                <FolderKanban size={12} aria-hidden="true" />
                <span className="paseo-project__name">{project.name}</span>
                <span
                  className="paseo-project__count"
                  title={t('rail.project.workspacesCount', {
                    count: project.workspaces.length,
                  })}
                >
                  {project.workspaces.length}
                </span>
              </button>
            </div>

            {!collapsed ? (
              <div className="paseo-workspaces" role="group">
                {project.workspaces.map(({ node, host }) =>
                  renderWorkspace(node, false, host, true),
                )}
              </div>
            ) : null}
          </section>
        );
      })}

      <NoProjectWorkspaceGroup
        hostId="standalone"
        items={model.standalone.map((entry) => entry.node)}
        selectedWorkspaceKey={selectedWorkspaceKey}
        collapsible
        expanded={standaloneExpanded}
        onToggleExpanded={onToggleStandalone}
        renderItem={(ws) => {
          const host = standaloneHostByKey.get(ws.workspaceKey);
          if (!host) return null;
          return renderWorkspace(ws, false, host, true);
        }}
        onSelectWorkspace={onSelectWorkspace}
        onNewSessionForWorkspace={onNewSessionForWorkspace}
        onCreateStandalone={createStandaloneHandler}
        onTogglePin={onToggleWorkspacePin}
        onRequestArchive={onRequestArchiveWorkspace}
      />

      {model.unmanaged.length > 0 ? (
        <div className="paseo-unmanaged" data-unmanaged-group="by-project">
          <button
            type="button"
            className="paseo-unmanaged__toggle"
            aria-expanded={unmanagedExpanded}
            data-unmanaged-toggle="all"
            onClick={onToggleUnmanaged}
          >
            {unmanagedExpanded ? (
              <ChevronDown size={11} aria-hidden="true" />
            ) : (
              <ChevronRight size={11} aria-hidden="true" />
            )}
            <span>{t('rail.host.unmanaged', { count: model.unmanaged.length })}</span>
          </button>

          {unmanagedExpanded ? (
            <div className="paseo-unmanaged__list" role="group">
              {model.unmanaged.map(({ node, host }) =>
                renderWorkspace(node, true, host, true),
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface ProjectFirstWorkspaceCardsProps {
  model: ProjectFirstTreeModel;
  selectedWorkspaceKey: string | null;
  collapsedProjects: ReadonlySet<string>;
  standaloneExpanded: boolean;
  unmanagedExpanded: boolean;
  onToggleProject: (projectId: string) => void;
  onToggleStandalone: () => void;
  onToggleUnmanaged: () => void;
  renderCard: (
    ws: PaseoWorkspaceNode,
    unmanaged: boolean,
    host: Host,
    showHostBadge: boolean,
  ) => ReactNode;
  onSelectWorkspace: (node: PaseoWorkspaceNode) => void;
  onNewSessionForWorkspace?: (node: PaseoWorkspaceNode) => void;
  onCreateStandalone?: (hostId: string) => void;
  onTogglePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
  onRequestArchive?: (node: PaseoWorkspaceNode) => void;
  defaultHostId?: string | null;
  orphanContent?: ReactNode;
}

export function ProjectFirstWorkspaceCards({
  model,
  selectedWorkspaceKey,
  collapsedProjects,
  standaloneExpanded,
  unmanagedExpanded,
  onToggleProject,
  onToggleStandalone,
  onToggleUnmanaged,
  renderCard,
  onSelectWorkspace,
  onNewSessionForWorkspace,
  onCreateStandalone,
  onTogglePin,
  onRequestArchive,
  defaultHostId,
  orphanContent,
}: ProjectFirstWorkspaceCardsProps) {
  const { t } = useT();
  const standaloneHostByKey = new Map(
    model.standalone.map((entry) => [entry.node.workspaceKey, entry.host]),
  );
  const createStandaloneHandler =
    onCreateStandalone && defaultHostId
      ? () => onCreateStandalone(defaultHostId)
      : undefined;

  return (
    <div
      className="ws-rail-hosts ws-rail-hosts--by-project"
      data-sidebar-grouping="by-project"
    >
      {model.projects.map((project) => {
        const collapsed = collapsedProjects.has(project.projectId);
        return (
          <section
            key={project.projectId}
            className="ws-rail-host paseo-project"
            data-project-group={project.projectId}
          >
            <div className="paseo-project__head">
              <button
                type="button"
                className="paseo-project__toggle"
                aria-expanded={!collapsed}
                data-project-toggle={project.projectId}
                title={project.name}
                onClick={() => onToggleProject(project.projectId)}
              >
                {collapsed ? (
                  <ChevronRight size={12} aria-hidden="true" />
                ) : (
                  <ChevronDown size={12} aria-hidden="true" />
                )}
                <FolderKanban size={12} aria-hidden="true" />
                <span className="paseo-project__name">{project.name}</span>
                <span className="paseo-project__count">{project.workspaces.length}</span>
              </button>
            </div>
            {!collapsed ? (
              <div className="ws-rail-host__cards">
                {project.workspaces.map(({ node, host }) =>
                  renderCard(node, false, host, true),
                )}
              </div>
            ) : null}
          </section>
        );
      })}

      <NoProjectWorkspaceGroup
        hostId="standalone"
        items={model.standalone.map((entry) => entry.node)}
        selectedWorkspaceKey={selectedWorkspaceKey}
        className="ws-rail-no-project"
        collapsible
        expanded={standaloneExpanded}
        onToggleExpanded={onToggleStandalone}
        renderItem={(ws) => {
          const host = standaloneHostByKey.get(ws.workspaceKey);
          if (!host) return null;
          return renderCard(ws, false, host, true);
        }}
        onSelectWorkspace={onSelectWorkspace}
        onNewSessionForWorkspace={onNewSessionForWorkspace}
        onCreateStandalone={createStandaloneHandler}
        onTogglePin={onTogglePin}
        onRequestArchive={onRequestArchive}
      />

      {orphanContent}

      {model.unmanaged.length > 0 ? (
        <div className="ws-rail-unmanaged" data-unmanaged-group="by-project">
          <button
            type="button"
            className="ws-rail-unmanaged__toggle"
            aria-expanded={unmanagedExpanded}
            data-unmanaged-toggle="all"
            onClick={onToggleUnmanaged}
          >
            {unmanagedExpanded ? (
              <ChevronDown size={11} aria-hidden="true" />
            ) : (
              <ChevronRight size={11} aria-hidden="true" />
            )}
            <span>{t('rail.host.unmanaged', { count: model.unmanaged.length })}</span>
          </button>
          {unmanagedExpanded ? (
            <div className="ws-rail-unmanaged__list">
              {model.unmanaged.map(({ node, host }) =>
                renderCard(node, true, host, true),
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
