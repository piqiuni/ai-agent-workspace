import { useState } from 'react';
import { LazyPanel } from '../../components/LazyPanel';
import { ProjectWorkspaceSettings } from '../ProjectWorkspaceSettings';
import { ConversationNamingCard } from './ConversationNamingCard';
import type { SettingsPanelProps } from './view';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export function ProjectsPanel({ snapshot, actions }: SettingsPanelProps) {
  const { t } = useT();
  const [importOpen, setImportOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  return (
    <>
      <ProjectWorkspaceSettings
        hosts={snapshot.hosts}
        projects={snapshot.logicalProjects}
        onProjectsChange={actions.onLogicalProjectsChange}
        onNewSession={actions.onNewSession}
        onImportProjects={() => setImportOpen(true)}
        onProjectsImported={actions.onProjectsImported}
        revision={revision}
      />
      <ConversationNamingCard scope="project" projects={snapshot.logicalProjects} />
      {importOpen ? (
        <LazyPanel
          cacheKey="dialog:project-import"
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
              onPaseoImported={() => {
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
