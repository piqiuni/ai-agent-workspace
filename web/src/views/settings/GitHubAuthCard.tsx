import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  GitBranch,
  KeyRound,
  Link2,
  Link2Off,
  Settings2,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type GitHubAuthStatusResponse,
  type GitHubCliStatusResponse,
  type GitHubDeviceStartResponse,
  type GitHubLinkedAccount,
} from '../../lib/api';
import { desktopBridge } from '../../lib/desktop';
import { formatRelative } from '../../lib/format';
import { FieldError, Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/accountCatalogs';

export interface GitHubAuthCardProps {
  isAdmin?: boolean;
  initialStatus?: GitHubAuthStatusResponse | null;
  initialGhStatus?: GitHubCliStatusResponse | null;
  initialFlow?: GitHubDeviceStartResponse | null;
  onLinkedChange?: (linked: GitHubLinkedAccount | null) => void;
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function GitHubAuthCard({
  isAdmin = false,
  initialStatus = null,
  initialGhStatus = null,
  initialFlow = null,
  onLinkedChange,
}: GitHubAuthCardProps) {
  const { t } = useT();
  const [status, setStatus] = useState<GitHubAuthStatusResponse | null>(initialStatus);
  const [ghStatus, setGhStatus] = useState<GitHubCliStatusResponse | null>(initialGhStatus);
  const [loading, setLoading] = useState(initialStatus === null);
  const [configOpen, setConfigOpen] = useState(false);
  const [clientId, setClientId] = useState(initialStatus?.clientId ?? '');
  const [callbackUrl, setCallbackUrl] = useState(initialStatus?.callbackUrl ?? '');
  const [savingConfig, setSavingConfig] = useState(false);
  const [flow, setFlow] = useState<GitHubDeviceStartResponse | null>(initialFlow);
  const [pollIntervalSec, setPollIntervalSec] = useState(initialFlow?.interval ?? 5);
  const [pollSlowed, setPollSlowed] = useState(false);
  const [startingFlow, setStartingFlow] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [unlinkConfirm, setUnlinkConfirm] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (initialStatus !== null) return;
    let active = true;
    setLoading(true);
    void api
      .githubAuthStatus()
      .then((result) => {
        if (!active) return;
        setStatus(result);
        setClientId(result.clientId ?? '');
        setCallbackUrl(result.callbackUrl ?? '');
        onLinkedChange?.(result.linkedAccount ?? null);
      })
      .catch((cause) => {
        if (active) setError(errorMessage(cause, t('account.github.loadFailed')));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [initialStatus]);

  useEffect(() => {
    if (initialGhStatus !== null) return;
    let active = true;
    void api
      .githubCliStatus()
      .then((res) => {
        if (active) setGhStatus(res);
      })
      .catch(() => {
        if (active) setGhStatus({ available: false, authenticated: false, username: null });
      });
    return () => {
      active = false;
    };
  }, [initialGhStatus]);

  useEffect(() => {
    if (!flow) return;
    let cancelled = false;

    const schedule = (seconds: number) => {
      if (cancelled) return;
      pollTimerRef.current = window.setTimeout(() => {
        void pollOnce();
      }, Math.max(2, seconds) * 1000);
    };

    const pollOnce = async () => {
      if (cancelled || !flow) return;
      try {
        const result = await api.pollGitHubDeviceFlow(flow.flowId, 'link');
        if (cancelled) return;
        if (result.status === 'pending' || result.status === 'slow_down') {
          setPollSlowed(result.status === 'slow_down');
          setPollIntervalSec(result.interval);
          schedule(result.interval);
          return;
        }
        if (result.status === 'expired' || result.status === 'denied') {
          setFlow(null);
          setError(t(result.status === 'expired' ? 'account.github.expired' : 'account.github.denied'));
          return;
        }
        if (result.status === 'linked') {
          setFlow(null);
          setError('');
          setNotice(t('account.github.linkedSuccess', { login: result.linkedAccount.login }));
          setStatus((current) =>
            current
              ? { ...current, linkedAccount: result.linkedAccount }
              : {
                  configured: true,
                  deviceFlowEnabled: true,
                  oauthFlowEnabled: false,
                  linkedAccount: result.linkedAccount,
                },
          );
          onLinkedChange?.(result.linkedAccount);
        }
      } catch (cause) {
        if (cancelled) return;
        setFlow(null);
        setError(errorMessage(cause, t('account.github.pollFailed')));
      }
    };

    schedule(flow.interval);
    return () => {
      cancelled = true;
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [flow]);

  const handleSaveConfig = async () => {
    setSavingConfig(true);
    setError('');
    setNotice('');
    try {
      const updated = await api.updateGitHubAuthConfig({
        clientId: clientId.trim(),
        publicCallbackUrl: callbackUrl.trim(),
      });
      setStatus((current) => ({
        configured: updated.configured,
        deviceFlowEnabled: updated.deviceFlowEnabled,
        oauthFlowEnabled: updated.oauthFlowEnabled,
        clientId: updated.clientId,
        callbackUrl: updated.callbackUrl,
        linkedAccount: current?.linkedAccount ?? null,
      }));
      setNotice(t('account.github.configSaved'));
    } catch (cause) {
      setError(errorMessage(cause, t('account.github.configSaveFailed')));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleStartDeviceFlow = async () => {
    setStartingFlow(true);
    setError('');
    setNotice('');
    setCopiedCode(false);
    try {
      const started = await api.startGitHubDeviceFlow();
      setPollSlowed(false);
      setPollIntervalSec(started.interval);
      setFlow(started);
    } catch (cause) {
      setError(errorMessage(cause, t('account.github.startFailed')));
    } finally {
      setStartingFlow(false);
    }
  };

  const handleStartOAuth = async () => {
    setError('');
    setNotice('');
    try {
      const started = await api.startGitHubOAuth('link');
      window.location.assign(started.authorizeUrl);
    } catch (cause) {
      setError(errorMessage(cause, t('account.github.oauthStartFailed')));
    }
  };

  const handleCopyCode = async () => {
    if (!flow) return;
    try {
      await desktopBridge.copyText(flow.userCode);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      setCopiedCode(false);
    }
  };

  const handleUnlink = async () => {
    setUnlinking(true);
    setError('');
    setNotice('');
    try {
      await api.unlinkGitHubAccount();
      setUnlinkConfirm(false);
      setStatus((current) => (current ? { ...current, linkedAccount: null } : current));
      onLinkedChange?.(null);
      setNotice(t('account.github.unlinkSuccess'));
    } catch (cause) {
      setError(errorMessage(cause, t('account.github.unlinkFailed')));
    } finally {
      setUnlinking(false);
    }
  };

  const linked = status?.linkedAccount ?? null;
  const statusPillClass = linked
    ? 'account-pill account-pill--ok'
    : status?.configured
      ? 'account-pill account-pill--accent'
      : 'account-pill';
  const statusLabel = linked
    ? t('account.github.statusConnected')
    : status?.configured
      ? t('account.github.statusReady')
      : t('account.github.statusUnconfigured');

  return (
    <section
      className="settings-section account-section"
      data-settings-section="github-auth"
      data-testid="github-auth-section"
    >
      <div className="settings-section-head">
        <GitBranch size={14} aria-hidden="true" />
        <h3 className="settings-section-title">{t('account.github.heading')}</h3>
        <span className={statusPillClass}>{statusLabel}</span>
      </div>

      <p className="account-card-desc" data-testid="github-auth-purpose">
        {t('account.github.purposeNote')}
      </p>

      <div className="account-security-banner">
        <ShieldCheck size={14} aria-hidden="true" />
        <span>{t('account.github.securityNote')}</span>
      </div>

      {!loading && !status?.configured ? (
        <div className="account-config-box" data-testid="github-relay-setup-guide">
          <h4>{t('account.github.setupGuideTitle')}</h4>
          <ol className="account-card-desc">
            <li>{t('account.github.setupGuideStep1')}</li>
            <li>{t('account.github.setupGuideStep2')}</li>
            <li>{t('account.github.setupGuideStep3')}</li>
          </ol>
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={() =>
              desktopBridge.openExternal('https://github.com/settings/applications/new')
            }
          >
            <ExternalLink size={12} aria-hidden="true" />
            <span>{t('account.github.setupGuideOpen')}</span>
          </button>
        </div>
      ) : null}

      <div className="account-card" data-testid="github-local-gh-status">
        <div className="settings-pref-row">
          <div className="settings-row-copy">
            <span className="settings-pref-label">{t('account.github.ghCliHeading')}</span>
            <span className="settings-pref-note">{t('account.github.ghCliDesc')}</span>
          </div>
          <span
            className={`account-pill${
              ghStatus?.authenticated ? ' account-pill--ok' : ''
            }`}
          >
            {ghStatus === null
              ? t('account.github.ghCliChecking')
              : !ghStatus.available
                ? t('account.github.ghCliMissing')
                : ghStatus.authenticated
                  ? t('account.github.ghCliSignedIn', { user: ghStatus.username ?? 'github' })
                  : t('account.github.ghCliSignedOut')}
          </span>
        </div>
      </div>

      {loading ? (
        <div className="settings-loading">
          <Spinner size={14} />
        </div>
      ) : (
        <div className="account-card">
          {linked ? (
            <div className="account-github-linked" data-testid="github-linked-account">
              {linked.avatarUrl ? (
                <img
                  className="account-github-avatar"
                  src={linked.avatarUrl}
                  alt={linked.login}
                  width={36}
                  height={36}
                />
              ) : (
                <div className="account-avatar">
                  <GitBranch size={16} aria-hidden="true" />
                </div>
              )}
              <div className="account-copy">
                <div className="account-name">
                  {linked.name ? `${linked.name} (@${linked.login})` : `@${linked.login}`}
                </div>
                <div className="account-meta">
                  <span className="muted">
                    {t('account.github.linkedAt', { time: formatRelative(linked.linkedAt) })}
                  </span>
                </div>
              </div>
              {unlinkConfirm ? (
                <div className="account-inline-actions">
                  <button
                    type="button"
                    className="button button--small"
                    onClick={() => setUnlinkConfirm(false)}
                  >
                    {t('common.action.cancel')}
                  </button>
                  <button
                    type="button"
                    className="button button--small button--danger"
                    disabled={unlinking}
                    onClick={() => void handleUnlink()}
                  >
                    {unlinking ? <Spinner size={12} /> : <Link2Off size={12} aria-hidden="true" />}
                    {t('account.github.unlink')}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={() => setUnlinkConfirm(true)}
                >
                  <Link2Off size={12} aria-hidden="true" />
                  {t('account.github.unlink')}
                </button>
              )}
            </div>
          ) : null}

          {unlinkConfirm ? <p className="account-warn-note">{t('account.github.unlinkConfirm')}</p> : null}

          {flow ? (
            <div className="account-device-box" data-testid="github-device-flow-box">
              <div className="account-device-head">
                <KeyRound size={14} aria-hidden="true" />
                <strong>{t('account.github.deviceTitle')}</strong>
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={() => setFlow(null)}
                >
                  <X size={12} aria-hidden="true" />
                  {t('account.github.cancelFlow')}
                </button>
              </div>
              <p className="account-card-desc">{t('account.github.deviceSteps')}</p>
              <div className="account-device-code-row">
                <code className="account-device-code" data-testid="github-device-user-code">
                  {flow.userCode}
                </code>
                <button
                  type="button"
                  className="button button--small"
                  onClick={() => void handleCopyCode()}
                >
                  {copiedCode ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  {copiedCode ? t('account.github.copied') : t('account.github.copyCode')}
                </button>
                <button
                  type="button"
                  className="button button--small button--accent"
                  onClick={() => desktopBridge.openExternal(flow.verificationUri)}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  {t('account.github.openVerify')}
                </button>
              </div>
              <div className="account-device-status">
                <Spinner size={12} />
                <span>
                  {pollSlowed
                    ? t('account.github.slowDown', { seconds: pollIntervalSec })
                    : t('account.github.polling', { seconds: pollIntervalSec })}
                </span>
              </div>
            </div>
          ) : (
            <div className="account-actions-row">
              <button
                type="button"
                className="button button--small button--accent"
                disabled={!status?.configured || startingFlow}
                onClick={() => void handleStartDeviceFlow()}
              >
                {startingFlow ? <Spinner size={12} /> : <Link2 size={12} aria-hidden="true" />}
                {linked ? t('account.github.relink') : t('account.github.startLink')}
              </button>
              {status?.oauthFlowEnabled ? (
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={() => void handleStartOAuth()}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  {t('account.github.startOAuthLink')}
                </button>
              ) : null}
              {isAdmin ? (
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={() => setConfigOpen((open) => !open)}
                >
                  <Settings2 size={12} aria-hidden="true" />
                  {configOpen
                    ? t('account.github.configToggleHide')
                    : t('account.github.configToggleShow')}
                </button>
              ) : null}
            </div>
          )}

          {isAdmin && configOpen ? (
            <div className="account-config-box" data-testid="github-auth-config-form">
              <h4>{t('account.github.configHeading')}</h4>
              <label className="account-field">
                <span>{t('account.github.clientIdLabel')}</span>
                <input
                  value={clientId}
                  placeholder={t('account.github.clientIdPlaceholder')}
                  onChange={(event) => setClientId(event.target.value)}
                />
              </label>
              <label className="account-field">
                <span>{t('account.github.callbackUrlLabel')}</span>
                <input
                  value={callbackUrl}
                  placeholder={t('account.github.callbackUrlPlaceholder')}
                  onChange={(event) => setCallbackUrl(event.target.value)}
                />
              </label>
              <p className="account-card-desc">{t('account.github.configSecretHint')}</p>
              <div className="account-actions-row">
                <button
                  type="button"
                  className="button button--small"
                  disabled={savingConfig}
                  onClick={() => void handleSaveConfig()}
                >
                  {savingConfig ? <Spinner size={12} /> : null}
                  {t('account.github.saveConfig')}
                </button>
              </div>
            </div>
          ) : null}

          {notice ? <div className="account-ok-banner">{notice}</div> : null}
          <FieldError>{error}</FieldError>
        </div>
      )}
    </section>
  );
}
