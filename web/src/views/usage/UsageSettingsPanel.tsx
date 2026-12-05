import { useEffect, useState } from 'react';
import { Plus, Save, Settings2, Trash2, X } from 'lucide-react';
import {
  api,
  ApiError,
  type UsageBillingMode,
  type UsageBudgetLimit,
  type UsageModelPrice,
  type UsagePricingCatalogEntry,
  type UsageProviderId,
  type UsageSettingsResponse,
  type UsageUserSettings,
} from '../../lib/api';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import { providerDisplayName, USAGE_PROVIDERS } from './usageFormat';

export interface UsageSettingsPanelProps {
  initialData?: UsageSettingsResponse | null;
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

function isValidPrice(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 10000;
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function UsageSettingsPanel({
  initialData = null,
  autoLoad = true,
  onClose,
  onSaved,
}: UsageSettingsPanelProps) {
  const { t } = useT();
  const [settings, setSettings] = useState<UsageUserSettings>(
    () => initialData?.settings ?? emptySettings(),
  );
  const [defaultPricing, setDefaultPricing] = useState<UsagePricingCatalogEntry[]>(
    () => initialData?.defaultPricing ?? [],
  );
  const [loading, setLoading] = useState<boolean>(autoLoad && !initialData);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState({
    model: '',
    input: '0',
    cached: '0',
    cacheWrite: '0',
    output: '0',
  });

  useEffect(() => {
    if (!autoLoad || initialData) return;
    let active = true;
    setLoading(true);
    void api
      .usageSettings()
      .then((res) => {
        if (!active) return;
        setSettings(res.settings);
        setDefaultPricing(res.defaultPricing);
        setError('');
      })
      .catch((cause) => {
        if (active) setError(errorMessage(cause, t('usage.error.settingsLoad')));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [autoLoad, initialData, t]);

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

  const addOverride = () => {
    const key = draft.model.trim().toLowerCase();
    if (!key) {
      setError(t('usage.settings.invalidModel'));
      return;
    }
    const price: UsageModelPrice = {
      inputPer1M: Number(draft.input),
      cachedInputPer1M: Number(draft.cached),
      cacheWritePer1M: Number(draft.cacheWrite),
      outputPer1M: Number(draft.output),
    };
    if (
      !isValidPrice(price.inputPer1M) ||
      !isValidPrice(price.cachedInputPer1M) ||
      !isValidPrice(price.cacheWritePer1M) ||
      !isValidPrice(price.outputPer1M)
    ) {
      setError(t('usage.settings.invalidPrice'));
      return;
    }
    setError('');
    setSettings((cur) => ({
      ...cur,
      pricingOverrides: { ...cur.pricingOverrides, [key]: price },
    }));
    setDraft((cur) => ({ ...cur, model: '' }));
  };

  const removeOverride = (modelKey: string) => {
    setSettings((cur) => {
      const next = { ...cur.pricingOverrides };
      delete next[modelKey];
      return { ...cur, pricingOverrides: next };
    });
  };

  const prefillFromCatalog = (entry: UsagePricingCatalogEntry) => {
    setDraft({
      model: entry.model,
      input: String(entry.price.inputPer1M),
      cached: String(entry.price.cachedInputPer1M),
      cacheWrite: String(entry.price.cacheWritePer1M),
      output: String(entry.price.outputPer1M),
    });
  };

  const handleSave = async () => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await api.updateUsageSettings(settings);
      setSettings(res.settings);
      setDefaultPricing(res.defaultPricing);
      setNotice(t('usage.settings.saved', { count: res.recalculatedSessions }));
      onSaved?.(res.recalculatedSessions);
    } catch (cause) {
      setError(errorMessage(cause, t('usage.error.settingsSave')));
    } finally {
      setSaving(false);
    }
  };

  const overrideEntries = Object.entries(settings.pricingOverrides);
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

          <div className="usage-settings-block">
            <h3 className="usage-settings-block__title">{t('usage.settings.sectionOverrides')}</h3>
            <div className="usage-override-form">
              <input
                type="text"
                className="usage-input"
                placeholder={t('usage.settings.modelPlaceholder')}
                aria-label={t('usage.settings.modelName')}
                value={draft.model}
                onChange={(e) => setDraft((c) => ({ ...c, model: e.target.value }))}
              />
              {(['input', 'cached', 'cacheWrite', 'output'] as const).map((field) => {
                const labelKey =
                  field === 'input'
                    ? 'usage.settings.priceInput'
                    : field === 'cached'
                      ? 'usage.settings.priceCached'
                      : field === 'cacheWrite'
                        ? 'usage.settings.priceCacheWrite'
                        : 'usage.settings.priceOutput';
                return (
                  <input
                    key={field}
                    type="number"
                    min="0"
                    max="10000"
                    step="any"
                    className="usage-input usage-input--narrow"
                    aria-label={t(labelKey)}
                    placeholder={t(labelKey)}
                    value={draft[field]}
                    onChange={(e) =>
                      setDraft((c) => ({ ...c, [field]: e.target.value }))
                    }
                  />
                );
              })}
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={addOverride}
              >
                <Plus size={12} aria-hidden="true" />
                <span>{t('usage.settings.addOverride')}</span>
              </button>
            </div>

            {overrideEntries.length === 0 ? (
              <p className="canvas-note">{t('usage.settings.overrideEmpty')}</p>
            ) : (
              <div className="usage-table-scroll">
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>{t('usage.settings.modelName')}</th>
                      <th className="usage-table__num">{t('usage.settings.priceInput')}</th>
                      <th className="usage-table__num">{t('usage.settings.priceCached')}</th>
                      <th className="usage-table__num">{t('usage.settings.priceCacheWrite')}</th>
                      <th className="usage-table__num">{t('usage.settings.priceOutput')}</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {overrideEntries.map(([model, price]) => (
                      <tr key={model}>
                        <td><code className="canvas-code">{model}</code></td>
                        <td className="usage-table__num">{price.inputPer1M}</td>
                        <td className="usage-table__num">{price.cachedInputPer1M}</td>
                        <td className="usage-table__num">{price.cacheWritePer1M}</td>
                        <td className="usage-table__num">{price.outputPer1M}</td>
                        <td>
                          <button
                            type="button"
                            className="button button--small button--ghost"
                            onClick={() => removeOverride(model)}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                            <span>{t('usage.settings.removeOverride')}</span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {defaultPricing.length > 0 ? (
            <div className="usage-settings-block">
              <h3 className="usage-settings-block__title">
                {t('usage.settings.sectionDefaultCatalog')}
              </h3>
              <div className="usage-table-scroll">
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>{t('usage.settings.modelName')}</th>
                      <th className="usage-table__num">{t('usage.settings.priceInput')}</th>
                      <th className="usage-table__num">{t('usage.settings.priceCached')}</th>
                      <th className="usage-table__num">{t('usage.settings.priceCacheWrite')}</th>
                      <th className="usage-table__num">{t('usage.settings.priceOutput')}</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {defaultPricing.map((entry) => (
                      <tr key={`${entry.provider}:${entry.model}`}>
                        <td><code className="canvas-code">{entry.model}</code></td>
                        <td className="usage-table__num">{entry.price.inputPer1M}</td>
                        <td className="usage-table__num">{entry.price.cachedInputPer1M}</td>
                        <td className="usage-table__num">{entry.price.cacheWritePer1M}</td>
                        <td className="usage-table__num">{entry.price.outputPer1M}</td>
                        <td>
                          <button
                            type="button"
                            className="button button--small button--ghost"
                            onClick={() => prefillFromCatalog(entry)}
                          >
                            {t('usage.settings.overrideFromCatalog')}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
