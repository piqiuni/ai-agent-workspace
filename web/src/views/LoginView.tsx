import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  ExternalLink,
  GitBranch,
  SquareTerminal,
} from 'lucide-react';
import {
  api,
  ApiError,
  type GitHubAuthStatusResponse,
  type GitHubDeviceStartResponse,
  type User,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { Spinner } from '../components/ui';
import { useT } from '../i18n/store';
import '../i18n/accountCatalogs';

export interface LoginViewProps {
  onAuthenticated: (user: User) => void;
  initialGitHubStatus?: GitHubAuthStatusResponse | null;
  initialDeviceFlow?: GitHubDeviceStartResponse | null;
}

export function LoginView({
  onAuthenticated,
  initialGitHubStatus = null,
  initialDeviceFlow = null,
}: LoginViewProps) {
  const { t } = useT();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [githubStatus, setGitHubStatus] = useState<GitHubAuthStatusResponse | null>(
    initialGitHubStatus,
  );
  const [deviceFlow, setDeviceFlow] = useState<GitHubDeviceStartResponse | null>(
    initialDeviceFlow,
  );
  const [githubBusy, setGitHubBusy] = useState(false);
  const [githubError, setGitHubError] = useState(() => readCallbackError(t));
  const [pollIntervalSec, setPollIntervalSec] = useState(initialDeviceFlow?.interval ?? 5);
  const [pollSlowed, setPollSlowed] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (initialGitHubStatus !== null) return;
    let active = true;
    void api
      .githubAuthStatus()
      .then((status) => {
        if (active) setGitHubStatus(status);
      })
      .catch(() => {
        if (active) setGitHubStatus(null);
      });
    return () => {
      active = false;
    };
  }, [initialGitHubStatus]);

  useEffect(() => {
    if (!deviceFlow) return;
    let cancelled = false;

    const schedule = (seconds: number) => {
      if (cancelled) return;
      pollTimerRef.current = window.setTimeout(() => {
        void pollOnce();
      }, Math.max(2, seconds) * 1000);
    };

    const pollOnce = async () => {
      if (cancelled || !deviceFlow) return;
      try {
        const result = await api.pollGitHubDeviceFlow(deviceFlow.flowId, 'login');
        if (cancelled) return;
        if (result.status === 'pending') {
          setPollSlowed(false);
          setPollIntervalSec(result.interval);
          schedule(result.interval);
          return;
        }
        if (result.status === 'slow_down') {
          setPollSlowed(true);
          setPollIntervalSec(result.interval);
          schedule(result.interval);
          return;
        }
        if (result.status === 'expired') {
          setDeviceFlow(null);
          setGitHubError(t('account.github.expired'));
          return;
        }
        if (result.status === 'denied') {
          setDeviceFlow(null);
          setGitHubError(t('account.github.denied'));
          return;
        }
        if (result.status === 'authenticated') {
          setDeviceFlow(null);
          onAuthenticated(result.user);
        }
      } catch (cause) {
        if (cancelled) return;
        setDeviceFlow(null);
        if (cause instanceof ApiError && cause.status === 403) {
          setGitHubError(t('account.login.githubUnlinked'));
        } else {
          setGitHubError(messageOf(cause, t('account.github.pollFailed')));
        }
      }
    };

    schedule(deviceFlow.interval);
    return () => {
      cancelled = true;
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [deviceFlow, onAuthenticated]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !username.trim() || !password) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.login(username.trim(), password);
      onAuthenticated(result.user);
    } catch (cause) {
      setError(messageOf(cause, t('auth.login.failed')));
    } finally {
      setBusy(false);
    }
  };

  const startGitHubDeviceSignIn = async () => {
    if (githubBusy) return;
    setGitHubBusy(true);
    setGitHubError('');
    setCopiedCode(false);
    try {
      const started = await api.startGitHubDeviceFlow();
      setPollSlowed(false);
      setPollIntervalSec(started.interval);
      setDeviceFlow(started);
    } catch (cause) {
      setGitHubError(messageOf(cause, t('account.github.startFailed')));
    } finally {
      setGitHubBusy(false);
    }
  };

  const startGitHubOAuthSignIn = async () => {
    setGitHubError('');
    try {
      const started = await api.startGitHubOAuth('login');
      window.location.assign(started.authorizeUrl);
    } catch (cause) {
      setGitHubError(messageOf(cause, t('account.github.oauthStartFailed')));
    }
  };

  const copyCode = async () => {
    if (!deviceFlow) return;
    try {
      await desktopBridge.copyText(deviceFlow.userCode);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      setCopiedCode(false);
    }
  };

  const showGitHubEntry = Boolean(githubStatus?.configured && githubStatus.deviceFlowEnabled);

  return (
    <div className="login-view">
      <div className="login-card">
        <div className="login-mark">
          <SquareTerminal size={18} aria-hidden="true" />
          <span>{t('auth.login.brand')}</span>
        </div>

        {deviceFlow ? (
          <div className="login-github-flow" data-testid="login-github-device-flow">
            <strong className="login-github-title">{t('account.login.githubTitle')}</strong>
            <p className="login-github-subtitle">{t('account.login.githubSubtitle')}</p>
            <div className="login-github-code-box">
              <code className="account-device-code" data-testid="login-github-user-code">
                {deviceFlow.userCode}
              </code>
              <button
                type="button"
                className="button button--small"
                onClick={() => void copyCode()}
              >
                {copiedCode ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                {copiedCode ? t('account.github.copied') : t('account.github.copyCode')}
              </button>
            </div>
            <button
              type="button"
              className="button button--accent login-submit"
              onClick={() => desktopBridge.openExternal(deviceFlow.verificationUri)}
            >
              <ExternalLink size={14} aria-hidden="true" />
              {t('account.github.openVerify')}
            </button>
            <div className="account-device-status">
              <Spinner size={12} />
              <span>
                {pollSlowed
                  ? t('account.github.slowDown', { seconds: pollIntervalSec })
                  : t('account.github.polling', { seconds: pollIntervalSec })}
              </span>
            </div>
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={() => setDeviceFlow(null)}
            >
              <ArrowLeft size={12} aria-hidden="true" />
              {t('account.login.githubBack')}
            </button>
          </div>
        ) : (
          <form className="login-form" onSubmit={(event) => void submit(event)}>
            <label className="field">
              <span className="field-label">{t('auth.login.username')}</span>
              <input
                name="username"
                value={username}
                autoComplete="username"
                autoFocus
                required
                onChange={(event) => setUsername(event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">{t('auth.login.password')}</span>
              <input
                name="password"
                type="password"
                value={password}
                autoComplete="current-password"
                required
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            {error ? <div className="field-error">{error}</div> : null}
            <button
              type="submit"
              className="button button--accent login-submit"
              disabled={busy || !username.trim() || !password}
            >
              {busy ? <Spinner /> : null}
              {t('auth.login.submit')}
            </button>
          </form>
        )}

        {!deviceFlow && showGitHubEntry ? (
          <div className="login-github-section" data-testid="login-github-entry">
            <div className="login-divider">
              <span>{t('account.login.divider')}</span>
            </div>
            <p className="account-card-desc" data-testid="login-github-relay-hint">
              {t('account.login.relayHint')}
            </p>
            <button
              type="button"
              className="button login-github-button"
              disabled={githubBusy}
              onClick={() => void startGitHubDeviceSignIn()}
            >
              {githubBusy ? <Spinner size={14} /> : <GitBranch size={14} aria-hidden="true" />}
              {t('account.login.githubButton')}
            </button>
            {githubStatus?.oauthFlowEnabled ? (
              <button
                type="button"
                className="button button--small button--ghost login-github-oauth"
                onClick={() => void startGitHubOAuthSignIn()}
              >
                <ExternalLink size={12} aria-hidden="true" />
                {t('account.login.githubOAuthButton')}
              </button>
            ) : null}
          </div>
        ) : null}

        {githubError ? <div className="field-error">{githubError}</div> : null}
      </div>
    </div>
  );
}

function readCallbackError(t: (key: 'account.login.githubUnlinked' | 'account.login.githubOAuthError') => string): string {
  if (typeof window === 'undefined') return '';
  try {
    const code = new URLSearchParams(window.location.search).get('github_auth_error');
    if (!code) return '';
    if (code === 'not_linked') return t('account.login.githubUnlinked');
    return t('account.login.githubOAuthError');
  } catch {
    return '';
  }
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
