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
import { AgyUnifiedQuotaCard, isAgyGroupedQuota } from './AgyQuotaCard';
import { BudgetStatusCard } from './QuotaBudgetCard';
import {
  clampPercent,
  formatQuotaClockTime,
  formatResetCountdown,
  formatTokensCompact,
  formatUsd,
  formatWholePercent,
  formatWindowLabel,
  providerBadgeClass,
  providerDisplayName,
  resolveQuotaRemainingPercent,
  resolveQuotaTone,
} from './usageFormat';

export interface QuotaRemainingBarProps {
  quotas: readonly UsageQuotaItem[];
  subscriptionWindows?: readonly UsageSubscriptionWindowSummary[];
  budgets: readonly UsageBudgetStatus[];
  timezone?: UsageTimeZone;
  activeAgyEmail?: string | null;
  onManageAccounts?: () => void;
  onOpenSettings: () => void;
  onConfigureBudget?: (scope: 'global' | UsageProviderId) => void;
  now?: number;
}

function meterFillClass(tone: 'ok' | 'warn' | 'danger' | 'neutral'): string {
  if (tone === 'danger') return 'usage-meter__fill usage-meter__fill--danger';
  if (tone === 'warn') return 'usage-meter__fill usage-meter__fill--warn';
  return 'usage-meter__fill';
}

function QuotaWindowMeter({
  win,
  spendControlReached,
  timezone,
  now,
}: {
  win: UsageQuotaWindowView;
  spendControlReached: boolean | null;
  timezone?: UsageTimeZone;
  now: number;
}) {
  const { locale, t } = useT();
  const remaining = resolveQuotaRemainingPercent(win);
  const used =
    win.usedPercent !== null && Number.isFinite(win.usedPercent)
      ? clampPercent(win.usedPercent)
      : remaining !== null
        ? clampPercent(100 - remaining)
        : null;
  const tone = resolveQuotaTone(remaining, spendControlReached);
  const windowLabel = formatWindowLabel(win.windowMinutes);
  const isResetting = Boolean(win.isResetting || (win.resetsAt !== null && win.resetsAt <= now));
  const countdown = !isResetting ? formatResetCountdown(win.resetsAt, now) : '';
  const showExhausted =
    !isResetting &&
    win.projectedExhaustedAt !== null &&
    win.projectedExhaustedAt !== undefined &&
    (win.resetsAt === null || win.projectedExhaustedAt < win.resetsAt);
  const exhaustedClock = showExhausted
    ? formatQuotaClockTime(win.projectedExhaustedAt, locale, timezone?.offsetMinutes)
    : '';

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
        <span>
          {isResetting
            ? t('usage.quota.agyResettingNow')
            : countdown
              ? t('usage.quota.resetsIn', { countdown })
              : t('usage.quota.resetUnknown')}
          {showExhausted && exhaustedClock ? ` · ${t('usage.quota.agyExhaustedAt', { clock: exhaustedClock })}` : ''}
        </span>
      </div>
    </div>
  );
}

function NativeQuotaCard({
  quota,
  timezone,
  now,
}: {
  quota: UsageQuotaItem;
  timezone?: UsageTimeZone;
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
  const hasWindows = Boolean(quota.primary || quota.secondary);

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

      {hasWindows ? (
        <div className="usage-quota-card__windows">
          {quota.primary ? (
            <QuotaWindowMeter
              win={quota.primary}
              spendControlReached={quota.spendControlReached}
              timezone={timezone}
              now={now}
            />
          ) : null}
          {quota.secondary ? (
            <QuotaWindowMeter
              win={quota.secondary}
              spendControlReached={quota.spendControlReached}
              timezone={timezone}
              now={now}
            />
          ) : null}
        </div>
      ) : quota.provider === 'codex' ? (
        <p className="usage-quota-direct-note" data-testid="codex-api-key-quota-note">
          {t('usage.quota.codexApiKeyDirect')}
        </p>
      ) : null}

      <div className="usage-quota-card__foot">
        {creditsLabel ? <span>{creditsLabel}</span> : <span />}
        <span>{t('usage.quota.sampledAt', { time: formatRelative(quota.sampledAt) || '—' })}</span>
      </div>
    </article>
  );
}

function SubscriptionWindowCard({
  item,
  timezone,
  now,
}: {
  item: UsageSubscriptionWindowSummary;
  timezone?: UsageTimeZone;
  now: number;
}) {
  const { t } = useT();
  const sourceLabel =
    item.detectionSource === 'rollout-rate-limits'
      ? t('usage.quota.sourceRollout')
      : item.detectionSource === 'local-cache'
        ? t('usage.quota.sourceLocalCache')
        : t('usage.quota.sourceLocalWindow');
  const showCodexDirectNotice =
    item.provider === 'codex' &&
    !item.primary &&
    !item.secondary &&
    (item.noQuotaReason === 'api-key-direct' || item.detectionSource === 'local-window');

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
          {item.primary ? (
            <QuotaWindowMeter win={item.primary} spendControlReached={null} timezone={timezone} now={now} />
          ) : null}
          {item.secondary ? (
            <QuotaWindowMeter win={item.secondary} spendControlReached={null} timezone={timezone} now={now} />
          ) : null}
        </div>
      ) : (
        <>
          {showCodexDirectNotice ? (
            <p className="usage-quota-direct-note" data-testid="codex-api-key-quota-note">
              {t('usage.quota.codexApiKeyDirect')}
            </p>
          ) : null}
          <div className="usage-sub-window-stats">
            <span>{t('usage.quota.window5hSummary', { tokens: formatTokensCompact(item.tokens5h), sessions: item.sessions5h })}</span>
            <span>{t('usage.quota.window7dSummary', { tokens: formatTokensCompact(item.tokens7d), sessions: item.sessions7d })}</span>
          </div>
        </>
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
  activeAgyEmail = null,
  onManageAccounts,
  onOpenSettings,
  onConfigureBudget,
  now = Date.now(),
}: QuotaRemainingBarProps) {
  const { t } = useT();
  const openBudgetFor = (scope: 'global' | UsageProviderId) => {
    if (onConfigureBudget) onConfigureBudget(scope);
    else onOpenSettings();
  };
  const agyByHost = new Map<string, UsageQuotaItem[]>();
  const standaloneQuotas: UsageQuotaItem[] = [];
  for (const quota of quotas) {
    if (isAgyGroupedQuota(quota)) {
      const list = agyByHost.get(quota.hostId);
      if (list) list.push(quota);
      else agyByHost.set(quota.hostId, [quota]);
    } else {
      standaloneQuotas.push(quota);
    }
  }
  const agyHostGroups = Array.from(agyByHost.entries());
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
                {agyHostGroups.map(([hostId, groupList]) => (
                  <AgyUnifiedQuotaCard
                    key={`agy-unified:${hostId}`}
                    quotas={groupList}
                    timezone={timezone}
                    now={now}
                    activeAccountEmail={activeAgyEmail}
                    onManageAccounts={onManageAccounts}
                  />
                ))}
                {standaloneQuotas.map((quota) => (
                  <NativeQuotaCard
                    key={`${quota.hostId}:${quota.provider}:${quota.limitId}`}
                    quota={quota}
                    timezone={timezone}
                    now={now}
                  />
                ))}
                {extraSubscriptions.map((sub) => (
                  <SubscriptionWindowCard
                    key={`sub:${sub.provider}`}
                    item={sub}
                    timezone={timezone}
                    now={now}
                  />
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
