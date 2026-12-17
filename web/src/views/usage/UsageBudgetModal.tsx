import { useEffect, useRef, useState } from 'react';
import { Save, Settings2, X } from 'lucide-react';
import {
  api,
  ApiError,
  type UsageBudgetLimit,
  type UsageProviderId,
  type UsageSettingsResponse,
  type UsageUserSettings,
} from '../../lib/api';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import { providerDisplayName } from './usageFormat';
import { DEFAULT_USAGE_SPEED_PANEL } from '../../lib/usageSpeedPrefs';

export type BudgetModalScope = 'global' | UsageProviderId;

export interface UsageBudgetModalProps {
  initialScope?: BudgetModalScope;
  initialData?: UsageSettingsResponse | null;
  autoLoad?: boolean;
  onClose: () => void;
  onSaved?: (recalculatedSessions: number) => void;
  onOpenFullSettings?: () => void;
}

const DEFAULT_BUDGET: UsageBudgetLimit = {
  monthlyUsdLimit: null,
  monthlyTokenLimit: null,
  warnThresholdPercent: 80,
};

const MODAL_SCOPES: readonly BudgetModalScope[] = ['global', 'codex', 'claude-code', 'agy'];

function normalizeSettings(raw?: UsageUserSettings | null): UsageUserSettings {
  return {
    pricingOverrides: raw?.pricingOverrides ?? {},
    providerModes: raw?.providerModes ?? {},
    budgets: raw?.budgets ?? { global: { ...DEFAULT_BUDGET }, byProvider: {} },
    remotePricingUrl: raw?.remotePricingUrl ?? null,
    modelAliases: raw?.modelAliases ?? {},
    speedPanel: raw?.speedPanel ?? DEFAULT_USAGE_SPEED_PANEL,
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

export function UsageBudgetModal({
  initialScope = 'global',
  initialData = null,
  autoLoad = true,
  onClose,
  onSaved,
  onOpenFullSettings,
}: UsageBudgetModalProps) {
  const { t } = useT();
  const [scope, setScope] = useState<BudgetModalScope>(initialScope);
  const [settings, setSettings] = useState<UsageUserSettings>(() =>
    normalizeSettings(initialData?.settings),
  );
  const [loading, setLoading] = useState<boolean>(autoLoad && !initialData);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const firstInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setScope(initialScope);
  }, [initialScope]);

  useEffect(() => {
    if (!autoLoad || initialData) return;
    let active = true;
    setLoading(true);
    void api
      .usageSettings()
      .then((res) => {
        if (!active) return;
        setSettings(normalizeSettings(res.settings));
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

  useEffect(() => {
    if (!loading) {
      firstInputRef.current?.focus();
    }
  }, [loading, scope]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const activeBudget: UsageBudgetLimit =
    scope === 'global'
      ? settings.budgets.global ?? DEFAULT_BUDGET
      : settings.budgets.byProvider[scope] ?? DEFAULT_BUDGET;

  const updateBudget = (patch: Partial<UsageBudgetLimit>) => {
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

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const res = await api.updateUsageSettings(settings);
      onSaved?.(res.recalculatedSessions);
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, t('usage.error.settingsSave')));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="usage-budget-modal__backdrop"
      data-testid="usage-budget-modal-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="usage-budget-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="usage-budget-modal-title"
        data-testid="usage-budget-modal"
      >
        <header className="usage-budget-modal__head">
          <div className="usage-budget-modal__title-wrap">
            <Settings2 size={15} aria-hidden="true" />
            <h2 id="usage-budget-modal-title" className="usage-budget-modal__title">
              {t('usage.budgetModal.title')}
            </h2>
          </div>
          <button
            type="button"
            className="button button--small button--ghost"
            aria-label={t('common.action.close')}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </header>

        <p className="canvas-note usage-budget-modal__subtitle">
          {t('usage.budgetModal.subtitle')}
        </p>

        {error ? <div className="usage-banner usage-banner--danger">{error}</div> : null}

        {loading ? (
          <div className="usage-loading-inline">
            <Spinner size={14} />
            <span>{t('usage.loading')}</span>
          </div>
        ) : (
          <form className="usage-budget-modal__form" onSubmit={(e) => void handleSubmit(e)}>
            <label className="usage-budget-modal__field">
              <span>{t('usage.budgetModal.scope')}</span>
              <select
                className="usage-select"
                value={scope}
                onChange={(e) => setScope(e.target.value as BudgetModalScope)}
              >
                {MODAL_SCOPES.map((item) => (
                  <option key={item} value={item}>
                    {item === 'global' ? t('usage.quota.budgetGlobal') : providerDisplayName(item)}
                  </option>
                ))}
              </select>
            </label>

            <label className="usage-budget-modal__field">
              <span>{t('usage.settings.monthlyUsd')}</span>
              <input
                ref={firstInputRef}
                type="number"
                min="0"
                step="any"
                className="usage-input"
                data-testid="usage-budget-usd-input"
                placeholder={t('usage.settings.placeholderUnset')}
                value={activeBudget.monthlyUsdLimit ?? ''}
                onChange={(e) =>
                  updateBudget({ monthlyUsdLimit: parseOptionalPositive(e.target.value) })
                }
              />
            </label>

            <label className="usage-budget-modal__field">
              <span>{t('usage.settings.monthlyTokens')}</span>
              <input
                type="number"
                min="0"
                step="1000"
                className="usage-input"
                placeholder={t('usage.settings.placeholderUnset')}
                value={activeBudget.monthlyTokenLimit ?? ''}
                onChange={(e) =>
                  updateBudget({ monthlyTokenLimit: parseOptionalPositive(e.target.value) })
                }
              />
            </label>

            <label className="usage-budget-modal__field">
              <span>{t('usage.settings.warnPercent')}</span>
              <input
                type="number"
                min="1"
                max="100"
                step="1"
                className="usage-input"
                value={activeBudget.warnThresholdPercent}
                onChange={(e) =>
                  updateBudget({ warnThresholdPercent: parseWarnThreshold(e.target.value) })
                }
              />
            </label>

            <footer className="usage-budget-modal__foot">
              {onOpenFullSettings ? (
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={() => {
                    onClose();
                    onOpenFullSettings();
                  }}
                >
                  <span>{t('usage.budgetModal.openFullSettings')}</span>
                </button>
              ) : <span />}
              <div className="usage-budget-modal__actions">
                <button
                  type="button"
                  className="button button--small button--ghost"
                  disabled={saving}
                  onClick={onClose}
                >
                  {t('common.action.cancel')}
                </button>
                <button
                  type="submit"
                  className="button button--small button--primary"
                  disabled={saving}
                >
                  {saving ? <Spinner size={12} /> : <Save size={12} aria-hidden="true" />}
                  <span>{saving ? t('usage.settings.saving') : t('usage.budgetModal.save')}</span>
                </button>
              </div>
            </footer>
          </form>
        )}
      </div>
    </div>
  );
}
