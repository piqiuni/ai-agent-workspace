import * as React from 'react';
import { useEffect, useState } from 'react';
import { BookOpen, X } from 'lucide-react';
import { useT } from '../../i18n/store';
import '../../i18n/projectContextCatalogs';
import { projectContextApi, type ProjectContextSelection } from '../../lib/api/projectContext';
import { ProjectContext } from '../../views/plan/context/ProjectContext';
import { IconButton } from '../ui';

export function ComposerProjectContext({ hostId, sessionId, enabled, selection, onSelect }: {
  hostId: string | null;
  sessionId: string | null;
  enabled: boolean;
  selection: ProjectContextSelection | null;
  onSelect: (selection: ProjectContextSelection | null) => void;
}) {
  const { t } = useT();
  const [projectId, setProjectId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let active = true;
    setOpen(false); setProjectId(null); onSelect(null);
    if (hostId && sessionId && enabled) {
      void projectContextApi.sessionProject(hostId, sessionId).then(result => {
        if (active) setProjectId(result.projectId);
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [hostId, sessionId, enabled]);
  if (!projectId || !enabled) return null;
  return <div className="composer-project-context">
    <IconButton icon={BookOpen} label={t('projectContext.title')} onClick={() => setOpen(value => !value)} />
    {selection ? <span>{t('projectContext.title')} · {selection.text.length}
      <IconButton icon={X} label={t('projectContext.remove')} onClick={() => onSelect(null)} /></span> : null}
    {open ? <div className="composer-project-context-picker">
      <div className="project-context-toolbar"><strong>{t('projectContext.title')}</strong>
        <IconButton icon={X} label={t('projectContext.close')} onClick={() => setOpen(false)} /></div>
      <ProjectContext projectId={projectId} onAttach={value => { onSelect(value); setOpen(false); }} />
    </div> : null}
  </div>;
}
