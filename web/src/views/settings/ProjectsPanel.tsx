import { useState } from 'react';
import { LazyPanel } from '../../components/LazyPanel';
import type { SettingsPanelProps } from './view';

export function ProjectsPanel({ snapshot, actions }: SettingsPanelProps) {
  const [importOpen, setImportOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  return (
    <>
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
            onImportProjects={() => setImportOpen(true)}
            revision={revision}
          />
        )}
      />
      {importOpen ? (
        <LazyPanel
          label="Import projects"
          onClose={() => setImportOpen(false)}
          load={() =>
            import('../ProjectImportDialog').then((module) => ({
              default: module.ProjectImportDialog,
            }))
          }
          render={(ProjectImportDialog) => (
            <ProjectImportDialog
              hosts={snapshot.hosts}
              logicalProjects={snapshot.logicalProjects}
              onClose={() => setImportOpen(false)}
              onImported={() => {
                setImportOpen(false);
                setRevision((value) => value + 1);
                actions.onProjectsImported();
              }}
            />
          )}
        />
      ) : null}
    </>
  );
}
