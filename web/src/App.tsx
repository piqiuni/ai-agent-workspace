import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api, ApiError, type User } from './lib/api';
import { LoginView } from './views/LoginView';
import { ConsoleView } from './views/ConsoleView';
import { SetupView } from './views/SetupView';
import { IconButton, Spinner } from './components/ui';
import { applyFontPreset, loadFontPreset } from './lib/prefs';
import { desktopBridge, type GatewayStatus } from './lib/desktop';
import { QuickComposeView } from './views/QuickComposeView';
import { unreachableGatewayMessage } from './lib/offlineShell';
import { useT } from './i18n/store';

const quickComposeRoute = new URLSearchParams(window.location.search).get('quick') === '1';

export default function App() {
  const { t } = useT();
  const [user, setUser] = useState<User | null>(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [checking, setChecking] = useState(true);
  const [bootError, setBootError] = useState('');
  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatus | null>(null);

  const checkSession = async () => {
    setChecking(true);
    setBootError('');
    try {
      const result = await api.me();
      setUser(result.user);
      setSetupRequired(false);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        setUser(null);
        try {
          const setup = await api.setupStatus();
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
    void (async () => {
      let status: GatewayStatus | null = null;
      try {
        status = await desktopBridge.gatewayStatus?.() ?? null;
      } catch {
        status = null;
      }
      if (!active) return;
      setGatewayStatus(status);
      while (active && status?.phase === 'starting') {
        await delay(250);
        try {
          status = await desktopBridge.gatewayStatus?.() ?? null;
        } catch {
          status = null;
        }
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
    const timer = window.setInterval(() => {
      if (checkingStatus) return;
      checkingStatus = true;
      void desktopBridge.gatewayStatus?.()
        .then((status) => {
          if (!status) return;
          setGatewayStatus(status);
          if (status.phase !== 'ready') {
            setBootError(status.message || t('auth.boot.gatewayStopped'));
          }
        })
        .catch(() => undefined)
        .finally(() => {
          checkingStatus = false;
        });
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [gatewayStatus?.phase]);

  if (checking) {
    return (
      <div className="boot-view">
        <Spinner size={18} />
      </div>
    );
  }

  if (bootError) {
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
        <SetupView
          onAuthenticated={(authenticatedUser) => {
            setSetupRequired(false);
            setUser(authenticatedUser);
          }}
          onAlreadyConfigured={() => setSetupRequired(false)}
        />
      );
    }
    return <LoginView onAuthenticated={setUser} />;
  }

  if (quickComposeRoute) return <QuickComposeView user={user} />;

  return <ConsoleView user={user} onSignedOut={() => setUser(null)} />;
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
