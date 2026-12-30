import { AlertTriangle, FolderGit2, GitBranch, RefreshCw } from 'lucide-react';
import { AiErrorAnalyzeButton } from '../../components/AiErrorAnalyzeButton';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import {
  formatPlanErrorDetail,
  isUnconfiguredPlanKind,
  type ClassifiedPlanLoadError,
} from './planLoadErrors';

export interface PlanLoadIssueBannerProps {
  projectName?: string;
  error: ClassifiedPlanLoadError;
  onSelectWorkspace?: () => void;
  onLinkGithub?: () => void;
  onRetry?: () => void;
  retryDisabled?: boolean;
  compact?: boolean;
  testId?: string;
}

/**
 * Shared state banner for PlanView & PlanTasks:
 * renders a calm configuration guide for unconfigured PM data sources and a
 * diagnostic error banner showing real HTTP status/error code/message otherwise.
 */
export function PlanLoadIssueBanner({
  projectName,
  error,
  onSelectWorkspace,
  onLinkGithub,
  onRetry,
  retryDisabled = false,
  compact = false,
  testId,
}: PlanLoadIssueBannerProps) {
  const { t } = useT();
  const isUnconfigured = isUnconfiguredPlanKind(error.kind);

  if (isUnconfigured) {
    const titleKey =
      error.kind === 'github_repo_not_configured'
        ? 'pm.unconfigured.githubTitle'
        : 'pm.unconfigured.workspaceTitle';
    const descKey =
      error.kind === 'github_repo_not_configured'
        ? 'pm.unconfigured.githubDesc'
        : 'pm.unconfigured.workspaceDesc';
    const codeLabel = error.code ? ` (${error.code})` : '';

    return (
      <section
        className={`plan-load-banner plan-load-banner--guide${compact ? ' plan-load-banner--compact' : ''}`}
        role="status"
        data-testid={testId ?? 'plan-unconfigured-banner'}
        data-plan-error-kind={error.kind}
        data-plan-error-code={error.code ?? ''}
      >
        <div className="plan-load-banner__head">
          {error.kind === 'github_repo_not_configured' ? (
            <GitBranch size={16} aria-hidden="true" />
          ) : (
            <FolderGit2 size={16} aria-hidden="true" />
          )}
          <div className="plan-load-banner__copy">
            <h4>
              {projectName ? `${projectName} · ` : ''}
              {t(titleKey)}
            </h4>
            <p>
              {t(descKey)}
              {codeLabel}
            </p>
          </div>
        </div>
        {onSelectWorkspace || onLinkGithub ? (
          <div className="plan-load-banner__actions">
            {onSelectWorkspace ? (
              <button
                type="button"
                className="button button--small button--accent"
                onClick={onSelectWorkspace}
              >
                <FolderGit2 size={12} aria-hidden="true" />
                <span>{t('pm.unconfigured.selectWorkspace')}</span>
              </button>
            ) : null}
            {onLinkGithub ? (
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={onLinkGithub}
              >
                <GitBranch size={12} aria-hidden="true" />
                <span>{t('pm.empty.linkRepo')}</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </section>
    );
  }

  const detail = formatPlanErrorDetail(error, t('pm.error.load'));

  return (
    <div
      className={`plan-load-banner plan-load-banner--error${compact ? ' plan-load-banner--compact' : ''}`}
      role="alert"
      data-testid={testId ?? 'plan-error-banner'}
      data-plan-error-kind={error.kind}
      data-plan-error-code={error.code ?? ''}
    >
      <div className="plan-load-banner__head">
        <AlertTriangle size={15} aria-hidden="true" />
        <div className="plan-load-banner__copy">
          <span>
            {projectName ? `${projectName}: ` : ''}
            {t('pm.error.load')}
          </span>
          <code className="plan-load-banner__detail" data-testid="plan-error-detail">
            {detail}
          </code>
        </div>
      </div>
      <div className="plan-load-banner__actions">
        <AiErrorAnalyzeButton
          errorMessage={detail}
          errorCode={error.code}
          source={`plan:${projectName ?? 'board'}`}
        />
        {onRetry ? (
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={retryDisabled}
            onClick={onRetry}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>{t('pm.error.retry')}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
