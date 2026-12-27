import { Component, type ErrorInfo, type ReactNode } from 'react';
import { BarChart3, RefreshCw } from 'lucide-react';
import { useT } from '../../i18n/store';
import type { UsageErrorKind } from './usagePayload';

interface UsageErrorStateProps {
  kind?: UsageErrorKind;
  detail?: string;
  onRetry?: () => void;
}

/** Designed error state: icon, localized title, one muted line, Retry; raw detail only inside <details>. */
export function UsageErrorState({ kind = 'unknown', detail = '', onRetry }: UsageErrorStateProps) {
  const { t } = useT();
  return (
    <div className="usage-error-state" role="alert" data-testid="usage-error-state" data-kind={kind}>
      <span className="usage-error-state__icon" aria-hidden="true"><BarChart3 size={22} /></span>
      <h3 className="usage-error-state__title">{t('usage.errorState.title')}</h3>
      <p className="usage-error-state__hint">{t(`usage.errorState.hint.${kind}` as 'usage.errorState.hint.unknown')}</p>
      {onRetry ? (
        <button type="button" className="button button--small button--primary" data-testid="usage-error-retry" onClick={onRetry}>
          <RefreshCw size={12} aria-hidden="true" />
          <span>{t('usage.errorState.retry')}</span>
        </button>
      ) : null}
      {detail ? (
        <details className="usage-error-state__details">
          <summary>{t('usage.errorState.details')}</summary>
          <pre>{detail}</pre>
        </details>
      ) : null}
    </div>
  );
}

interface BoundaryProps { children: ReactNode; resetKey?: unknown }
interface BoundaryState { error: Error | null }

/** Catches render-time crashes in the usage tree so the page degrades to the designed state. */
export class UsageRenderBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null };
  static getDerivedStateFromError(error: Error): BoundaryState { return { error }; }
  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[usage] render failed', error, info.componentStack);
  }
  render(): ReactNode {
    if (this.state.error) {
      return <UsageErrorState kind="unknown" detail={this.state.error.message} onRetry={() => this.setState({ error: null })} />;
    }
    return this.props.children;
  }
}
