import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api, ApiError, type User } from './lib/api';
import { DesktopContextMenuHost } from './components/ContextMenu';
import { PopoutErrorBoundary } from './components/PopoutErrorBoundary';
import { PwaUpdateBanner } from './components/PwaUpdateBanner';
import { IconButton, Spinner } from './components/ui';
import { applyFontPreset, loadFontPreset } from './lib/prefs';
import { desktopBridge, type GatewayStatus } from './lib/desktop';
import { unreachableGatewayMessage } from './lib/offlineShell';
import { pluginEcosystemStore } from './lib/pluginContributions';
import { pluginPrefsStorageKey } from './lib/pluginPrefs';
import { useTabTitleStatus } from './lib/tabTitleStatus';
import { parsePopoutRequest } from './lib/popoutRoute';
import { setWorkspaceStateAuthUser } from './lib/workspaceState';
import { useT } from './i18n/store';
import { PopoutRouteErrorView } from './views/PopoutRouteErrorView';

const quickComposeRoute = new URLSearchParams(window.location.search).get('quick') === '1';
const popoutRequest = parsePopoutRequest(window.location.search);
const popoutRoute = popoutRequest.route;
const secondaryWindow = quickComposeRoute || Boolean(popoutRoute);
const ConsoleView = lazy(() =>
  import('./views/ConsoleView').then((module) => ({ default: module.ConsoleView })),
);
const LoginView = lazy(() =>
  import('./views/LoginView').then((module) => ({ default: module.LoginView })),
);
const SetupView = lazy(() =>
  import('./views/SetupView').then((module) => ({ default: module.SetupView })),
);
const quickComposeModule = quickComposeRoute ? import('./views/QuickComposeView') : null;
const QuickComposeView = lazy(() =>
  (quickComposeModule ?? import('./views/QuickComposeView')).then((module) => ({
    default: module.QuickComposeView,
  })),
);
const PopoutSessionView = lazy(() =>
  import('./views/PopoutSessionView').then((module) => ({ default: module.PopoutSessionView })),
);
const OnboardingWizard = lazy(() =>
  import('./views/onboarding/OnboardingWizard').then((module) => ({
    default: module.OnboardingWizard,
  })),
);
const SpotlightTour = lazy(() =>
  import('./views/onboarding/SpotlightTour').then((module) => ({
    default: module.SpotlightTour,
  })),
);

const SECONDARY_BOOT_TIMEOUT_MS = 8_000;
const SECONDARY_GATEWAY_IPC_TIMEOUT_MS = 5_000;
const SECONDARY_STARTING_MAX_MS = 10_000;
const SECONDARY_FALLBACK_RECOVERY_MS = 10_000;

export default function App() {
  const { t } = useT();
  const [user, setUser] = useState<User | null>(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [checking, setChecking] = useState(!quickComposeRoute);
  const [quickUnauthorized, setQuickUnauthorized] = useState(false);
  const [bootError, setBootError] = useState('');
  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatus | null>(null);
  const adoptUser = useCallback((nextUser: User | null) => {
    setWorkspaceStateAuthUser(nextUser?.id ?? null);
    setUser(nextUser);
  }, []);
  const handleQuickUnauthorized = useCallback(() => {
    adoptUser(null);
    setQuickUnauthorized(true);
    setChecking(false);
    void api.setupStatus({ timeoutMs: SECONDARY_BOOT_TIMEOUT_MS })
      .then((setup) => setSetupRequired(setup.required))
      .catch((statusError) => {
        setBootError(messageOf(statusError, t('auth.boot.checkSetupFailed')));
      });
  }, [adoptUser, t]);

  useTabTitleStatus({ enabled: Boolean(user) && !quickComposeRoute && !popoutRoute });

  const checkSession = async () => {
    setChecking(true);
    setBootError('');
    const timeoutMs = secondaryWindow ? SECONDARY_BOOT_TIMEOUT_MS : 10_000;
    try {
      const result = await api.me({ timeoutMs });
      adoptUser({ ...result.user, authMode: result.authMode });
      setSetupRequired(false);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        adoptUser(null);
        try {
          const setup = await api.setupStatus({ timeoutMs });
          setSetupRequired(setup.required);
        } catch (statusError) {
          setBootError(messageOf(statusError, t('auth.boot.checkSetupFailed')));
        }
      } else {
        setBootError(messageOf(cause, t('auth.boot.hubUnreachable')));
      }
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    applyFontPreset(loadFontPreset());
    let active = true;
    const readGatewayStatus = () =>
      withTimeout(
        desktopBridge.gatewayStatus?.() ?? Promise.resolve(null),
        SECONDARY_GATEWAY_IPC_TIMEOUT_MS,
        null,
      ).catch(() => null);
    void (async () => {
      if (quickComposeRoute) {
        const status = await readGatewayStatus();
        if (active && status) setGatewayStatus(status);
        return;
      }
      const bootStarted = performance.now();
      let status = await readGatewayStatus();
      if (!active) return;
      setGatewayStatus(status);
      while (active && status?.phase === 'starting') {
        if (secondaryWindow && performance.now() - bootStarted >= SECONDARY_STARTING_MAX_MS) {
          setBootError(t('auth.boot.gatewayNotRunning'));
          setChecking(false);
          return;
        }
        await delay(250);
        status = await readGatewayStatus();
        if (active) setGatewayStatus(status);
      }
      if (!active) return;
      if (status && status.phase !== 'ready') {
        setBootError(status.message || t('auth.boot.gatewayNotRunning'));
        setChecking(false);
        return;
      }
      await checkSession();
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (gatewayStatus?.phase !== 'ready') return;
    let checkingStatus = false;
    const sameShortcut = (
      left: GatewayStatus['quickComposeShortcut'],
      right: GatewayStatus['quickComposeShortcut'],
    ) => {
      if (left === right) return true;
      if (!left || !right) return false;
      return (
        left.shortcut === right.shortcut &&
        left.registered === right.registered &&
        left.status === right.status &&
        left.error === right.error
      );
    };
    const sameStatus = (left: GatewayStatus | null, right: GatewayStatus) => {
      if (!left) return false;
      return (
        left.phase === right.phase &&
        left.message === right.message &&
        left.baseUrl === right.baseUrl &&
        left.version === right.version &&
        left.managed === right.managed &&
        sameShortcut(left.quickComposeShortcut, right.quickComposeShortcut)
      );
    };
    const poll = () => {
      if (document.hidden || checkingStatus) return;
      checkingStatus = true;
      void withTimeout(
        desktopBridge.gatewayStatus?.() ?? Promise.resolve(null),
        SECONDARY_GATEWAY_IPC_TIMEOUT_MS,
        null,
      )
        .then((status) => {
          if (!status) return;
          setGatewayStatus((current) => (sameStatus(current, status) ? current : status));
          if (status.phase !== 'ready') {
            setBootError(status.message || t('auth.boot.gatewayStopped'));
          }
        })
        .catch(() => undefined)
        .finally(() => {
          checkingStatus = false;
        });
    };
    const timer = window.setInterval(poll, 5_000);
    const onVisible = () => {
      if (!document.hidden) poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [gatewayStatus?.phase]);

  useEffect(() => {
    if (!user) {
      pluginEcosystemStore.reset();
      return;
    }
    pluginEcosystemStore.syncUser(user.id);
    if (!secondaryWindow) {
      void pluginEcosystemStore.refresh();
    }
    const expectedKey = pluginPrefsStorageKey(user.id);
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === expectedKey) {
        pluginEcosystemStore.syncPrefsFromStorage();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
    };
  }, [user]);

  useEffect(() => {
    const syncVisibility = () => {
      document.documentElement.classList.toggle('is-doc-hidden', document.hidden);
    };
    const onFocus = () => {
      document.documentElement.classList.remove('is-window-blurred');
    };
    const onBlur = () => {
      document.documentElement.classList.add('is-window-blurred');
    };
    syncVisibility();
    document.documentElement.classList.toggle('is-window-blurred', !document.hasFocus());
    document.addEventListener('visibilitychange', syncVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    let disposed = false;
    let unlistenFocus: (() => void) | null = null;
    if (desktopBridge.hasNativeShell) {
      void import('@tauri-apps/api/event')
        .then(({ listen }) =>
          listen<boolean>('sovrel:window-focus', (event) => {
            document.documentElement.classList.toggle('is-window-blurred', !event.payload);
          }),
        )
        .then((unlisten) => {
          if (disposed) {
            unlisten();
          } else {
            unlistenFocus = unlisten;
          }
        })
        .catch(() => undefined);
    }
    return () => {
      disposed = true;
      unlistenFocus?.();
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      document.documentElement.classList.remove('is-doc-hidden', 'is-window-blurred');
    };
  }, []);

  const renderView = () => {
    if (popoutRequest.requested && !popoutRoute) {
      return <PopoutRouteErrorView error={popoutRequest.error} />;
    }

    if (quickComposeRoute && !quickUnauthorized) {
      return (
        <Suspense fallback={<RouteFallback />}>
          <PopoutErrorBoundary>
            <QuickComposeView
              user={user}
              onUserHydrated={(hydratedUser) => {
                setQuickUnauthorized(false);
                adoptUser(hydratedUser);
              }}
              onUnauthorized={handleQuickUnauthorized}
            />
          </PopoutErrorBoundary>
        </Suspense>
      );
    }

    if (checking) {
      return <RouteFallback />;
    }

    if (bootError) {
      if (secondaryWindow) return <SecondaryWindowRecovery message={bootError} />;
      const retry = async () => {
        if (gatewayStatus && gatewayStatus.phase !== 'ready') {
          const restarted = await desktopBridge.restartGateway?.();
          if (restarted?.phase === 'failed') {
            setGatewayStatus(restarted);
            setBootError(restarted.message || t('auth.boot.gatewayStartFailed'));
            return;
          }
          if (restarted) setGatewayStatus(restarted);
        }
        await checkSession();
      };

      return (
        <div className="boot-view">
          <div className="boot-error">
            <span>{bootError}</span>
            <IconButton
              icon={RefreshCw}
              label={
                gatewayStatus && gatewayStatus.phase !== 'ready'
                  ? t('auth.boot.restartGateway')
                  : t('auth.boot.retryConnection')
              }
              onClick={() => void retry()}
            />
          </div>
        </div>
      );
    }

    if (!user) {
      if (setupRequired) {
        return (
          <Suspense fallback={<RouteFallback />}>
            <SetupView
              onAuthenticated={(authenticatedUser) => {
                setSetupRequired(false);
                setQuickUnauthorized(false);
                adoptUser(authenticatedUser);
              }}
              onAlreadyConfigured={() => setSetupRequired(false)}
            />
          </Suspense>
        );
      }
      return (
        <Suspense fallback={<RouteFallback />}>
          <LoginView
            onAuthenticated={(authenticatedUser) => {
              setQuickUnauthorized(false);
              adoptUser(authenticatedUser);
            }}
          />
        </Suspense>
      );
    }

    if (quickComposeRoute) {
      return (
        <Suspense fallback={<RouteFallback />}>
          <PopoutErrorBoundary>
            <QuickComposeView
              user={user}
              onUserHydrated={adoptUser}
              onUnauthorized={handleQuickUnauthorized}
            />
          </PopoutErrorBoundary>
        </Suspense>
      );
    }

    if (popoutRoute) {
      return (
        <Suspense fallback={<RouteFallback />}>
          <PopoutErrorBoundary>
            <PopoutSessionView
              user={user}
              hostId={popoutRoute.hostId}
              sessionId={popoutRoute.sessionId}
            />
          </PopoutErrorBoundary>
        </Suspense>
      );
    }

    return (
      <Suspense fallback={<RouteFallback />}>
        <ConsoleView key={user.id} user={user} onSignedOut={() => adoptUser(null)} />
      </Suspense>
    );
  };

  return (
    <>
      {renderView()}
      {user && !quickComposeRoute && !popoutRoute ? (
        <Suspense fallback={null}>
          <OnboardingWizard />
          <SpotlightTour />
        </Suspense>
      ) : null}
      <PwaUpdateBanner />
      <DesktopContextMenuHost />
    </>
  );
}

function RouteFallback() {
  const { t } = useT();
  const [delayed, setDelayed] = useState(false);
  useEffect(() => {
    if (!secondaryWindow) return;
    const timer = window.setTimeout(() => setDelayed(true), SECONDARY_FALLBACK_RECOVERY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  if (delayed) return <SecondaryWindowRecovery message={t('auth.boot.hubUnreachable')} />;
  return (
    <div className="boot-view">
      <Spinner size={18} />
    </div>
  );
}

function SecondaryWindowRecovery({ message }: { message: string }) {
  const { t } = useT();
  return (
    <div className="boot-view" data-testid="secondary-window-recovery">
      <div className="boot-error" role="alert">
        <span>{message}</span>
        <button type="button" className="button button--small button--accent" onClick={() => window.location.reload()}>
          <RefreshCw size={14} />{t('auth.boot.retryConnection')}
        </button>
        <button type="button" className="button button--small button--ghost" onClick={() => void desktopBridge.window.close()}>
          {t('popout.error.close')}
        </button>
      </div>
    </div>
  );
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(fallback), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      () => {
        window.clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  const unreachable = unreachableGatewayMessage(cause, navigator.onLine);
  if (unreachable) return unreachable;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
