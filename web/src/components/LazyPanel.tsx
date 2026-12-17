import {
  Component,
  Suspense,
  lazy,
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { tNow, useT } from '../i18n/store';

function errorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message;
  return tNow('console.lazy.genericError');
}

export function LazyStatus({
  label,
  onClose,
}: {
  label: string;
  onClose: (() => void) | undefined;
}) {
  const { t } = useT();
  return (
    <div className="lazy-panel" role="status">
      <span className="lazy-panel-label">
        {t('console.lazy.loading', { label })}
      </span>
      {onClose ? (
        <button type="button" className="button button--small" onClick={onClose}>
          {t('common.action.close')}
        </button>
      ) : null}
    </div>
  );
}

interface LazyErrorBoundaryProps {
  label: string;
  resetKey?: string;
  onClose: (() => void) | undefined;
  onRetry: () => void;
  children: ReactNode;
}

export function LazyErrorState({
  label,
  error,
  onClose,
  onRetry,
}: {
  label: string;
  error: string;
  onClose: (() => void) | undefined;
  onRetry: () => void;
}) {
  const { t } = useT();
  return (
    <div className="lazy-panel lazy-panel--error" role="status">
      <span className="lazy-panel-label">
        {t('console.lazy.loadFailed', { label })}
      </span>
      <span className="lazy-panel-detail">{error}</span>
      <div className="lazy-panel-actions">
        <button type="button" className="button button--small" onClick={onRetry}>
          {t('common.action.retry')}
        </button>
        {onClose ? (
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={onClose}
          >
            {t('common.action.close')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export class LazyErrorBoundary extends Component<
  LazyErrorBoundaryProps,
  { error: string | null }
> {
  state = { error: null as string | null };

  static getDerivedStateFromError(cause: unknown) {
    return { error: errorMessage(cause) };
  }

  componentDidUpdate(prevProps: LazyErrorBoundaryProps) {
    if (
      this.state.error &&
      (prevProps.resetKey !== this.props.resetKey ||
        prevProps.label !== this.props.label)
    ) {
      this.setState({ error: null });
    }
  }

  retry = () => {
    this.setState({ error: null });
    this.props.onRetry();
  };

  render() {
    if (this.state.error) {
      return (
        <LazyErrorState
          label={this.props.label}
          error={this.state.error}
          onClose={this.props.onClose}
          onRetry={this.retry}
        />
      );
    }
    return this.props.children;
  }
}

interface LazyPanelProps {
  label: string;
  cacheKey?: string;
  onClose?: () => void;
  load?: () => Promise<{ default: ComponentType<any> }>;
  render?: (Component: ComponentType<any>) => ReactNode;
  children?: ReactNode;
}

const resolvedPanelCache = new Map<string, ComponentType<any>>();
const inflightPanelLoads = new Map<string, Promise<{ default: ComponentType<any> }>>();

export function getCachedLazyPanel(cacheKey: string): ComponentType<any> | null {
  return resolvedPanelCache.get(cacheKey) ?? null;
}

export function clearLazyPanelCache(cacheKey?: string): void {
  if (cacheKey) {
    resolvedPanelCache.delete(cacheKey);
    inflightPanelLoads.delete(cacheKey);
    return;
  }
  resolvedPanelCache.clear();
  inflightPanelLoads.clear();
}

export function preloadLazyPanel(
  cacheKey: string,
  load: () => Promise<{ default: ComponentType<any> }>,
): Promise<{ default: ComponentType<any> }> {
  const cached = resolvedPanelCache.get(cacheKey);
  if (cached) return Promise.resolve({ default: cached });
  const pending = inflightPanelLoads.get(cacheKey);
  if (pending) return pending;
  const request = load()
    .then((module) => {
      resolvedPanelCache.set(cacheKey, module.default);
      inflightPanelLoads.delete(cacheKey);
      return module;
    })
    .catch((cause) => {
      inflightPanelLoads.delete(cacheKey);
      throw cause;
    });
  inflightPanelLoads.set(cacheKey, request);
  return request;
}

/**
 * One Suspense boundary and one shared fallback/error surface per lazy panel.
 * When `cacheKey` is supplied, resolved components are cached at module scope
 * so subsequent opens render synchronously without a Loading flash.
 * Retry builds a fresh React.lazy wrapper so a failed import can be attempted
 * again instead of being stuck on the rejected promise.
 */
export function LazyPanel({
  label,
  cacheKey,
  onClose,
  load,
  render,
  children,
}: LazyPanelProps) {
  const [attempt, setAttempt] = useState(0);
  const boundaryKey = cacheKey ?? label;
  // Switching from Suspense to the warm path mid-session remounts the panel
  // and loses its selected tab or unsaved form on the next parent render.
  const cachedComponent = useMemo(
    () => cacheKey ? resolvedPanelCache.get(cacheKey) ?? null : null,
    [cacheKey, attempt],
  );
  const LazyComponent = useMemo(() => {
    if (!load || cachedComponent) return null;
    if (!cacheKey) return lazy<ComponentType<any>>(load);
    return lazy<ComponentType<any>>(() => preloadLazyPanel(cacheKey, load));
  }, [attempt, cacheKey, boundaryKey, cachedComponent]);

  useEffect(() => {
    if (!onClose) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  if (cachedComponent && render) {
    return (
      <LazyErrorBoundary
        label={label}
        resetKey={boundaryKey}
        onClose={onClose}
        onRetry={() => {
          if (cacheKey) clearLazyPanelCache(cacheKey);
          setAttempt((value) => value + 1);
        }}
      >
        {render(cachedComponent)}
      </LazyErrorBoundary>
    );
  }

  const content =
    LazyComponent && render ? render(LazyComponent) : children;

  return (
    <Suspense fallback={<LazyStatus label={label} onClose={onClose} />}>
      <LazyErrorBoundary
        label={label}
        resetKey={boundaryKey}
        onClose={onClose}
        onRetry={() => {
          if (cacheKey) clearLazyPanelCache(cacheKey);
          setAttempt((value) => value + 1);
        }}
      >
        {content}
      </LazyErrorBoundary>
    </Suspense>
  );
}
