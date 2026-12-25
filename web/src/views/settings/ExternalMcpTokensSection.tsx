import { useEffect, useState } from 'react';
import {
  Ban,
  Check,
  Copy,
  KeyRound,
  Plus,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { FieldError, Spinner } from '../../components/ui';
import { formatRelative } from '../../lib/format';
import {
  ApiError,
  api,
  type ExternalMcpScope,
  type ExternalMcpTokensListResponse,
  type ExternalMcpTokenView,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

const ALL_SCOPES: readonly ExternalMcpScope[] = [
  'hosts:read',
  'workspaces:read',
  'sessions:read',
  'sessions:write',
  'approvals:read',
];

const DEFAULT_SCOPES: readonly ExternalMcpScope[] = [
  'hosts:read',
  'workspaces:read',
  'sessions:read',
];

export interface ExternalMcpTokensSectionProps {
  initialState?: ExternalMcpTokensListResponse | null;
  initialPlaintextToken?: string | null;
  initialRevokeTargetId?: string | null;
}

function scopeDescKey(scope: ExternalMcpScope) {
  switch (scope) {
    case 'hosts:read':
      return 'settings.externalMcp.scope.hostsRead' as const;
    case 'workspaces:read':
      return 'settings.externalMcp.scope.workspacesRead' as const;
    case 'sessions:read':
      return 'settings.externalMcp.scope.sessionsRead' as const;
    case 'sessions:write':
      return 'settings.externalMcp.scope.sessionsWrite' as const;
    case 'approvals:read':
      return 'settings.externalMcp.scope.approvalsRead' as const;
  }
}

function statusBadgeKey(status: ExternalMcpTokenView['status']) {
  switch (status) {
    case 'active':
      return 'settings.externalMcp.status.active' as const;
    case 'expired':
      return 'settings.externalMcp.status.expired' as const;
    case 'revoked':
      return 'settings.externalMcp.status.revoked' as const;
  }
}

export function ExternalMcpTokensSection({
  initialState = null,
  initialPlaintextToken = null,
  initialRevokeTargetId = null,
}: ExternalMcpTokensSectionProps) {
  const { t } = useT();
  const [state, setState] = useState<ExternalMcpTokensListResponse | null>(initialState);
  const [loading, setLoading] = useState(initialState === null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<ExternalMcpScope[]>([...DEFAULT_SCOPES]);
  const [expiryDays, setExpiryDays] = useState('30');
  const [plaintextToken, setPlaintextToken] = useState<string | null>(initialPlaintextToken);
  const [copied, setCopied] = useState(false);
  const [revokeTargetId, setRevokeTargetId] = useState<string | null>(initialRevokeTargetId);

  const loadTokens = async () => {
    setLoading(true);
    setError('');
    try {
      const result = await api.listMcpTokens();
      setState(result);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('settings.externalMcp.error.load'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (initialState !== null) return;
    void loadTokens();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleScope = (scope: ExternalMcpScope) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope],
    );
  };

  const handleCreate = async () => {
    const trimmed = name.trim();
    if (!trimmed || selectedScopes.length === 0) return;
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      const expiresInDays = expiryDays === 'never' ? null : Number(expiryDays);
      const created = await api.createMcpToken({
        name: trimmed,
        scopes: selectedScopes,
        expiresInDays,
      });
      setPlaintextToken(created.plaintextToken);
      setName('');
      setState((prev) =>
        prev
          ? { ...prev, tokens: [created.token, ...prev.tokens] }
          : {
              enabled: true,
              endpointPath: '/api/mcp/external',
              availableScopes: [...ALL_SCOPES],
              tokens: [created.token],
            },
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('settings.externalMcp.error.create'));
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    if (!plaintextToken) return;
    try {
      await navigator.clipboard.writeText(plaintextToken);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_600);
    } catch {
      /* clipboard may be blocked in restricted contexts */
    }
  };

  const handleRevoke = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      const res = await api.revokeMcpToken(id);
      setState((prev) =>
        prev
          ? {
              ...prev,
              tokens: prev.tokens.map((entry) => (entry.id === id ? res.token : entry)),
            }
          : prev,
      );
      setRevokeTargetId(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('settings.externalMcp.error.revoke'));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await api.deleteMcpToken(id);
      setState((prev) =>
        prev ? { ...prev, tokens: prev.tokens.filter((entry) => entry.id !== id) } : prev,
      );
      if (revokeTargetId === id) setRevokeTargetId(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('settings.externalMcp.error.delete'));
    } finally {
      setBusy(false);
    }
  };

  const tokens = state?.tokens ?? [];
  const activeCount = tokens.filter((entry) => entry.status === 'active').length;
  const availableScopes = state?.availableScopes ?? ALL_SCOPES;
  const endpointPath = state?.endpointPath ?? '/api/mcp/external';

  return (
    <section className="settings-section" data-settings-section="external-mcp-tokens">
      <div className="settings-section-head">
        <KeyRound size={13} aria-hidden="true" />
        <h3 className="settings-section-title">{t('settings.externalMcp.title')}</h3>
        <span className="settings-section-count">{activeCount}</span>
      </div>

      <p className="settings-note">
        {t('settings.externalMcp.description', { endpoint: endpointPath })}
      </p>

      {state && !state.enabled ? (
        <div className="device-pairing-confirm" role="status" data-testid="external-mcp-disabled">
          <strong>{t('settings.externalMcp.disabledTitle')}</strong>
          <span>{t('settings.externalMcp.disabledHint')}</span>
        </div>
      ) : null}

      {error ? <FieldError>{error}</FieldError> : null}

      {plaintextToken ? (
        <div
          className="device-pairing-confirm"
          role="alert"
          data-testid="external-mcp-onetime-token"
        >
          <strong>
            <ShieldAlert size={13} aria-hidden="true" />{' '}
            {t('settings.externalMcp.oneTimeTitle')}
          </strong>
          <span>{t('settings.externalMcp.oneTimeWarning')}</span>
          <code>{plaintextToken}</code>
          <div className="device-pairing-confirm-actions">
            <button
              type="button"
              className="button button--small"
              onClick={handleCopy}
            >
              {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
              {copied ? t('settings.externalMcp.copied') : t('settings.externalMcp.copyToken')}
            </button>
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={() => {
                setPlaintextToken(null);
                setCopied(false);
              }}
            >
              {t('settings.externalMcp.dismissToken')}
            </button>
          </div>
        </div>
      ) : null}

      <div className="device-pairing-scope">
        <div className="settings-pref-row">
          <input
            value={name}
            maxLength={80}
            placeholder={t('settings.externalMcp.namePlaceholder')}
            aria-label={t('settings.externalMcp.nameLabel')}
            onChange={(event) => setName(event.target.value)}
          />
          <select
            value={expiryDays}
            aria-label={t('settings.externalMcp.expiryLabel')}
            onChange={(event) => setExpiryDays(event.target.value)}
          >
            <option value="7">{t('settings.externalMcp.expiry7d')}</option>
            <option value="30">{t('settings.externalMcp.expiry30d')}</option>
            <option value="90">{t('settings.externalMcp.expiry90d')}</option>
            <option value="never">{t('settings.externalMcp.expiryNever')}</option>
          </select>
          <button
            type="button"
            className="button button--small"
            disabled={busy || !name.trim() || selectedScopes.length === 0}
            onClick={handleCreate}
          >
            <Plus size={12} aria-hidden="true" />
            {t('settings.externalMcp.create')}
          </button>
        </div>

        <fieldset className="device-pairing-scope-group">
          <legend>{t('settings.externalMcp.scopesLegend')}</legend>
          {availableScopes.map((scope) => (
            <label className="device-pairing-option" key={scope}>
              <input
                type="checkbox"
                checked={selectedScopes.includes(scope)}
                onChange={() => toggleScope(scope)}
              />
              <span className="device-pairing-option-text">
                <code>{scope}</code>
                <span>{t(scopeDescKey(scope))}</span>
              </span>
            </label>
          ))}
        </fieldset>
      </div>

      {loading ? (
        <div className="settings-loading">
          <Spinner /> {t('settings.externalMcp.loading')}
        </div>
      ) : tokens.length === 0 ? (
        <p className="settings-note">{t('settings.externalMcp.empty')}</p>
      ) : (
        <div className="user-list" data-testid="external-mcp-token-list">
          {tokens.map((token) => (
            <div className="user-row" key={token.id} data-token-status={token.status}>
              <span className="user-name">{token.name}</span>
              <code>{`${token.prefix}…`}</code>
              <span
                className={`chip${token.status === 'active' ? ' chip--accent' : ''}`}
              >
                {t(statusBadgeKey(token.status))}
              </span>
              <span className="user-created">
                {token.lastUsedAt
                  ? t('settings.externalMcp.lastUsed', { time: formatRelative(token.lastUsedAt) })
                  : t('settings.externalMcp.neverUsed')}
              </span>
              <span className="user-created">
                {token.expiresAt
                  ? t('settings.externalMcp.expires', { time: formatRelative(token.expiresAt) })
                  : t('settings.externalMcp.noExpiry')}
              </span>
              <div className="user-actions">
                {token.scopes.map((scope) => (
                  <span className="chip" key={scope}>
                    {scope}
                  </span>
                ))}
                {token.status === 'active' ? (
                  <button
                    type="button"
                    className="button button--small button--danger"
                    disabled={busy}
                    onClick={() => setRevokeTargetId(token.id)}
                  >
                    <Ban size={12} aria-hidden="true" />
                    {t('settings.externalMcp.revoke')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    disabled={busy}
                    onClick={() => handleDelete(token.id)}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    {t('common.action.delete')}
                  </button>
                )}
              </div>

              {revokeTargetId === token.id ? (
                <div
                  className="device-pairing-confirm"
                  role="alertdialog"
                  aria-label={t('settings.externalMcp.revokeConfirmTitle')}
                >
                  <strong>{t('settings.externalMcp.revokeConfirmTitle')}</strong>
                  <span>{t('settings.externalMcp.revokeConfirmBody', { name: token.name })}</span>
                  <div className="device-pairing-confirm-actions">
                    <button
                      type="button"
                      className="button button--small"
                      onClick={() => setRevokeTargetId(null)}
                    >
                      {t('common.action.cancel')}
                    </button>
                    <button
                      type="button"
                      className="button button--small button--danger"
                      disabled={busy}
                      onClick={() => handleRevoke(token.id)}
                    >
                      {t('settings.externalMcp.revokeConfirmAction')}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
