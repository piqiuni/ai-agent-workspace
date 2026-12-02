import { Folder } from 'lucide-react';
import { Spinner } from './ui';
import { useT } from '../i18n/store';

export type WorkspaceOnboardingProbeStatus = 'unknown' | 'ready' | 'missing' | 'checking';

export function WorkspaceOnboardingCard({
  scopeHostName,
  hostCount,
  visibleSessionCount,
  cliProbe,
  onCheckCli,
  onAddHost,
  onNewSession,
}: {
  scopeHostName: string;
  hostCount: number;
  visibleSessionCount: number;
  cliProbe: { status: WorkspaceOnboardingProbeStatus; detail: string };
  onCheckCli: () => void;
  onAddHost: () => void;
  onNewSession: () => void;
}) {
  const { t } = useT();
  return (
    <section className="workbench-guide" aria-label={t('common.label.workspaceSetupGuide')}>
      <header className="workbench-guide__head">
        <Folder size={14} aria-hidden="true" />
        <h1>{t('workspace.onboarding.title')}</h1>
        <span>{scopeHostName}</span>
      </header>
      <ol className="workbench-guide__steps">
        <li
          className={
            'workbench-guide__step workbench-guide__step--' + cliProbe.status
          }
        >
          <span className="workbench-guide__index" aria-hidden="true">1</span>
          <div className="workbench-guide__copy">
            <span className="workbench-guide__title">{t('workspace.onboarding.detectCli')}</span>
            <span className="workbench-guide__detail">{cliProbe.detail}</span>
          </div>
          <button
            type="button"
            className="button button--small"
            disabled={cliProbe.status === 'checking'}
            onClick={onCheckCli}
          >
            {cliProbe.status === 'checking' ? <Spinner /> : null}
            {t('workspace.onboarding.checkCli')}
          </button>
        </li>
        <li className="workbench-guide__step">
          <span className="workbench-guide__index" aria-hidden="true">2</span>
          <div className="workbench-guide__copy">
            <span className="workbench-guide__title">{t('workspace.onboarding.addProject')}</span>
            <span className="workbench-guide__detail">
              {t('workspace.onboarding.stats', {
                hosts: hostCount,
                sessions: visibleSessionCount,
              })}
            </span>
          </div>
          <button
            type="button"
            className="button button--small"
            onClick={onAddHost}
          >
            {t('workspace.onboarding.addHost')}
          </button>
        </li>
        <li className="workbench-guide__step">
          <span className="workbench-guide__index" aria-hidden="true">3</span>
          <div className="workbench-guide__copy">
            <span className="workbench-guide__title">{t('workspace.onboarding.openFirstTab')}</span>
            <span className="workbench-guide__detail">
              {t('workspace.onboarding.pickSession')}
            </span>
          </div>
          <button
            type="button"
            className="button button--small button--accent"
            onClick={onNewSession}
          >
            {t('workspace.onboarding.newSession')}
          </button>
        </li>
      </ol>
    </section>
  );
}
