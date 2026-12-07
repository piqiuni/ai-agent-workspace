import { Users } from 'lucide-react';
import type {
  UsageQuotaItem,
  UsageQuotaWindowView,
  UsageTimeZone,
} from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { useT } from '../../i18n/store';
import '../../i18n/usageCatalogs';
import {
  agyGroupShortTitle,
  clampPercent,
  formatQuotaClockTime,
  formatQuotaCountdownLong,
  formatWindowLabel,
  providerBadgeClass,
  resolveQuotaRemainingPercent,
  resolveQuotaTone,
} from './usageFormat';

function agyMeterFillClass(tone: 'ok' | 'warn' | 'danger' | 'neutral'): string {
  if (tone === 'danger') return 'usage-agy-meter__fill usage-agy-meter__fill--danger';
  if (tone === 'warn') return 'usage-agy-meter__fill usage-agy-meter__fill--warn';
  return 'usage-agy-meter__fill';
}

export function isAgyGroupedQuota(quota: UsageQuotaItem): boolean {
  return (
    quota.provider === 'agy' &&
    (quota.detectionSource === 'agy-cli' ||
      quota.limitId.startsWith('agy-') ||
      Boolean(quota.buckets && quota.buckets.length > 0))
  );
}

function resolveAgyBuckets(quota: UsageQuotaItem): UsageQuotaWindowView[] {
  if (quota.buckets && quota.buckets.length > 0) return quota.buckets;
  const list: UsageQuotaWindowView[] = [];
  if (quota.secondary) list.push({ ...quota.secondary, label: quota.secondary.label ?? 'Weekly' });
  if (quota.primary) list.push({ ...quota.primary, label: quota.primary.label ?? '5h' });
  return list;
}

function AgyBucketMeter({
  groupName,
  win,
  timezone,
  now,
}: {
  groupName: string;
  win: UsageQuotaWindowView;
  timezone?: UsageTimeZone;
  now: number;
}) {
  const { locale, t } = useT();
  const remaining = resolveQuotaRemainingPercent(win);
  const used =
    win.usedPercent !== null && Number.isFinite(win.usedPercent)
      ? Math.round(clampPercent(win.usedPercent))
      : remaining !== null
        ? Math.round(clampPercent(100 - remaining))
        : null;
  const tone = resolveQuotaTone(remaining, null);
  const bucketLabel =
    win.label === 'Weekly' || win.windowMinutes === 10080
      ? t('usage.quota.bucketWeekly')
      : win.label === '5h' || win.windowMinutes === 300
        ? t('usage.quota.bucket5h')
        : win.label || formatWindowLabel(win.windowMinutes);
  const isResetting = Boolean(win.isResetting || (win.resetsAt !== null && win.resetsAt <= now));
  const countdown = !isResetting ? formatQuotaCountdownLong(win.resetsAt, now, locale) : '';
  const resetClock =
    !isResetting && win.resetsAt !== null
      ? formatQuotaClockTime(win.resetsAt, locale, timezone?.offsetMinutes)
      : '';
  const showExhausted =
    !isResetting &&
    win.projectedExhaustedAt !== null &&
    win.projectedExhaustedAt !== undefined &&
    (win.resetsAt === null || win.projectedExhaustedAt < win.resetsAt);
  const exhaustedClock = showExhausted
    ? formatQuotaClockTime(win.projectedExhaustedAt, locale, timezone?.offsetMinutes)
    : '';

  return (
    <div className="usage-agy-bucket" data-agy-bucket={win.bucketId ?? bucketLabel}>
      <div className="usage-agy-bucket__head">
        <span className="usage-agy-bucket__title">{`${groupName} · ${bucketLabel}`}</span>
        <span className="usage-agy-bucket__used">
          {used !== null ? t('usage.quota.usedPctLabel', { percent: used }) : '—'}
        </span>
      </div>
      <div
        className="usage-agy-meter"
        role="progressbar"
        aria-valuenow={used ?? 0}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className={agyMeterFillClass(tone)} style={{ width: `${used ?? 0}%` }} />
      </div>
      <div className="usage-agy-bucket__meta">
        {isResetting ? (
          <span className="usage-agy-resetting">{t('usage.quota.agyResettingNow')}</span>
        ) : win.resetsAt !== null ? (
          <span>{t('usage.quota.agyResetsAt', { countdown: countdown || '1m', clock: resetClock })}</span>
        ) : (
          <span>{t('usage.quota.resetUnknown')}</span>
        )}
        {showExhausted && exhaustedClock ? (
          <span className="usage-agy-exhaust-warn">
            {` · ${t('usage.quota.agyExhaustedAt', { clock: exhaustedClock })}`}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Unified Antigravity quota card combining Gemini + Claude/GPT quota groups
 * for a single host inside one structured panel.
 */
export function AgyUnifiedQuotaCard({
  quotas,
  timezone,
  now,
  activeAccountEmail,
  onManageAccounts,
}: {
  quotas: readonly UsageQuotaItem[];
  timezone?: UsageTimeZone;
  now: number;
  activeAccountEmail?: string | null;
  onManageAccounts?: () => void;
}) {
  const { t } = useT();
  const lead = quotas[0];
  if (!lead) return null;

  const latestSample = quotas.reduce(
    (max, item) => (item.sampledAt > max ? item.sampledAt : max),
    lead.sampledAt,
  );
  const planChip = quotas.find((item) => item.planType)?.planType ?? null;

  return (
    <article
      className="usage-quota-card usage-quota-card--agy usage-quota-card--agy-unified"
      data-quota-source="native-rate-limit"
      data-quota-provider="agy"
      data-quota-host-id={lead.hostId}
      data-testid="agy-unified-quota-card"
    >
      <div className="usage-quota-card__head usage-quota-card__head--agy">
        <div className="usage-quota-card__title-row usage-agy-unified__top">
          <span className="usage-quota-card__title">
            <span className={providerBadgeClass('agy')}>Antigravity</span>
            <span className="usage-quota-card__group-name">
              {t('usage.quota.agyUnifiedTitle')}
            </span>
          </span>
          {activeAccountEmail ? (
            <span
              className="canvas-chip usage-agy-account-chip"
              data-testid="agy-active-account-pill"
              title={`${t('usage.quota.activeAccount')}: ${activeAccountEmail}`}
            >
              {activeAccountEmail}
            </span>
          ) : null}
        </div>
        <div className="usage-quota-card__meta-row">
          <span className="usage-quota-card__host" title={lead.hostName}>
            {lead.hostName}
          </span>
          <div className="usage-quota-card__badges">
            {planChip ? <span className="canvas-chip">{planChip}</span> : null}
            <span className="canvas-chip canvas-chip--accent">
              {t('usage.quota.sourceAgyCli')}
            </span>
            {onManageAccounts ? (
              <button
                type="button"
                className="button button--small button--ghost usage-agy-manage-btn"
                data-testid="agy-manage-accounts-btn"
                onClick={onManageAccounts}
              >
                <Users size={11} aria-hidden="true" />
                <span>{t('usage.quota.manageAccounts')}</span>
              </button>
            ) : null}
          </div>
        </div>
      </div>

      <div className="usage-agy-groups">
        {quotas.map((group) => {
          const groupName = agyGroupShortTitle(group);
          const buckets = resolveAgyBuckets(group);
          return (
            <section
              className="usage-agy-group"
              key={`${group.hostId}:${group.limitId}`}
              data-quota-limit-id={group.limitId}
            >
              <div className="usage-agy-group__head">
                <span className="usage-agy-group__name">{groupName}</span>
              </div>
              <div className="usage-agy-buckets">
                {buckets.map((win, idx) => (
                  <AgyBucketMeter
                    key={win.bucketId ?? `${group.limitId}:${win.windowMinutes ?? idx}`}
                    groupName={groupName}
                    win={win}
                    timezone={timezone}
                    now={now}
                  />
                ))}
              </div>
            </section>
          );
        })}
      </div>

      <div className="usage-quota-card__foot">
        <span />
        <span>{t('usage.quota.sampledAt', { time: formatRelative(latestSample) || '—' })}</span>
      </div>
    </article>
  );
}

export function AgyGroupQuotaCard({
  quota,
  timezone,
  now,
}: {
  quota: UsageQuotaItem;
  timezone?: UsageTimeZone;
  now: number;
}) {
  return <AgyUnifiedQuotaCard quotas={[quota]} timezone={timezone} now={now} />;
}
