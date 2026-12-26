import { useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  MessageSquarePlus,
  Plus,
  RefreshCw,
} from 'lucide-react';
import type { SessionSummary } from '../lib/api';
import { formatRelative } from '../lib/format';
import { sanitizeSessionDisplayTitle } from '../lib/sessionTitle';
import { isOnboardingCompleted } from '../views/onboarding/onboardingState';
import { Spinner } from './ui';
import { useT } from '../i18n/store';

export type WorkspaceOnboardingProbeStatus = 'unknown' | 'ready' | 'missing' | 'checking';

export interface WorkspaceQuickResumeItem {
  hostId: string;
  hostName: string;
  session: SessionSummary;
}

export function shouldShowQuickResume({
  hostCount,
  visibleSessionCount,
  cliStatus,
  onboardingCompleted,
}: {
  hostCount: number;
  visibleSessionCount: number;
  cliStatus: WorkspaceOnboardingProbeStatus;
  onboardingCompleted?: boolean;
}): boolean {
  if (hostCount <= 0) return false;
  return (
    visibleSessionCount > 0 ||
    cliStatus === 'ready' ||
    Boolean(onboardingCompleted)
  );
}

export function WorkspaceOnboardingCard({
  scopeHostName,
  hostCount,
  visibleSessionCount,
  cliProbe,
  recentSessions = [],
  onSelectSession,
  onCheckCli,
  onAddHost,
  onNewSession,
}: {
  scopeHostName: string;
  hostCount: number;
  visibleSessionCount: number;
  cliProbe: { status: WorkspaceOnboardingProbeStatus; detail: string };
  recentSessions?: readonly WorkspaceQuickResumeItem[];
  onSelectSession?: (hostId: string, sessionId: string) => void;
  onCheckCli: () => void;
  onAddHost: () => void;
  onNewSession: () => void;
}) {
  const { t } = useT();
  const [guideExpanded, setGuideExpanded] = useState(false);
  const quickResumeMode = shouldShowQuickResume({
    hostCount,
    visibleSessionCount,
    cliStatus: cliProbe.status,
    onboardingCompleted: isOnboardingCompleted(),
  });

  if (quickResumeMode) {
    return (
      <section
        className="workbench-guide workbench-resume"
        aria-label={t('workspace.resume.title')}
        data-testid="workspace-quick-resume"
      >
        <header className="workbench-guide__head">
          <Folder size={14} aria-hidden="true" />
          <h1>{t('workspace.resume.title')}</h1>
          <span>{scopeHostName}</span>
        </header>

        <div className="workbench-resume__status">
          <div className="workbench-resume__status-copy">
            <span className="workbench-resume__stats">
              {t('workspace.onboarding.stats', {
                hosts: hostCount,
                sessions: visibleSessionCount,
              })}
            </span>
            <span
              className={`workbench-resume__cli workbench-resume__cli--${cliProbe.status}`}
            >
              {cliProbe.status === 'checking' ? (
                <Spinner size={11} />
              ) : cliProbe.status === 'ready' ? (
                <CheckCircle2 size={12} aria-hidden="true" />
              ) : null}
              <span>{cliProbe.detail}</span>
            </span>
          </div>
          <div className="workbench-resume__actions">
            <button
              type="button"
              className="button button--small button--accent"
              onClick={onNewSession}
            >
              <MessageSquarePlus size={12} aria-hidden="true" />
              <span>{t('workspace.onboarding.newSession')}</span>
            </button>
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={cliProbe.status === 'checking'}
              onClick={onCheckCli}
            >
              {cliProbe.status === 'checking' ? (
                <Spinner size={11} />
              ) : (
                <RefreshCw size={11} aria-hidden="true" />
              )}
              <span>{t('workspace.resume.recheckCli')}</span>
            </button>
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={onAddHost}
            >
              <Plus size={12} aria-hidden="true" />
              <span>{t('workspace.onboarding.addHost')}</span>
            </button>
          </div>
        </div>

        <div className="workbench-resume__recent">
          <div className="workbench-resume__recent-head">
            <Clock size={12} aria-hidden="true" />
            <span>{t('workspace.resume.recentHeading')}</span>
          </div>
          {recentSessions.length === 0 ? (
            <p className="workbench-guide__detail workbench-resume__empty">
              {t('workspace.resume.noRecent')}
            </p>
          ) : (
            <ul className="workbench-resume__list">
              {recentSessions.map((item) => {
                const displayTitle = sanitizeSessionDisplayTitle(item.session.title, {
                  fallbackText: item.session.preview,
                  cwd: item.session.cwd,
                  updatedAt: item.session.updatedAt,
                  untitledLabel: t('console.title.untitledSession'),
                });
                const relativeTime = item.session.updatedAt
                  ? formatRelative(item.session.updatedAt)
                  : '';
                return (
                  <li key={`${item.hostId}:${item.session.id}`}>
                    <button
                      type="button"
                      className="workbench-resume__item"
                      onClick={() =>
                        onSelectSession?.(item.hostId, item.session.id)
                      }
                    >
                      <span className="workbench-resume__item-title">
                        {displayTitle}
                      </span>
                      <span className="workbench-resume__item-meta">
                        <span className="workbench-resume__item-host">
                          {item.hostName}
                        </span>
                        {relativeTime ? (
                          <>
                            <span
                              className="workbench-resume__item-sep"
                              aria-hidden="true"
                            >
                              ·
                            </span>
                            <span>{relativeTime}</span>
                          </>
                        ) : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="workbench-resume__guide-toggle">
          <button
            type="button"
            className="button button--small button--ghost"
            aria-expanded={guideExpanded}
            onClick={() => setGuideExpanded((open) => !open)}
          >
            {guideExpanded ? (
              <ChevronDown size={12} aria-hidden="true" />
            ) : (
              <ChevronRight size={12} aria-hidden="true" />
            )}
            <span>
              {guideExpanded
                ? t('workspace.resume.hideGuide')
                : t('workspace.resume.showGuide')}
            </span>
          </button>
        </div>

        {guideExpanded ? (
          <ol className="workbench-guide__steps">
            <li
              className={
                'workbench-guide__step workbench-guide__step--' + cliProbe.status
              }
            >
              <span className="workbench-guide__index" aria-hidden="true">1</span>
              <div className="workbench-guide__copy">
                <span className="workbench-guide__title">
                  {t('workspace.onboarding.detectCli')}
                </span>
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
                <span className="workbench-guide__title">
                  {t('workspace.onboarding.addProject')}
                </span>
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
                <span className="workbench-guide__title">
                  {t('workspace.onboarding.openFirstTab')}
                </span>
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
        ) : null}
      </section>
    );
  }

  return (
    <section
      className="workbench-guide"
      aria-label={t('common.label.workspaceSetupGuide')}
      data-testid="workspace-onboarding-guide"
    >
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
          <span className="workbench-guide__index" aria-hidden="true">
            {cliProbe.status === 'ready' ? <CheckCircle2 size={14} /> : '1'}
          </span>
          <div className="workbench-guide__copy">
            <span className="workbench-guide__title">{t('workspace.onboarding.detectCli')}</span>
            <span className="workbench-guide__detail">{cliProbe.detail}</span>
          </div>
          {cliProbe.status === 'ready' ? null : (
            <button
              type="button"
              className="button button--small"
              disabled={cliProbe.status === 'checking'}
              onClick={onCheckCli}
            >
              {cliProbe.status === 'checking' ? <Spinner /> : null}
              {t('workspace.onboarding.checkCli')}
            </button>
          )}
        </li>
        <li
          className={`workbench-guide__step${
            hostCount > 0 ? ' workbench-guide__step--ready' : ''
          }`}
        >
          <span className="workbench-guide__index" aria-hidden="true">
            {hostCount > 0 ? <CheckCircle2 size={14} /> : '2'}
          </span>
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
            className={`button button--small${hostCount > 0 ? ' button--ghost' : ''}`}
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
