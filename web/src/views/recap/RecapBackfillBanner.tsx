import { RefreshCw } from 'lucide-react';
import {
  useRecapScheduleT,
  type RecapScheduleMessageKey,
} from '../../i18n/recapScheduleCatalogs';
import type { BackfillCandidate } from '../../lib/api/recapSchedule';

export interface RecapBackfillBannerProps {
  candidates: BackfillCandidate[];
  selectedDateKey?: string;
  backfillingKey?: string | null;
  statusMessage?: string | null;
  errorMessage?: string | null;
  onBackfill: (candidate: BackfillCandidate) => void | Promise<void>;
}

export function RecapBackfillBannerView({
  candidates,
  selectedDateKey,
  backfillingKey = null,
  statusMessage = null,
  errorMessage = null,
  onBackfill,
  t,
}: RecapBackfillBannerProps & {
  t: (key: RecapScheduleMessageKey, vars?: Record<string, string | number>) => string;
}) {
  const primary =
    (selectedDateKey
      ? candidates.find((item) => item.periodKey === selectedDateKey)
      : undefined) ?? candidates[0];

  if (!primary && !statusMessage && !errorMessage) return null;

  const isRunning =
    primary !== undefined && backfillingKey === `${primary.periodKind}:${primary.periodKey}`;
  const recoveredNames = primary?.recoveredHosts.map((h) => h.hostName).join(', ') ?? '';
  const remainingOffline = primary
    ? Math.max(0, primary.missingHosts.length - primary.recoveredHosts.length)
    : 0;
  const extraCount = Math.max(0, candidates.length - 1);

  return (
    <div className="recap-backfill-stack">
      {primary ? (
        <div
          className="recap-banner recap-banner--warn recap-backfill-banner"
          role="status"
          data-recap-backfill-banner="true"
          data-recap-backfill-period={primary.periodKey}
        >
          <div className="recap-backfill-copy">
            <strong>
              {t('recap.backfill.title', {
                period: primary.periodKey,
                hosts: recoveredNames,
              })}
            </strong>
            <span className="recap-scope-muted">{t('recap.backfill.detail')}</span>
            {remainingOffline > 0 ? (
              <span className="recap-scope-muted">
                {t('recap.backfill.stillMissing', { count: remainingOffline })}
              </span>
            ) : null}
            {extraCount > 0 ? (
              <span className="recap-scope-muted">
                {t('recap.backfill.moreCount', { count: extraCount })}
              </span>
            ) : null}
          </div>
          <div className="recap-backfill-actions">
            <button
              type="button"
              className="recap-btn recap-btn--primary"
              data-recap-backfill-btn="true"
              disabled={isRunning}
              onClick={() => void onBackfill(primary)}
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>{isRunning ? t('recap.backfill.running') : t('recap.backfill.action')}</span>
            </button>
          </div>
        </div>
      ) : null}
      {statusMessage ? (
        <div className="recap-banner" data-recap-backfill-status="true">
          {statusMessage}
        </div>
      ) : null}
      {errorMessage ? (
        <div className="recap-banner recap-banner--error" role="alert" data-recap-backfill-error="true">
          {errorMessage}
        </div>
      ) : null}
    </div>
  );
}

export function RecapBackfillBanner(props: RecapBackfillBannerProps) {
  const { t } = useRecapScheduleT();
  return RecapBackfillBannerView({ ...props, t });
}
