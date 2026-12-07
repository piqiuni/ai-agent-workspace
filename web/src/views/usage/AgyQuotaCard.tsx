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

export function AgyGroupQuotaCard({
  quota,
  timezone,
  now,
}: {
  quota: UsageQuotaItem;
  timezone?: UsageTimeZone;
  now: number;
}) {
  const { t } = useT();
  const groupName = agyGroupShortTitle(quota);
  const buckets = resolveAgyBuckets(quota);

  return (
    <article
      className="usage-quota-card usage-quota-card--agy"
      data-quota-source="native-rate-limit"
      data-quota-provider="agy"
      data-quota-limit-id={quota.limitId}
    >
      <div className="usage-quota-card__head usage-quota-card__head--agy">
        <div className="usage-quota-card__title-row">
          <span className="usage-quota-card__title">
            <span className={providerBadgeClass('agy')}>Antigravity</span>
            <span className="usage-quota-card__group-name">{groupName}</span>
          </span>
        </div>
        <div className="usage-quota-card__meta-row">
          <span className="usage-quota-card__host" title={quota.hostName}>
            {quota.hostName}
          </span>
          <div className="usage-quota-card__badges">
            <span className="canvas-chip canvas-chip--accent">
              {t('usage.quota.sourceAgyCli')}
            </span>
          </div>
        </div>
      </div>

      <div className="usage-agy-buckets">
        {buckets.map((win, idx) => (
          <AgyBucketMeter
            key={win.bucketId ?? `${quota.limitId}:${win.windowMinutes ?? idx}`}
            groupName={groupName}
            win={win}
            timezone={timezone}
            now={now}
          />
        ))}
      </div>

      <div className="usage-quota-card__foot">
        <span />
        <span>{t('usage.quota.sampledAt', { time: formatRelative(quota.sampledAt) || '—' })}</span>
      </div>
    </article>
  );
}
