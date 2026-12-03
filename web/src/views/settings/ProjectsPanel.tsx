import { useState } from 'react';
import { LazyPanel } from '../../components/LazyPanel';
import type { SettingsPanelProps } from './view';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export function ProjectsPanel({ snapshot, actions }: SettingsPanelProps) {
  const { t } = useT();
  const [importOpen, setImportOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  return (
    <>
      <LazyPanel
        label={t('settings.projects.panelLabel')}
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
          label={t('settings.projects.importLabel')}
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
