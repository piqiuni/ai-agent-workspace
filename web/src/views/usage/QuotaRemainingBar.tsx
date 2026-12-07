import { AlertTriangle, Gauge, Settings2, ShieldCheck } from 'lucide-react';
import type {
  UsageBudgetStatus,
  UsageProviderId,
  UsageQuotaItem,
  UsageQuotaWindowView,
  UsageSubscriptionWindowSummary,
  UsageTimeZone,
} from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { useT } from '../../i18n/store';
import '../../i18n/usageCatalogs';
import {
  clampPercent,
  formatResetCountdown,
  formatTokensCompact,
  formatUsd,
  formatWholePercent,
  formatWindowLabel,
  providerBadgeClass,
  providerDisplayName,
  resolveBudgetTone,
  resolveQuotaRemainingPercent,
  resolveQuotaTone,
} from './usageFormat';

export interface QuotaRemainingBarProps {
  quotas: readonly UsageQuotaItem[];
  subscriptionWindows?: readonly UsageSubscriptionWindowSummary[];
  budgets: readonly UsageBudgetStatus[];
  timezone?: UsageTimeZone;
  onOpenSettings: () => void;
  onConfigureBudget?: (scope: 'global' | UsageProviderId) => void;
  now?: number;
}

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

function QuotaWindowMeter({
  win,
  spendControlReached,
  now,
}: {
  win: UsageQuotaWindowView;
  spendControlReached: boolean | null;
  now: number;
}) {
  const { t } = useT();
  const remaining = resolveQuotaRemainingPercent(win);
  const used =
    win.usedPercent !== null && Number.isFinite(win.usedPercent)
      ? clampPercent(win.usedPercent)
      : remaining !== null
        ? clampPercent(100 - remaining)
        : null;
  const tone = resolveQuotaTone(remaining, spendControlReached);
  const windowLabel = formatWindowLabel(win.windowMinutes);
  const countdown = formatResetCountdown(win.resetsAt, now);

  return (
    <div className="usage-quota-window">
      <div className="usage-quota-window__head">
        <span className="usage-quota-window__label">{t('usage.quota.windowPrimary', { window: windowLabel })}</span>
        <span className="usage-quota-window__value">
          {remaining !== null ? t('usage.quota.remainingPct', { percent: formatWholePercent(remaining) }) : '—'}
        </span>
      </div>
      <div className="usage-meter" role="progressbar" aria-valuenow={remaining ?? 0} aria-valuemin={0} aria-valuemax={100}>
        <div className={meterFillClass(tone)} style={{ width: `${remaining ?? 0}%` }} />
      </div>
      <div className="usage-quota-window__meta">
        <span>{used !== null ? t('usage.quota.usedPct', { percent: formatWholePercent(used) }) : ''}</span>
        <span>{countdown ? t('usage.quota.resetsIn', { countdown }) : t('usage.quota.resetUnknown')}</span>
      </div>
    </div>
  );
}

function NativeQuotaCard({
  quota,
  now,
}: {
  quota: UsageQuotaItem;
  now: number;
}) {
  const { t } = useT();
  const creditsLabel = quota.credits
    ? quota.credits.unlimited
      ? t('usage.quota.creditsUnlimited')
      : quota.credits.balance !== null && Number.isFinite(quota.credits.balance)
        ? t('usage.quota.creditsBalance', {
            balance: formatUsd(quota.credits.balance),
          })
        : quota.credits.hasCredits === false
          ? t('usage.quota.creditsNone')
          : null
    : null;

  return (
    <article
      className="usage-quota-card"
      data-quota-source="native-rate-limit"
      data-quota-provider={quota.provider}
    >
      <div className="usage-quota-card__head">
        <div className="usage-quota-card__title-wrap">
          <span className="usage-quota-card__title">
            <span className={providerBadgeClass(quota.provider)}>
              {providerDisplayName(quota.provider)}
            </span>
            {quota.limitName ? ` · ${quota.limitName}` : ''}
          </span>
          <span className="usage-quota-card__host">{quota.hostName}</span>
        </div>
        <div className="usage-quota-card__badges">
          <span className="canvas-chip canvas-chip--accent">
            {t('usage.quota.sourceNative')}
          </span>
          {quota.planType ? (
            <span className="canvas-chip">
              {t('usage.quota.plan', { plan: quota.planType })}
            </span>
          ) : null}
          {quota.spendControlReached ? (
            <span className="canvas-chip canvas-chip--danger">
              <AlertTriangle size={11} aria-hidden="true" />
              {t('usage.quota.spendControlReached')}
            </span>
          ) : null}
        </div>
      </div>

      <div className="usage-quota-card__windows">
        {quota.primary ? <QuotaWindowMeter win={quota.primary} spendControlReached={quota.spendControlReached} now={now} /> : null}
        {quota.secondary ? <QuotaWindowMeter win={quota.secondary} spendControlReached={quota.spendControlReached} now={now} /> : null}
      </div>

      <div className="usage-quota-card__foot">
        {creditsLabel ? <span>{creditsLabel}</span> : <span />}
        <span>{t('usage.quota.sampledAt', { time: formatRelative(quota.sampledAt) || '—' })}</span>
      </div>
    </article>
  );
}

function SubscriptionWindowCard({
  item,
  now,
}: {
  item: UsageSubscriptionWindowSummary;
  now: number;
}) {
  const { t } = useT();
  const sourceLabel =
    item.detectionSource === 'rollout-rate-limits'
      ? t('usage.quota.sourceRollout')
      : item.detectionSource === 'local-cache'
        ? t('usage.quota.sourceLocalCache')
        : t('usage.quota.sourceLocalWindow');
  return (
    <article
      className="usage-quota-card usage-quota-card--subscription"
      data-quota-source="subscription-window"
      data-quota-provider={item.provider}
    >
      <div className="usage-quota-card__head">
        <span className={providerBadgeClass(item.provider)}>
          {providerDisplayName(item.provider)}
        </span>
        <div className="usage-quota-card__badges">
          <span className="canvas-chip canvas-chip--accent">{sourceLabel}</span>
          {item.planType ? (
            <span className="canvas-chip">{t('usage.quota.plan', { plan: item.planType })}</span>
          ) : null}
        </div>
      </div>
      {item.primary || item.secondary ? (
        <div className="usage-quota-card__windows">
          {item.primary ? <QuotaWindowMeter win={item.primary} spendControlReached={null} now={now} /> : null}
          {item.secondary ? <QuotaWindowMeter win={item.secondary} spendControlReached={null} now={now} /> : null}
        </div>
      ) : (
        <div className="usage-sub-window-stats">
          <span>{t('usage.quota.window5hSummary', { tokens: formatTokensCompact(item.tokens5h), sessions: item.sessions5h })}</span>
          <span>{t('usage.quota.window7dSummary', { tokens: formatTokensCompact(item.tokens7d), sessions: item.sessions7d })}</span>
        </div>
      )}
    </article>
  );
}

function BudgetStatusCard({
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

/**
 * ADR 0028 §4.2: Top Quota Remaining strip combining native provider rate-limit
 * snapshots (source: 'native-rate-limit') and monthly user budgets (source: 'user-budget').
 */
export function QuotaRemainingBar({
  quotas,
  subscriptionWindows = [],
  budgets,
  timezone,
  onOpenSettings,
  onConfigureBudget,
  now = Date.now(),
}: QuotaRemainingBarProps) {
  const { t } = useT();
  const openBudgetFor = (scope: 'global' | UsageProviderId) => {
    if (onConfigureBudget) onConfigureBudget(scope);
    else onOpenSettings();
  };
  const coveredProviders = new Set(quotas.map((q) => q.provider));
  const extraSubscriptions = subscriptionWindows.filter((item) => !coveredProviders.has(item.provider));
  const hasSubscriptions = quotas.length > 0 || extraSubscriptions.length > 0;
  const hasAny = hasSubscriptions || budgets.length > 0;

  return (
    <section
      className="canvas-card usage-quota-bar"
      aria-label={t('usage.quota.title')}
      data-testid="usage-quota-bar"
    >
      <header className="canvas-card__head">
        <div className="canvas-card__title-group">
          <Gauge size={14} aria-hidden="true" />
          <h2 className="canvas-card__title">{t('usage.quota.title')}</h2>
        </div>
        <div className="canvas-card__actions">
          <span className="canvas-note">{t('usage.quota.subtitle')}</span>
          <button
            type="button"
            className="button button--small button--ghost"
            data-testid="usage-configure-budget-btn"
            onClick={() => openBudgetFor('global')}
          >
            <Settings2 size={12} aria-hidden="true" />
            <span>{t('usage.quota.configureCta')}</span>
          </button>
        </div>
      </header>

      {!hasAny ? (
        <div className="usage-quota-empty">
          <ShieldCheck size={14} aria-hidden="true" />
          <span>{t('usage.quota.empty')}</span>
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={() => openBudgetFor('global')}
          >
            <Settings2 size={12} aria-hidden="true" />
            <span>{t('usage.quota.configureCta')}</span>
          </button>
        </div>
      ) : (
        <div className="usage-quota-sections">
          {hasSubscriptions ? (
            <div className="usage-quota-section" data-testid="usage-subscription-quotas">
              <div className="usage-quota-section__label">{t('usage.quota.sectionSubscriptions')}</div>
              <div className="usage-quota-grid">
                {quotas.map((quota) => (
                  <NativeQuotaCard key={`${quota.hostId}:${quota.provider}:${quota.limitId}`} quota={quota} now={now} />
                ))}
                {extraSubscriptions.map((sub) => (
                  <SubscriptionWindowCard key={`sub:${sub.provider}`} item={sub} now={now} />
                ))}
              </div>
            </div>
          ) : null}
          {budgets.length > 0 ? (
            <div className="usage-quota-section" data-testid="usage-budget-cards">
              <div className="usage-quota-section__label">{t('usage.quota.sectionBudgets')}</div>
              <div className="usage-quota-grid">
                {budgets.map((budget) => (
                  <BudgetStatusCard
                    key={`${budget.scope}:${budget.month || budget.monthUtc}`}
                    budget={budget}
                    timezone={timezone}
                    onConfigure={() => openBudgetFor(budget.scope)}
                  />
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
