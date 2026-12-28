import { useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Coins, KeyRound, Link2, Plus, RefreshCw, Terminal, Trash2 } from 'lucide-react';
import type {
  NewApiErrorCode,
  NewApiOverviewResponse,
  NewApiPricingResponse,
  NewApiTokenSummary,
  NewApiTokensResponse,
  RelayStationSummary,
} from '../../lib/api/providerAccounts';
import { useT } from '../../i18n/store';
import '../../i18n/providerDiscoveryCatalogs';

export interface NewApiStationPanelProps {
  station: RelayStationSummary;
  busy: boolean;
  initialExpanded?: boolean;
  initialPricingExpanded?: boolean;
  overview?: NewApiOverviewResponse | null;
  pricing?: NewApiPricingResponse | null;
  tokens?: NewApiTokensResponse | null;
  loading?: boolean;
  onSaveManagement: (stationId: string, input: { managementUserId?: string; managementToken?: string; clear?: boolean }) => void;
  onRefresh: (stationId: string) => void;
  onLoadPricing: (stationId: string) => void;
  onBindToken: (stationId: string, tokenId: string, mode: 'update' | 'create_sibling', openWritebackAfter?: boolean) => void;
}

function formatUsd(val: number | null): string | null {
  if (val === null || !Number.isFinite(val)) return null;
  return `$${val.toFixed(4)}`;
}

export function NewApiStationPanel({
  station,
  busy,
  initialExpanded = false,
  initialPricingExpanded = false,
  overview = null,
  pricing = null,
  tokens = null,
  loading = false,
  onSaveManagement,
  onRefresh,
  onLoadPricing,
  onBindToken,
}: NewApiStationPanelProps) {
  const { t } = useT();
  const [expanded, setExpanded] = useState(initialExpanded);
  const [pricingOpen, setPricingOpen] = useState(initialPricingExpanded);
  const [mgmtUserId, setMgmtUserId] = useState(station.managementUserId ?? '');
  const [mgmtToken, setMgmtToken] = useState('');

  const errorText = (code: NewApiErrorCode | null, detail: string | null): string => {
    switch (code) {
      case 'waf_blocked': return t('settings.accounts.newapi.errorWaf');
      case 'auth_failed': return t('settings.accounts.newapi.errorAuth');
      case 'unsupported': return t('settings.accounts.newapi.errorUnsupported');
      case 'timeout': return t('settings.accounts.newapi.errorTimeout');
      case 'tls_error': return t('settings.accounts.newapi.errorTls');
      case 'invalid_json': return t('settings.accounts.newapi.errorInvalidJson');
      case 'response_too_large': return t('settings.accounts.newapi.errorTooLarge');
      default: return t('settings.accounts.newapi.errorUpstream', { detail: detail ?? code ?? 'error' });
    }
  };

  const toggleExpand = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && !overview && !loading) onRefresh(station.id);
  };

  const togglePricing = () => {
    const next = !pricingOpen;
    setPricingOpen(next);
    if (next && !pricing) onLoadPricing(station.id);
  };

  const submitMgmt = () => {
    const userId = mgmtUserId.trim();
    const token = mgmtToken.trim();
    if (!userId && !station.managementConfigured) return;
    if (!token && !station.managementConfigured) return;
    onSaveManagement(station.id, {
      ...(userId ? { managementUserId: userId } : {}),
      ...(token ? { managementToken: token } : {}),
    });
    setMgmtToken('');
  };

  const renderTokenRow = (token: NewApiTokenSummary) => (
    <tr key={token.id} data-newapi-token-row={token.id}>
      <td>{token.name}</td>
      <td><code className="account-relay-meta__url">{token.maskedKey}</code></td>
      <td>{token.group ?? '—'}</td>
      <td>
        {token.keyAvailable ? (
          <div className="accounts-newapi-token-actions">
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={busy}
              data-newapi-bind-btn={token.id}
              onClick={() => onBindToken(station.id, token.id, 'update', false)}
            >
              <Link2 size={11} aria-hidden="true" />
              <span>{t('settings.accounts.newapi.tokenBindBtn')}</span>
            </button>
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={busy}
              data-newapi-sibling-btn={token.id}
              onClick={() => onBindToken(station.id, token.id, 'create_sibling', false)}
            >
              <Plus size={11} aria-hidden="true" />
              <span>{t('settings.accounts.newapi.tokenSaveNewBtn')}</span>
            </button>
            <button
              type="button"
              className="button button--small button--primary"
              disabled={busy}
              data-newapi-writecli-btn={token.id}
              onClick={() => onBindToken(station.id, token.id, 'update', true)}
            >
              <Terminal size={11} aria-hidden="true" />
              <span>{t('settings.accounts.newapi.tokenWriteCliBtn')}</span>
            </button>
          </div>
        ) : (
          <span className="account-card__sub">{t('settings.accounts.newapi.tokenMaskedUnavailable')}</span>
        )}
      </td>
    </tr>
  );

  return (
    <div className="accounts-newapi-panel" data-newapi-panel={station.id}>
      <div className="accounts-newapi-panel__head">
        <button
          type="button"
          className="button button--small button--ghost"
          aria-expanded={expanded}
          data-newapi-toggle={station.id}
          onClick={toggleExpand}
        >
          {expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
          <Coins size={12} aria-hidden="true" />
          <span>
            {expanded ? t('settings.accounts.newapi.collapseBtn') : t('settings.accounts.newapi.toggleBtn')}
          </span>
        </button>
        {station.boundNewApiToken ? (
          <span className="chip chip--ok" data-newapi-bound-badge={station.id}>
            {t('settings.accounts.newapi.boundTokenBadge', { name: station.boundNewApiToken.name })}
          </span>
        ) : null}
        {expanded ? (
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={busy || loading}
            data-newapi-refresh={station.id}
            onClick={() => onRefresh(station.id)}
          >
            <RefreshCw size={11} aria-hidden="true" />
            <span>{t('settings.accounts.newapi.refreshBtn')}</span>
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div className="accounts-newapi-body">
          <div className="accounts-newapi-section">
            <div className="accounts-add-key-box__head">
              <span className="accounts-add-key-box__title">
                <KeyRound size={11} aria-hidden="true" /> {t('settings.accounts.newapi.mgmtHeading')}
              </span>
              {station.managementConfigured ? (
                <span className="chip chip--ok" data-newapi-mgmt-badge={station.id}>
                  {t('settings.accounts.newapi.mgmtConfigured', {
                    userId: station.managementUserId ?? '',
                    masked: station.maskedManagementToken ?? '****',
                  })}
                </span>
              ) : null}
            </div>
            <p className="accounts-note">{t('settings.accounts.newapi.mgmtHint')}</p>
            <div className="accounts-relay-grid">
              <input
                type="text"
                className="settings-text-input"
                value={mgmtUserId}
                placeholder={t('settings.accounts.newapi.mgmtUserIdPlaceholder')}
                aria-label={t('settings.accounts.newapi.mgmtUserIdLabel')}
                data-newapi-mgmt-userid={station.id}
                onChange={(e) => setMgmtUserId(e.target.value)}
              />
              <input
                type="password"
                className="settings-text-input"
                value={mgmtToken}
                placeholder={t('settings.accounts.newapi.mgmtTokenPlaceholder')}
                aria-label={t('settings.accounts.newapi.mgmtTokenLabel')}
                data-newapi-mgmt-token={station.id}
                onChange={(e) => setMgmtToken(e.target.value)}
              />
            </div>
            <div className="account-card__actions">
              <button
                type="button"
                className="button button--small button--primary"
                disabled={busy || (!mgmtUserId.trim() && !station.managementConfigured) || (!mgmtToken.trim() && !station.managementConfigured)}
                data-newapi-mgmt-save={station.id}
                onClick={submitMgmt}
              >
                {t('settings.accounts.newapi.mgmtSaveBtn')}
              </button>
              {station.managementConfigured ? (
                <button
                  type="button"
                  className="button button--small button--ghost"
                  disabled={busy}
                  data-newapi-mgmt-clear={station.id}
                  onClick={() => onSaveManagement(station.id, { clear: true })}
                >
                  <Trash2 size={11} aria-hidden="true" />
                  <span>{t('settings.accounts.newapi.mgmtClearBtn')}</span>
                </button>
              ) : null}
            </div>
          </div>

          {overview ? (
            <div className="accounts-newapi-section" data-newapi-overview={station.id}>
              <div className="account-card__badges">
                <span className={`chip${overview.credentialTier === 'management' ? ' chip--ok' : ' chip--warn'}`} data-newapi-tier={overview.credentialTier}>
                  {overview.credentialTier === 'management'
                    ? t('settings.accounts.newapi.tierManagement')
                    : t('settings.accounts.newapi.tierTokenFallback')}
                </span>
                {overview.group ? (
                  <span className="chip">{t('settings.accounts.newapi.groupLabel', { group: overview.group })}</span>
                ) : null}
                {overview.unitAssumption ? (
                  <span className="account-card__sub">
                    {overview.unitAssumption === 'server_reported'
                      ? t('settings.accounts.newapi.unitReported', { unit: String(overview.quotaPerUnit ?? 500000) })
                      : t('settings.accounts.newapi.unitDefault')}
                  </span>
                ) : null}
              </div>
              {overview.ok ? (
                <div className="accounts-newapi-metrics">
                  <div className="accounts-newapi-metric">
                    <span className="account-card__sub">{t('settings.accounts.newapi.balanceLabel')}</span>
                    <strong>
                      {overview.unlimitedQuota
                        ? t('settings.accounts.newapi.unlimited')
                        : formatUsd(overview.remainingUsd) ?? t('settings.accounts.newapi.unavailable')}
                    </strong>
                  </div>
                  <div className="accounts-newapi-metric">
                    <span className="account-card__sub">{t('settings.accounts.newapi.usedLabel')}</span>
                    <strong>{formatUsd(overview.usedUsd) ?? t('settings.accounts.newapi.unavailable')}</strong>
                  </div>
                </div>
              ) : (
                <div className="accounts-drift-banner" role="alert" data-newapi-overview-error={overview.errorCode ?? 'upstream_error'}>
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>{errorText(overview.errorCode, overview.error)}</span>
                </div>
              )}
            </div>
          ) : null}

          <div className="accounts-newapi-section">
            <div className="accounts-add-key-box__head">
              <button type="button" className="button button--small button--ghost" aria-expanded={pricingOpen} data-newapi-pricing-toggle={station.id} onClick={togglePricing}>
                {pricingOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                <span>{t('settings.accounts.newapi.pricingToggle', { count: pricing?.models.length ?? 0 })}</span>
              </button>
              <button type="button" className="button button--small button--ghost" disabled={busy} onClick={() => { setPricingOpen(true); onLoadPricing(station.id); }}>
                {t('settings.accounts.newapi.pricingLoadBtn')}
              </button>
            </div>
            {pricingOpen ? (
              pricing && !pricing.ok ? (
                <div className="accounts-drift-banner" role="alert" data-newapi-pricing-error={pricing.errorCode ?? 'upstream_error'}>
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>{errorText(pricing.errorCode, pricing.error)}</span>
                </div>
              ) : !pricing || pricing.models.length === 0 ? (
                <p className="accounts-empty">{t('settings.accounts.newapi.pricingEmpty')}</p>
              ) : (
                <div className="accounts-newapi-table-wrap">
                  <table className="accounts-newapi-table" data-newapi-pricing-table={station.id}>
                    <thead>
                      <tr>
                        <th>{t('settings.accounts.newapi.pricingModelCol')}</th>
                        <th>{t('settings.accounts.newapi.pricingRatioCol')}</th>
                        <th>{t('settings.accounts.newapi.pricingPriceCol')}</th>
                        <th>{t('settings.accounts.newapi.pricingGroupsCol')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pricing.models.slice(0, 50).map((m) => (
                        <tr key={m.modelName}>
                          <td><code>{m.modelName}</code></td>
                          <td>{m.modelRatio ?? '—'} / {m.completionRatio ?? '—'}</td>
                          <td>{m.modelPrice ?? '—'}</td>
                          <td>{m.enableGroups.join(', ') || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            ) : null}
          </div>

          <div className="accounts-newapi-section" data-newapi-tokens-section={station.id}>
            <span className="accounts-add-key-box__title">{t('settings.accounts.newapi.tokensHeading')}</span>
            {!station.managementConfigured ? (
              <p className="accounts-empty">{t('settings.accounts.newapi.tokensRequireMgmt')}</p>
            ) : tokens && !tokens.ok ? (
              <div className="accounts-drift-banner" role="alert" data-newapi-tokens-error={tokens.errorCode ?? 'upstream_error'}>
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{errorText(tokens.errorCode, tokens.error)}</span>
              </div>
            ) : !tokens || tokens.tokens.length === 0 ? (
              <p className="accounts-empty">{t('settings.accounts.newapi.tokensEmpty')}</p>
            ) : (
              <div className="accounts-newapi-table-wrap">
                <table className="accounts-newapi-table" data-newapi-tokens-table={station.id}>
                  <thead>
                    <tr>
                      <th>{t('settings.accounts.newapi.tokenNameCol')}</th>
                      <th>{t('settings.accounts.newapi.tokenKeyCol')}</th>
                      <th>{t('settings.accounts.newapi.tokenGroupCol')}</th>
                      <th>{t('settings.accounts.newapi.tokenActionsCol')}</th>
                    </tr>
                  </thead>
                  <tbody>{tokens.tokens.map(renderTokenRow)}</tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
