import { Settings2 } from 'lucide-react';
import type { UsageBudgetStatus, UsageTimeZone } from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/usageCatalogs';
import {
  clampPercent,
  formatTokensCompact,
  formatUsd,
  formatWholePercent,
  providerBadgeClass,
  providerDisplayName,
  resolveBudgetTone,
} from './usageFormat';

function meterFillClass(tone: 'ok' | 'warn' | 'danger' | 'neutral'): string {
  if (tone === 'danger') return 'usage-meter__fill usage-meter__fill--danger';
  if (tone === 'warn') return 'usage-meter__fill usage-meter__fill--warn';
  return 'usage-meter__fill';
}

function statusChipClass(tone: 'ok' | 'warn' | 'danger' | 'neutral'): string {
  if (tone === 'danger') return 'canvas-chip canvas-chip--danger';
  if (tone === 'warn') return 'canvas-chip canvas-chip--warn';
  if (tone === 'ok') return 'canvas-chip canvas-chip--ok';
  return 'canvas-chip';
}

export function BudgetStatusCard({
  budget,
  timezone,
  onConfigure,
}: {
  budget: UsageBudgetStatus;
  timezone?: UsageTimeZone;
  onConfigure: () => void;
}) {
  const { t } = useT();
  const tone = resolveBudgetTone(budget.status);
  const title =
    budget.scope === 'global'
      ? t('usage.quota.budgetGlobal')
      : t('usage.quota.budgetProvider', {
          provider: providerDisplayName(budget.scope),
        });
  const monthVal = budget.month || budget.monthUtc;
  const monthLabel = timezone?.tzName
    ? t('usage.quota.budgetMonthTz', { month: monthVal, tz: timezone.tzName })
    : t('usage.quota.budgetMonth', { month: monthVal });
  const statusLabel =
    budget.status === 'exceeded'
      ? t('usage.quota.statusExceeded')
      : budget.status === 'warn'
        ? t('usage.quota.statusWarn')
        : budget.status === 'ok'
          ? t('usage.quota.statusOk')
          : t('usage.quota.statusUnconfigured');

  const usdRemainingPct =
    budget.usdUsedPercent !== null
      ? clampPercent(100 - budget.usdUsedPercent)
      : null;
  const tokenRemainingPct =
    budget.tokenUsedPercent !== null
      ? clampPercent(100 - budget.tokenUsedPercent)
      : null;

  return (
    <article
      className="usage-quota-card"
      data-quota-source="user-budget"
      data-budget-scope={budget.scope}
      data-budget-status={budget.status}
    >
      <div className="usage-quota-card__head">
        <div className="usage-quota-card__title-wrap">
          <span className="usage-quota-card__title">
            {budget.scope !== 'global' ? (
              <span className={providerBadgeClass(budget.scope)}>
                {providerDisplayName(budget.scope)}
              </span>
            ) : null}
            <span>{title}</span>
          </span>
          <span className="usage-quota-card__host">{monthLabel}</span>
        </div>
        <div className="usage-quota-card__badges">
          <span className="canvas-chip">{t('usage.quota.sourceBudget')}</span>
          <span className={statusChipClass(tone)}>{statusLabel}</span>
        </div>
      </div>

      {budget.status === 'unconfigured' ? (
        <div className="usage-quota-card__unconfigured">
          <div className="usage-quota-card__unconfigured-stats">
            <span className="usage-quota-window__value">
              {t('usage.quota.monthlyConsumed', {
                usd: formatUsd(budget.usedUsd),
                tokens: formatTokensCompact(budget.usedTokens),
              })}
            </span>
            <span>{t('usage.quota.budgetUnconfigured')}</span>
          </div>
          <button
            type="button"
            className="button button--small button--ghost"
            data-configure-budget-scope={budget.scope}
            onClick={onConfigure}
          >
            <Settings2 size={12} aria-hidden="true" />
            <span>{t('usage.quota.configureCta')}</span>
          </button>
        </div>
      ) : (
        <div className="usage-quota-card__windows">
          {budget.monthlyUsdLimit !== null ? (
            <div className="usage-quota-window">
              <div className="usage-quota-window__head">
                <span className="usage-quota-window__label">
                  {t('usage.quota.budgetUsdRow', {
                    used: formatUsd(budget.usedUsd),
                    limit: formatUsd(budget.monthlyUsdLimit),
                  })}
                </span>
                <span className="usage-quota-window__value">
                  {budget.remainingUsd !== null
                    ? t('usage.quota.budgetUsdRemaining', {
                        remaining: formatUsd(Math.max(0, budget.remainingUsd)),
                      })
                    : '—'}
                </span>
              </div>
              <div
                className="usage-meter"
                role="progressbar"
                aria-valuenow={usdRemainingPct ?? 0}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className={meterFillClass(tone)}
                  style={{ width: `${usdRemainingPct ?? 0}%` }}
                />
              </div>
              <div className="usage-quota-window__meta">
                <span>
                  {t('usage.quota.usedPct', {
                    percent: formatWholePercent(budget.usdUsedPercent),
                  })}
                </span>
                <span>
                  {t('usage.quota.budgetWarnAt', {
                    threshold: budget.warnThresholdPercent,
                  })}
                </span>
              </div>
            </div>
          ) : null}

          {budget.monthlyTokenLimit !== null ? (
            <div className="usage-quota-window">
              <div className="usage-quota-window__head">
                <span className="usage-quota-window__label">
                  {t('usage.quota.budgetTokenRow', {
                    used: formatTokensCompact(budget.usedTokens),
                    limit: formatTokensCompact(budget.monthlyTokenLimit),
                  })}
                </span>
                <span className="usage-quota-window__value">
                  {budget.remainingTokens !== null
                    ? t('usage.quota.budgetTokenRemaining', {
                        remaining: formatTokensCompact(
                          Math.max(0, budget.remainingTokens),
                        ),
                      })
                    : '—'}
                </span>
              </div>
              <div
                className="usage-meter"
                role="progressbar"
                aria-valuenow={tokenRemainingPct ?? 0}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className={meterFillClass(tone)}
                  style={{ width: `${tokenRemainingPct ?? 0}%` }}
                />
              </div>
              <div className="usage-quota-window__meta">
                <span>
                  {t('usage.quota.usedPct', {
                    percent: formatWholePercent(budget.tokenUsedPercent),
                  })}
                </span>
                <span>
                  {t('usage.quota.budgetWarnAt', {
                    threshold: budget.warnThresholdPercent,
                  })}
                </span>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </article>
  );
}
