import * as React from 'react';
import { useEffect, useState } from 'react';
import { CheckCircle2, KeyRound, ShieldAlert, XCircle } from 'lucide-react';
import { useT } from '../i18n/store';
import {
  providerAccountPickerEn,
  providerAccountPickerZh,
  type ProviderAccountPickerKey,
} from '../i18n/providerAccountPickerCatalogs';
import {
  api,
  ApiError,
  type RelayScopeId,
  type RelayStationSummary,
} from '../lib/api';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../styles/components/92-provider-account-picker.css');
}

export interface ProviderAccountPickerProps {
  value: string | null;
  onChange: (accountId: string | null, account: RelayStationSummary | null) => void;
  requiredScope?: RelayScopeId;
  accounts?: readonly RelayStationSummary[];
  autoLoad?: boolean;
  disabled?: boolean;
  allowManualOption?: boolean;
  manualLabel?: string;
  emptyHint?: string;
  className?: string;
  dataTestId?: string;
}

function formatMessage(
  locale: 'zh-CN' | 'en-US',
  key: ProviderAccountPickerKey,
  vars?: Record<string, string | number>,
): string {
  const dict = locale === 'en-US' ? providerAccountPickerEn : providerAccountPickerZh;
  const template = dict[key];
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

function scopeLabel(locale: 'zh-CN' | 'en-US', scope: RelayScopeId): string {
  switch (scope) {
    case 'cli':
      return formatMessage(locale, 'providerPicker.scopeCli');
    case 'chat':
      return formatMessage(locale, 'providerPicker.scopeChat');
    case 'image':
      return formatMessage(locale, 'providerPicker.scopeImage');
    case 'audio':
      return formatMessage(locale, 'providerPicker.scopeAudio');
    case 'usage-read':
      return formatMessage(locale, 'providerPicker.scopeUsageRead');
  }
}

function kindLabel(locale: 'zh-CN' | 'en-US', kind?: RelayStationSummary['kind']): string {
  if (kind === 'official') return formatMessage(locale, 'providerPicker.kindOfficial');
  if (kind === 'local') return formatMessage(locale, 'providerPicker.kindLocal');
  return formatMessage(locale, 'providerPicker.kindRelay');
}

function adapterLabel(locale: 'zh-CN' | 'en-US', adapter?: RelayStationSummary['adapter']): string {
  if (adapter === 'newapi') return formatMessage(locale, 'providerPicker.adapterNewapi');
  if (adapter === 'sub2api') return formatMessage(locale, 'providerPicker.adapterSub2api');
  if (adapter === 'litellm') return formatMessage(locale, 'providerPicker.adapterLitellm');
  return formatMessage(locale, 'providerPicker.adapterGeneric');
}

function networkLabel(
  locale: 'zh-CN' | 'en-US',
  networkClass?: RelayStationSummary['networkClass'],
): string {
  if (networkClass === 'loopback') return formatMessage(locale, 'providerPicker.netLoopback');
  if (networkClass === 'owner-private') return formatMessage(locale, 'providerPicker.netPrivate');
  return formatMessage(locale, 'providerPicker.netPublic');
}

function hasRequiredScope(
  account: RelayStationSummary,
  requiredScope?: RelayScopeId,
): boolean {
  if (!requiredScope) return true;
  if (!account.scopes || account.scopes.length === 0) return true;
  return account.scopes.includes(requiredScope);
}

/**
 * Shared picker for unified provider accounts across Image Studio, Voice,
 * and future Phase 2 consumers. Never displays plaintext keys or local paths.
 */
export function ProviderAccountPicker({
  value,
  onChange,
  requiredScope,
  accounts: providedAccounts,
  autoLoad = true,
  disabled = false,
  allowManualOption = true,
  manualLabel,
  emptyHint,
  className,
  dataTestId = 'provider-account-picker',
}: ProviderAccountPickerProps) {
  const { locale } = useT();
  const [loadedAccounts, setLoadedAccounts] = useState<RelayStationSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    if (providedAccounts !== undefined || !autoLoad) return;
    let active = true;
    setLoading(true);
    setLoadError('');
    void api
      .listRelayStations()
      .then((res) => {
        if (!active) return;
        setLoadedAccounts(Array.isArray(res.stations) ? res.stations : []);
      })
      .catch((cause) => {
        if (!active) return;
        const detail =
          cause instanceof ApiError && cause.message
            ? cause.message
            : cause instanceof Error && cause.message
              ? cause.message
              : 'error';
        setLoadError(formatMessage(locale, 'providerPicker.loadError', { detail }));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [providedAccounts, autoLoad, locale]);

  const items = providedAccounts ?? loadedAccounts;
  const tp = (key: ProviderAccountPickerKey, vars?: Record<string, string | number>) =>
    formatMessage(locale, key, vars);

  return (
    <div
      className={className ? `provider-account-picker ${className}` : 'provider-account-picker'}
      data-testid={dataTestId}
      data-provider-account-picker="true"
      data-required-scope={requiredScope ?? ''}
    >
      <div className="provider-account-picker__heading">
        <span>{tp('providerPicker.label')}</span>
      </div>

      {loadError ? (
        <p className="provider-account-picker__error" role="alert">
          {loadError}
        </p>
      ) : null}

      <div className="provider-account-picker__list" role="radiogroup" aria-label={tp('providerPicker.label')}>
        {allowManualOption ? (
          <button
            type="button"
            role="radio"
            aria-checked={!value}
            disabled={disabled}
            data-provider-account-option="manual"
            className={!value ? 'provider-account-picker__option is-selected' : 'provider-account-picker__option'}
            onClick={() => onChange(null, null)}
          >
            <span className="provider-account-picker__row">
              <span className="provider-account-picker__name">
                <KeyRound size={13} aria-hidden="true" />
                <span>{manualLabel ?? tp('providerPicker.manualTitle')}</span>
              </span>
            </span>
            <span className="provider-account-picker__desc">{tp('providerPicker.manualDesc')}</span>
          </button>
        ) : null}

        {loading && items.length === 0 ? (
          <p className="provider-account-picker__loading">{tp('providerPicker.loading')}</p>
        ) : null}

        {!loading && items.length === 0 ? (
          <p className="provider-account-picker__empty">
            {emptyHint ?? tp('providerPicker.empty')}
          </p>
        ) : null}

        {items.map((account) => {
          const permitted = hasRequiredScope(account, requiredScope);
          const selected = value === account.id;
          const modelCount = Array.isArray(account.discoveredModels)
            ? account.discoveredModels.length
            : 0;
          const scopeText = requiredScope ? scopeLabel(locale, requiredScope) : '';
          return (
            <button
              key={account.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled || !permitted}
              data-provider-account-id={account.id}
              data-provider-account-permitted={permitted ? 'true' : 'false'}
              className={selected ? 'provider-account-picker__option is-selected' : 'provider-account-picker__option'}
              onClick={() => onChange(account.id, account)}
            >
              <span className="provider-account-picker__row">
                <span className="provider-account-picker__name">
                  <span>{account.name}</span>
                </span>
                {requiredScope ? (
                  <span
                    className={
                      permitted
                        ? 'provider-account-picker__badge provider-account-picker__badge--ok'
                        : 'provider-account-picker__badge provider-account-picker__badge--warn'
                    }
                  >
                    {permitted ? null : <ShieldAlert size={11} aria-hidden="true" />}
                    <span>
                      {permitted
                        ? tp('providerPicker.scopeAllowed', { scope: scopeText })
                        : tp('providerPicker.scopeMissing', { scope: scopeText })}
                    </span>
                  </span>
                ) : null}
              </span>
              <span className="provider-account-picker__url">{account.baseUrl}</span>
              <span className="provider-account-picker__meta">
                <span className="provider-account-picker__badge provider-account-picker__badge--accent">
                  {kindLabel(locale, account.kind)}
                </span>
                <span className="provider-account-picker__badge">
                  {adapterLabel(locale, account.adapter)}
                </span>
                <span className="provider-account-picker__badge">
                  {networkLabel(locale, account.networkClass)}
                </span>
                <span className="provider-account-picker__badge">
                  {account.maskedApiKey || tp('providerPicker.noKey')}
                </span>
                <span className="provider-account-picker__badge">
                  {tp('providerPicker.modelsCount', { count: modelCount })}
                </span>
                {account.lastTestOk === true ? (
                  <span className="provider-account-picker__badge provider-account-picker__badge--ok">
                    <CheckCircle2 size={11} aria-hidden="true" />
                    <span>{tp('providerPicker.lastTestOk')}</span>
                  </span>
                ) : account.lastTestOk === false ? (
                  <span className="provider-account-picker__badge provider-account-picker__badge--danger">
                    <XCircle size={11} aria-hidden="true" />
                    <span>{tp('providerPicker.lastTestFail')}</span>
                  </span>
                ) : (
                  <span className="provider-account-picker__badge">
                    {tp('providerPicker.lastTestUnknown')}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
