import { useEffect, useMemo, useRef, useState } from 'react';
import { Save, Settings2, X } from 'lucide-react';
import {
  api,
  ApiError,
  type UsageBillingMode,
  type UsageBudgetLimit,
  type UsagePricingCatalogEntry,
  type UsageProviderId,
  type UsageRemotePricingMeta,
  type UsageSettingsResponse,
  type UsageSpeedPanelConfig,
  type UsageUserSettings,
} from '../../lib/api';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import { saveUsageSpeedPrefs } from '../../lib/usageSpeedPrefs';
import { UsageRemotePricingCard } from './UsageRemotePricingCard';
import { RelayQuotaSettings } from './RelayQuotaSettings';
import { UsageSpeedPanelSettings } from './UsageSpeedPanelSettings';
import { providerDisplayName, USAGE_PROVIDERS } from './usageFormat';

export interface UsageSettingsPanelProps {
  initialData?: UsageSettingsResponse | null;
  hosts?: readonly { id: string; name: string }[];
  unpricedModels?: readonly string[];
  quickAction?: { mode: 'override' | 'alias'; model: string; nonce: number } | null;
  autoLoad?: boolean;
  onClose: () => void;
  onSaved?: (recalculatedSessions: number) => void;
}

const DEFAULT_BUDGET: UsageBudgetLimit = {
  monthlyUsdLimit: null,
  monthlyTokenLimit: null,
  warnThresholdPercent: 80,
};

function emptySettings(): UsageUserSettings {
  return {
    pricingOverrides: {},
    providerModes: {},
    budgets: { global: { ...DEFAULT_BUDGET }, byProvider: {} },
    remotePricingUrl: null,
    modelAliases: {},
    speedPanel: {
      enabled: true,
      position: 'both',
      hostIds: [],
      metrics: {
        concurrency: true,
        tps: true,
        peakTps: true,
        tokenRate: true,
        quotaBurn: false,
      },
      refreshSec: 3,
    },
  };
}

function normalizeSettings(raw?: UsageUserSettings | null): UsageUserSettings {
  if (!raw) return emptySettings();
  return {
    pricingOverrides: raw.pricingOverrides ?? {},
    providerModes: raw.providerModes ?? {},
    budgets: raw.budgets ?? { global: { ...DEFAULT_BUDGET }, byProvider: {} },
    remotePricingUrl: raw.remotePricingUrl ?? null,
    modelAliases: raw.modelAliases ?? {},
    speedPanel: raw.speedPanel ?? emptySettings().speedPanel,
  };
}

function parseOptionalPositive(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseWarnThreshold(raw: string): number {
  const parsed = Math.round(Number(raw));
  return Number.isFinite(parsed) ? Math.max(1, Math.min(100, parsed)) : 80;
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function UsageSettingsPanel({
  initialData = null,
  hosts = [],
  unpricedModels: propUnpricedModels = [],
  quickAction = null,
  autoLoad = true,
  onClose,
  onSaved,
}: UsageSettingsPanelProps) {
  const { t } = useT();
  const tRef = useRef(t);
  tRef.current = t;

  const [settings, setSettings] = useState<UsageUserSettings>(() =>
    normalizeSettings(initialData?.settings),
  );
  const [defaultPricing, setDefaultPricing] = useState<UsagePricingCatalogEntry[]>(
    () => initialData?.defaultPricing ?? [],
  );
  const [remotePricing, setRemotePricing] = useState<UsageRemotePricingMeta | null>(
    () => initialData?.remotePricing ?? null,
  );
  const [serverUnpriced, setServerUnpriced] = useState<string[]>(
    () => initialData?.unpricedModels ?? [],
  );
  const [loading, setLoading] = useState<boolean>(autoLoad && !initialData);
  const [saving, setSaving] = useState(false);
  const [refreshingPricing, setRefreshingPricing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!autoLoad || initialData) return;
    let active = true;
    setLoading(true);
    void api
      .usageSettings()
      .then((res) => {
        if (!active) return;
        setSettings(normalizeSettings(res.settings));
        setDefaultPricing(res.defaultPricing);
        setRemotePricing(res.remotePricing ?? null);
        setServerUnpriced(res.unpricedModels ?? []);
        saveUsageSpeedPrefs(res.settings?.speedPanel);
        setError('');
      })
      .catch((cause) => {
        if (active) setError(errorMessage(cause, tRef.current('usage.error.settingsLoad')));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [autoLoad, initialData]);

  const unpricedModels = useMemo(() => {
    const set = new Set<string>();
    for (const m of serverUnpriced) if (m && m !== 'unknown') set.add(m);
    for (const m of propUnpricedModels) if (m && m !== 'unknown') set.add(m);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [propUnpricedModels, serverUnpriced]);

  const setProviderMode = (provider: UsageProviderId, mode: UsageBillingMode) => {
    setSettings((cur) => ({
      ...cur,
      providerModes: { ...cur.providerModes, [provider]: mode },
    }));
  };

  const getBudget = (scope: 'global' | UsageProviderId): UsageBudgetLimit =>
    scope === 'global'
      ? settings.budgets.global ?? DEFAULT_BUDGET
      : settings.budgets.byProvider[scope] ?? DEFAULT_BUDGET;

  const updateBudget = (
    scope: 'global' | UsageProviderId,
    patch: Partial<UsageBudgetLimit>,
  ) => {
    setSettings((cur) => {
      if (scope === 'global') {
        return {
          ...cur,
          budgets: {
            ...cur.budgets,
            global: { ...DEFAULT_BUDGET, ...cur.budgets.global, ...patch },
          },
        };
      }
      const nextEntry: UsageBudgetLimit = {
        ...DEFAULT_BUDGET,
        ...(cur.budgets.byProvider[scope] ?? {}),
        ...patch,
      };
      const nextByProvider = { ...cur.budgets.byProvider };
      if (
        nextEntry.monthlyUsdLimit === null &&
        nextEntry.monthlyTokenLimit === null &&
        nextEntry.warnThresholdPercent === 80
      ) {
        delete nextByProvider[scope];
      } else {
        nextByProvider[scope] = nextEntry;
      }
      return { ...cur, budgets: { ...cur.budgets, byProvider: nextByProvider } };
    });
  };

  const handleRefreshPricing = async () => {
    setRefreshingPricing(true);
    setError('');
    setNotice('');
    try {
      const res = await api.refreshUsagePricing({
        url: settings.remotePricingUrl ?? null,
      });
      setSettings(normalizeSettings(res.settings));
      setDefaultPricing(res.defaultPricing);
      setRemotePricing(res.remotePricing ?? null);
      setServerUnpriced(res.unpricedModels ?? []);
      if (res.refreshed) {
        setNotice(
          tRef.current('usage.settings.remoteRefreshed', {
            count: res.remotePricing?.modelCount ?? 0,
            recalculated: res.recalculatedSessions,
          }),
        );
        onSaved?.(res.recalculatedSessions);
      } else {
        setError(
          tRef.current('usage.settings.remoteFallbackWarn', {
            reason: res.error || tRef.current('usage.error.pricingRefresh'),
          }),
        );
      }
    } catch (cause) {
      setError(errorMessage(cause, tRef.current('usage.error.pricingRefresh')));
    } finally {
      setRefreshingPricing(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await api.updateUsageSettings(settings);
      setSettings(normalizeSettings(res.settings));
      setDefaultPricing(res.defaultPricing);
      setRemotePricing(res.remotePricing ?? null);
      setServerUnpriced(res.unpricedModels ?? []);
      saveUsageSpeedPrefs(res.settings.speedPanel);
      setNotice(tRef.current('usage.settings.saved', { count: res.recalculatedSessions }));
      onSaved?.(res.recalculatedSessions);
    } catch (cause) {
      setError(errorMessage(cause, tRef.current('usage.error.settingsSave')));
    } finally {
      setSaving(false);
    }
  };

  const speedPanel = settings.speedPanel ?? emptySettings().speedPanel;
  const updateSpeedPanel = (patch: Partial<UsageSpeedPanelConfig>) => {
    setSettings((cur) => ({
      ...cur,
      speedPanel: { ...(cur.speedPanel ?? emptySettings().speedPanel), ...patch },
    }));
  };
  const budgetScopes: Array<'global' | UsageProviderId> = ['global', ...USAGE_PROVIDERS];

  return (
    <section
      className="canvas-card usage-settings-panel"
      aria-label={t('usage.settings.title')}
      data-testid="usage-settings-panel"
    >
      <header className="canvas-card__head">
        <div className="canvas-card__title-group">
          <Settings2 size={14} aria-hidden="true" />
          <h2 className="canvas-card__title">{t('usage.settings.title')}</h2>
        </div>
        <div className="canvas-card__actions">
          <button
            type="button"
            className="button button--small button--primary"
            disabled={loading || saving}
            onClick={() => void handleSave()}
          >
            {saving ? <Spinner size={12} /> : <Save size={12} aria-hidden="true" />}
            <span>{saving ? t('usage.settings.saving') : t('usage.settings.save')}</span>
          </button>
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={onClose}
          >
            <X size={12} aria-hidden="true" />
            <span>{t('usage.action.closeSettings')}</span>
          </button>
        </div>
      </header>

      <p className="canvas-note">{t('usage.settings.subtitle')}</p>
      {error ? <div className="usage-banner usage-banner--danger">{error}</div> : null}
      {notice ? <div className="usage-banner usage-banner--ok">{notice}</div> : null}

      {loading ? (
        <div className="usage-loading-inline">
          <Spinner size={14} />
          <span>{t('usage.loading')}</span>
        </div>
      ) : (
        <div className="usage-settings-grid">
          <UsageRemotePricingCard
            remotePricingUrl={settings.remotePricingUrl ?? null}
            remotePricing={remotePricing}
            refreshing={refreshingPricing}
            onRemoteUrlChange={(url) =>
              setSettings((cur) => ({ ...cur, remotePricingUrl: url }))
            }
            onRefreshNow={() => void handleRefreshPricing()}
            modelAliases={settings.modelAliases ?? {}}
            onAddAlias={(from, to) =>
              setSettings((cur) => ({
                ...cur,
                modelAliases: { ...(cur.modelAliases ?? {}), [from]: to },
              }))
            }
            onRemoveAlias={(from) =>
              setSettings((cur) => {
                const next = { ...(cur.modelAliases ?? {}) };
                delete next[from];
                return { ...cur, modelAliases: next };
              })
            }
            pricingOverrides={settings.pricingOverrides}
            onAddOverride={(modelKey, price) =>
              setSettings((cur) => ({
                ...cur,
                pricingOverrides: { ...cur.pricingOverrides, [modelKey]: price },
              }))
            }
            onRemoveOverride={(modelKey) =>
              setSettings((cur) => {
                const next = { ...cur.pricingOverrides };
                delete next[modelKey];
                return { ...cur, pricingOverrides: next };
              })
            }
            defaultPricing={defaultPricing}
            unpricedModels={unpricedModels}
            quickAction={quickAction}
            onError={setError}
          />

          <RelayQuotaSettings autoLoad={autoLoad} />

          <div className="usage-settings-block">
            <h3 className="usage-settings-block__title">{t('usage.settings.sectionModes')}</h3>
            <div className="usage-modes-grid">
              {USAGE_PROVIDERS.map((provider) => (
                <label className="usage-mode-item" key={provider}>
                  <span>{providerDisplayName(provider)}</span>
                  <select
                    className="usage-select"
                    value={settings.providerModes[provider] ?? 'api'}
                    onChange={(e) =>
                      setProviderMode(provider, e.target.value as UsageBillingMode)
                    }
                  >
                    <option value="api">{t('usage.billingMode.api')}</option>
                    <option value="subscription">{t('usage.billingMode.subscription')}</option>
                  </select>
                </label>
              ))}
            </div>
          </div>

          <UsageSpeedPanelSettings
            config={speedPanel}
            hosts={hosts}
            onChange={updateSpeedPanel}
          />

          <div className="usage-settings-block">
            <h3 className="usage-settings-block__title">{t('usage.settings.sectionBudgets')}</h3>
            <div className="usage-table-scroll">
              <table className="usage-table">
                <thead>
                  <tr>
                    <th>{t('usage.settings.budgetScope')}</th>
                    <th>{t('usage.settings.monthlyUsd')}</th>
                    <th>{t('usage.settings.monthlyTokens')}</th>
                    <th>{t('usage.settings.warnPercent')}</th>
                  </tr>
                </thead>
                <tbody>
                  {budgetScopes.map((scope) => {
                    const entry = getBudget(scope);
                    const label =
                      scope === 'global'
                        ? t('usage.quota.budgetGlobal')
                        : providerDisplayName(scope);
                    return (
                      <tr key={scope}>
                        <td>{label}</td>
                        <td>
                          <input
                            type="number"
                            min="0"
                            step="any"
                            className="usage-input"
                            placeholder={t('usage.settings.placeholderUnset')}
                            value={entry.monthlyUsdLimit ?? ''}
                            onChange={(e) =>
                              updateBudget(scope, {
                                monthlyUsdLimit: parseOptionalPositive(e.target.value),
                              })
                            }
                          />
                        </td>
                        <td>
                          <input
                            type="number"
                            min="0"
                            step="1000"
                            className="usage-input"
                            placeholder={t('usage.settings.placeholderUnset')}
                            value={entry.monthlyTokenLimit ?? ''}
                            onChange={(e) =>
                              updateBudget(scope, {
                                monthlyTokenLimit: parseOptionalPositive(e.target.value),
                              })
                            }
                          />
                        </td>
                        <td>
                          <input
                            type="number"
                            min="1"
                            max="100"
                            step="1"
                            className="usage-input usage-input--narrow"
                            value={entry.warnThresholdPercent}
                            onChange={(e) =>
                              updateBudget(scope, {
                                warnThresholdPercent: parseWarnThreshold(e.target.value),
                              })
                            }
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
