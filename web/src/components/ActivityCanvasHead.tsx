import type { ReactNode } from 'react';

export interface ActivityCanvasHeadProps {
  icon?: ReactNode;
  title: string;
  description?: string;
  badge?: ReactNode;
  flowIndicator?: ReactNode;
  actions?: ReactNode;
  className?: string;
  testId?: string;
}

/**
 * Shared top-level page header used by Plan, Orchestrate, and Recap so
 * ActivityBar full-canvas views share consistent hierarchy, spacing, and tokens.
 */
export function ActivityCanvasHead({
  icon,
  title,
  description,
  badge,
  flowIndicator,
  actions,
  className,
  testId,
}: ActivityCanvasHeadProps) {
  return (
    <header
      className={`activity-canvas-head${className ? ` ${className}` : ''}`}
      data-testid={testId}
    >
      <div className="activity-canvas-head__main">
        {icon ? (
          <span className="activity-canvas-head__icon" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        <div className="activity-canvas-head__copy">
          <div className="activity-canvas-head__title-row">
            <h2 className="activity-canvas-head__title">{title}</h2>
            {badge}
          </div>
          {description ? (
            <p className="activity-canvas-head__desc">{description}</p>
          ) : null}
        </div>
      </div>

      {flowIndicator || actions ? (
        <div className="activity-canvas-head__aside">
          {flowIndicator}
          {actions ? (
            <div className="activity-canvas-head__actions">{actions}</div>
          ) : null}
        </div>
      ) : null}
    </header>
  );
}
