import { LazyPanel } from '../../components/LazyPanel';
import type { SettingsPanelProps } from './view';

export function ProjectsPanel({ snapshot, actions }: SettingsPanelProps) {
  return (
    <LazyPanel
      label="Projects and workspaces"
      load={() =>
        import('../ProjectWorkspaceSettings').then((module) => ({
          default: module.ProjectWorkspaceSettings,
        }))
      }
      render={(ProjectWorkspaceSettings) => (
        <ProjectWorkspaceSettings
          hosts={snapshot.hosts}
          projects={snapshot.logicalProjects}
          onProjectsChange={actions.onLogicalProjectsChange}
          onNewSession={actions.onNewSession}
        />
      )}
    />
  );
}
