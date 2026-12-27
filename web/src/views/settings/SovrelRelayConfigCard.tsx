import { useEffect, useState } from 'react';
import { Radio, RefreshCw, Save, Trash2 } from 'lucide-react';
import {
  api,
  ApiError,
  type SovrelRelayConfigResponse,
} from '../../lib/api';
import { FieldError, Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/accountCatalogs';

function errorText(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function SovrelRelayConfigCard({
  initialConfig = null,
}: {
  initialConfig?: SovrelRelayConfigResponse | null;
}) {
  const { t } = useT();
  const [config, setConfig] = useState<SovrelRelayConfigResponse | null>(initialConfig);
  const [serverUrl, setServerUrl] = useState(initialConfig?.serverUrl ?? '');
  const [routeId, setRouteId] = useState(initialConfig?.routeId ?? '');
  const [token, setToken] = useState('');
  const [loading, setLoading] = useState(initialConfig === null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (initialConfig !== null) return;
    let active = true;
    setLoading(true);
    void api
      .getSovrelRelayConfig()
      .then((res) => {
        if (!active) return;
        setConfig(res);
        setServerUrl(res.serverUrl);
        setRouteId(res.routeId);
      })
      .catch((cause) => {
        if (active) setError(errorText(cause, t('account.relay.loadFailed')));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [initialConfig]);

  const handleSave = async (clearToken = false) => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const updated = await api.updateSovrelRelayConfig({
        serverUrl: serverUrl.trim(),
        routeId: routeId.trim(),
        ...(clearToken ? { clearToken: true } : token.trim() ? { token: token.trim() } : {}),
      });
      setConfig(updated);
      setServerUrl(updated.serverUrl);
      setRouteId(updated.routeId);
      setToken('');
      setNotice(t('account.relay.saved'));
    } catch (cause) {
      setError(errorText(cause, t('account.relay.saveFailed')));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setError('');
    setNotice('');
    try {
      const res = await api.testSovrelRelayConfig(serverUrl.trim() || undefined);
      if (res.ok) {
        setNotice(
          t('account.relay.testOk', {
            status: res.status ?? 200,
            latency: res.latencyMs,
          }),
        );
      } else {
        setError(t('account.relay.testFailed', { error: res.error ?? 'unreachable' }));
      }
    } catch (cause) {
      setError(
        t('account.relay.testFailed', {
          error: errorText(cause, 'unreachable'),
        }),
      );
    } finally {
      setTesting(false);
    }
  };

  const configured = Boolean(config?.configured);

  return (
    <section
      className="settings-section account-section"
      data-settings-section="sovrel-relay-config"
      data-testid="sovrel-relay-config-section"
    >
      <div className="settings-section-head">
        <Radio size={14} aria-hidden="true" />
        <h3 className="settings-section-title">{t('account.relay.heading')}</h3>
        <span className={`account-pill${configured ? ' account-pill--ok' : ''}`}>
          {configured ? t('account.relay.statusReady') : t('account.relay.statusOff')}
        </span>
      </div>

      <p className="account-card-desc">{t('account.relay.desc')}</p>

      {loading ? (
        <div className="settings-loading">
          <Spinner size={14} />
        </div>
      ) : (
        <div className="account-card">
          <div className="account-password-grid">
            <label className="account-field">
              <span>{t('account.relay.serverUrlLabel')}</span>
              <input
                type="url"
                value={serverUrl}
                placeholder={t('account.relay.serverUrlPlaceholder')}
                onChange={(e) => setServerUrl(e.target.value)}
              />
            </label>
            <label className="account-field">
              <span>{t('account.relay.routeIdLabel')}</span>
              <input
                type="text"
                value={routeId}
                placeholder={t('account.relay.routeIdPlaceholder')}
                onChange={(e) => setRouteId(e.target.value)}
              />
            </label>
            <label className="account-field">
              <span>{t('account.relay.tokenLabel')}</span>
              <input
                type="password"
                value={token}
                placeholder={t('account.relay.tokenPlaceholder')}
                onChange={(e) => setToken(e.target.value)}
              />
            </label>
          </div>

          {config?.tokenConfigured && config.maskedToken ? (
            <div className="account-actions-row">
              <span className="account-card-desc">
                {t('account.relay.tokenSavedHint', { masked: config.maskedToken })}
              </span>
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={saving}
                onClick={() => void handleSave(true)}
              >
                <Trash2 size={11} aria-hidden="true" />
                <span>{t('account.relay.clearToken')}</span>
              </button>
            </div>
          ) : null}

          <div className="account-actions-row">
            <button
              type="button"
              className="button button--small button--primary"
              disabled={saving}
              data-testid="sovrel-relay-save-btn"
              onClick={() => void handleSave(false)}
            >
              {saving ? <Spinner size={12} /> : <Save size={12} aria-hidden="true" />}
              <span>{t('account.relay.save')}</span>
            </button>
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={testing || !serverUrl.trim()}
              data-testid="sovrel-relay-test-btn"
              onClick={() => void handleTest()}
            >
              {testing ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
              <span>{t('account.relay.test')}</span>
            </button>
          </div>

          {notice ? <div className="account-ok-banner">{notice}</div> : null}
          <FieldError>{error}</FieldError>
        </div>
      )}
    </section>
  );
}
