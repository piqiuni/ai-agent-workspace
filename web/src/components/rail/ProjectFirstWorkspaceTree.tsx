import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight, FolderKanban } from 'lucide-react';
import type { Host } from '../../lib/api';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import type { ProjectFirstTreeModel } from '../../lib/projectFirstGroups';
import { useT } from '../../i18n/store';

export interface ProjectFirstWorkspaceTreeProps {
  model: ProjectFirstTreeModel;
  collapsedProjects: ReadonlySet<string>;
  unmanagedExpanded: boolean;
  hiddenUnmanagedCount?: number;
  onToggleProject: (projectId: string) => void;
  onToggleUnmanaged: () => void;
  onRestoreHiddenUnmanaged?: () => void;
  renderWorkspace: (
    ws: PaseoWorkspaceNode,
    unmanaged: boolean,
    host: Host,
    showHostBadge: boolean,
    flattenedProjectId?: string | null,
  ) => ReactNode;
}

export function ProjectFirstWorkspaceTree({
  model,
  collapsedProjects,
  unmanagedExpanded,
  hiddenUnmanagedCount = 0,
  onToggleProject,
  onToggleUnmanaged,
  onRestoreHiddenUnmanaged,
  renderWorkspace,
}: ProjectFirstWorkspaceTreeProps) {
  const { t } = useT();
  const isEmpty = model.topLevel.length === 0 && model.unmanaged.length === 0;
  const unmanagedHint = t('rail.host.unmanagedHint');

  return (
    <div
      className="paseo-tree paseo-tree--by-project"
      role="tree"
      data-sidebar-grouping="by-project"
      aria-label={t('rail.title.workspaces')}
    >
      {isEmpty ? (
        <div className="paseo-host__empty">{t('rail.host.noWorkspaces')}</div>
      ) : null}

      {model.topLevel.map((item) => {
        if (item.kind === 'workspace') {
          return renderWorkspace(
            item.entry.node,
            false,
            item.entry.host,
            true,
            item.projectId,
          );
        }
        const project = item.group;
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
                  aria-label={t('rail.project.workspacesCount', {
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

      {model.unmanaged.length > 0 || hiddenUnmanagedCount > 0 ? (
        <div className="paseo-unmanaged" data-unmanaged-group="by-project">
          {model.unmanaged.length > 0 ? (
            <>
              <button
                type="button"
                className="paseo-unmanaged__toggle"
                aria-expanded={unmanagedExpanded}
                data-unmanaged-toggle="all"
                title={unmanagedHint}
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
                  <div className="paseo-unmanaged__hint">{unmanagedHint}</div>
                  {model.unmanaged.map(({ node, host }) =>
                    renderWorkspace(node, true, host, true),
                  )}
                  {hiddenUnmanagedCount > 0 && onRestoreHiddenUnmanaged ? (
                    <button
                      type="button"
                      className="paseo-unmanaged__restore"
                      data-unmanaged-restore="all"
                      onClick={onRestoreHiddenUnmanaged}
                    >
                      {t('rail.host.unmanagedRestoreHidden', {
                        count: hiddenUnmanagedCount,
                      })}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : hiddenUnmanagedCount > 0 && onRestoreHiddenUnmanaged ? (
            <button
              type="button"
              className="paseo-unmanaged__restore"
              data-unmanaged-restore="all"
              onClick={onRestoreHiddenUnmanaged}
            >
              {t('rail.host.unmanagedRestoreHidden', { count: hiddenUnmanagedCount })}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface ProjectFirstWorkspaceCardsProps {
  model: ProjectFirstTreeModel;
  collapsedProjects: ReadonlySet<string>;
  unmanagedExpanded: boolean;
  hiddenUnmanagedCount?: number;
  onToggleProject: (projectId: string) => void;
  onToggleUnmanaged: () => void;
  onRestoreHiddenUnmanaged?: () => void;
  renderCard: (
    ws: PaseoWorkspaceNode,
    unmanaged: boolean,
    host: Host,
    showHostBadge: boolean,
    flattenedProjectId?: string | null,
  ) => ReactNode;
  orphanContent?: ReactNode;
}

export function ProjectFirstWorkspaceCards({
  model,
  collapsedProjects,
  unmanagedExpanded,
  hiddenUnmanagedCount = 0,
  onToggleProject,
  onToggleUnmanaged,
  onRestoreHiddenUnmanaged,
  renderCard,
  orphanContent,
}: ProjectFirstWorkspaceCardsProps) {
  const { t } = useT();
  const unmanagedHint = t('rail.host.unmanagedHint');

  return (
    <div
      className="ws-rail-hosts ws-rail-hosts--by-project"
      data-sidebar-grouping="by-project"
    >
      {model.topLevel.map((item) => {
        if (item.kind === 'workspace') {
          return renderCard(
            item.entry.node,
            false,
            item.entry.host,
            true,
            item.projectId,
          );
        }
        const project = item.group;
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
                <span
                  className="paseo-project__count"
                  title={t('rail.project.workspacesCount', {
                    count: project.workspaces.length,
                  })}
                  aria-label={t('rail.project.workspacesCount', {
                    count: project.workspaces.length,
                  })}
                >
                  {project.workspaces.length}
                </span>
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

      {orphanContent}

      {model.unmanaged.length > 0 || hiddenUnmanagedCount > 0 ? (
        <div className="ws-rail-unmanaged" data-unmanaged-group="by-project">
          {model.unmanaged.length > 0 ? (
            <>
              <button
                type="button"
                className="ws-rail-unmanaged__toggle"
                aria-expanded={unmanagedExpanded}
                data-unmanaged-toggle="all"
                title={unmanagedHint}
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
                  <div className="paseo-unmanaged__hint">{unmanagedHint}</div>
                  {model.unmanaged.map(({ node, host }) =>
                    renderCard(node, true, host, true),
                  )}
                  {hiddenUnmanagedCount > 0 && onRestoreHiddenUnmanaged ? (
                    <button
                      type="button"
                      className="paseo-unmanaged__restore"
                      data-unmanaged-restore="all"
                      onClick={onRestoreHiddenUnmanaged}
                    >
                      {t('rail.host.unmanagedRestoreHidden', {
                        count: hiddenUnmanagedCount,
                      })}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : hiddenUnmanagedCount > 0 && onRestoreHiddenUnmanaged ? (
            <button
              type="button"
              className="paseo-unmanaged__restore"
              data-unmanaged-restore="all"
              onClick={onRestoreHiddenUnmanaged}
            >
              {t('rail.host.unmanagedRestoreHidden', { count: hiddenUnmanagedCount })}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
