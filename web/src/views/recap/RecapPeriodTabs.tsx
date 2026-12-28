import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Calendar, ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import {
  useRecapRollupT,
  type RecapRollupMessageKey,
} from '../../i18n/recapRollupCatalogs';
import type {
  RecapViewPeriodKind,
  RollupGapReport,
  RollupMissingStrategy,
} from '../../lib/api/recapRollups';
import { isValidPeriodKeyForKind, periodKeyForDate, shiftPeriodKey, todayDateKeyUtc } from './rollupPeriodUtils';

const PERIOD_KINDS: readonly RecapViewPeriodKind[] = ['daily', 'weekly', 'monthly', 'yearly'];

function tabLabelKey(kind: RecapViewPeriodKind): RecapRollupMessageKey {
  if (kind === 'weekly') return 'recap.rollup.tabWeekly';
  if (kind === 'monthly') return 'recap.rollup.tabMonthly';
  if (kind === 'yearly') return 'recap.rollup.tabYearly';
  return 'recap.rollup.tabDaily';
}

function childKindLabelKey(kind: RollupGapReport['childKind']): RecapRollupMessageKey {
  if (kind === 'weekly') return 'recap.rollup.childWeekly';
  if (kind === 'monthly') return 'recap.rollup.childMonthly';
  return 'recap.rollup.childDaily';
}

function inputAriaKey(kind: RecapViewPeriodKind): RecapRollupMessageKey {
  if (kind === 'weekly') return 'recap.rollup.inputAriaWeekly';
  if (kind === 'monthly') return 'recap.rollup.inputAriaMonthly';
  if (kind === 'yearly') return 'recap.rollup.inputAriaYearly';
  return 'recap.rollup.inputAriaDaily';
}

export interface RecapPeriodTabsProps {
  activeKind: RecapViewPeriodKind;
  selectedKey: string;
  onSelectKind: (kind: RecapViewPeriodKind) => void;
  onSelectKey: (key: string) => void;
  gapReport?: RollupGapReport | null;
  generating?: boolean;
  onGenerateWithStrategy?: (strategy: RollupMissingStrategy) => void | Promise<void>;
  backfillNotice?: string | null;
}

export function RecapPeriodTabsView({
  activeKind,
  selectedKey,
  onSelectKind,
  onSelectKey,
  gapReport = null,
  generating = false,
  onGenerateWithStrategy,
  backfillNotice = null,
  t,
}: RecapPeriodTabsProps & {
  t: (key: RecapRollupMessageKey, vars?: Record<string, string | number>) => string;
}) {
  const [draftInput, setDraftInput] = useState(selectedKey);
  const dailyInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    setDraftInput(selectedKey);
  }, [selectedKey, activeKind]);

  const showGapBanner =
    activeKind !== 'daily' &&
    gapReport !== null &&
    gapReport.periodKind === activeKind &&
    gapReport.periodKey === selectedKey &&
    (gapReport.elapsedMissingChildren.length > 0 || gapReport.futureChildren.length > 0);

  const handleInputChange = (raw: string) => {
    setDraftInput(raw);
    const trimmed = raw.trim();
    if (trimmed && isValidPeriodKeyForKind(activeKind, trimmed)) {
      onSelectKey(trimmed);
    }
  };

  const handleInputBlur = () => {
    const trimmed = draftInput.trim();
    if (!trimmed || !isValidPeriodKeyForKind(activeKind, trimmed)) {
      setDraftInput(selectedKey);
    }
  };

  return (
    <div className="recap-period-container" data-recap-period-bar="true">
      <div className="recap-period-bar">
        <div
          className="recap-period-tabs"
          role="tablist"
          aria-label={t('recap.rollup.tabsAria')}
        >
          {PERIOD_KINDS.map((kind) => {
            const active = kind === activeKind;
            return (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={active}
                className={`recap-period-tab${active ? ' recap-period-tab--active' : ''}`}
                data-recap-period-tab={kind}
                onClick={() => onSelectKind(kind)}
              >
                {t(tabLabelKey(kind))}
              </button>
            );
          })}
        </div>

        <div className="recap-period-nav">
          <button
            type="button"
            className="recap-btn"
            data-recap-period-prev="true"
            aria-label={t('recap.rollup.prevPeriod')}
            onClick={() => onSelectKey(shiftPeriodKey(activeKind, selectedKey, -1))}
          >
            <ChevronLeft size={14} aria-hidden="true" />
          </button>

          {activeKind === 'yearly' ? (
            <input
              type="number"
              min={1900}
              max={9999}
              className="recap-scope-input recap-period-input"
              data-recap-period-input="yearly"
              aria-label={t(inputAriaKey(activeKind))}
              value={draftInput}
              onChange={(e) => handleInputChange(e.target.value)}
              onBlur={handleInputBlur}
            />
          ) : activeKind === 'daily' ? (
            <div
              className="recap-scope-input recap-period-input recap-period-date-wrap"
              onClick={(event) => {
                const input = dailyInputRef.current;
                if (!input || event.target === input) return;
                if (typeof input.showPicker === 'function') {
                  try {
                    input.showPicker();
                  } catch {
                    input.focus();
                  }
                } else {
                  input.focus();
                }
              }}
            >
              <span className="recap-period-date-value" data-recap-period-display="daily">
                {selectedKey}
              </span>
              <Calendar size={13} aria-hidden="true" />
              <input
                ref={dailyInputRef}
                type="date"
                className="recap-period-date-native"
                data-recap-period-input="daily"
                aria-label={t(inputAriaKey(activeKind))}
                value={draftInput}
                onChange={(e) => handleInputChange(e.target.value)}
                onBlur={handleInputBlur}
              />
            </div>
          ) : (
            <input
              type={activeKind === 'weekly' ? 'week' : 'month'}
              className="recap-scope-input recap-period-input"
              data-recap-period-input={activeKind}
              aria-label={t(inputAriaKey(activeKind))}
              value={draftInput}
              onChange={(e) => handleInputChange(e.target.value)}
              onBlur={handleInputBlur}
            />
          )}

          <button
            type="button"
            className="recap-btn"
            data-recap-period-next="true"
            disabled={selectedKey >= periodKeyForDate(activeKind, todayDateKeyUtc())}
            aria-label={t('recap.rollup.nextPeriod')}
            onClick={() => onSelectKey(shiftPeriodKey(activeKind, selectedKey, 1))}
          >
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      {showGapBanner && gapReport ? (
        <div
          className="recap-banner recap-banner--warn recap-gap-banner"
          role="status"
          data-recap-gap-banner="true"
          data-recap-gap-missing={gapReport.elapsedMissingChildren.join(',')}
          data-recap-gap-future={gapReport.futureChildren.join(',')}
        >
          <div className="recap-backfill-copy">
            <strong className="recap-meta-row">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                {gapReport.elapsedMissingChildren.length > 0
                  ? t('recap.rollup.gapTitle', {
                      count: gapReport.elapsedMissingChildren.length,
                      childKind: t(childKindLabelKey(gapReport.childKind)),
                      keys: gapReport.elapsedMissingChildren.join(', '),
                    })
                  : t('recap.rollup.gapFutureOnlyTitle', {
                      count: gapReport.futureChildren.length,
                      childKind: t(childKindLabelKey(gapReport.childKind)),
                      keys: gapReport.futureChildren.join(', '),
                    })}
              </span>
            </strong>
            {gapReport.elapsedMissingChildren.length > 0 ? (
              <span className="recap-scope-muted">{t('recap.rollup.gapDetail')}</span>
            ) : null}
            {gapReport.elapsedMissingChildren.length > 0 && gapReport.futureChildren.length > 0 ? (
              <span className="recap-scope-muted">
                {t('recap.rollup.gapFutureNote', {
                  count: gapReport.futureChildren.length,
                  childKind: t(childKindLabelKey(gapReport.childKind)),
                  keys: gapReport.futureChildren.join(', '),
                })}
              </span>
            ) : null}
          </div>
          {gapReport.elapsedMissingChildren.length > 0 && onGenerateWithStrategy ? (
            <div className="recap-gap-actions">
              <button
                type="button"
                className="recap-btn recap-btn--primary"
                data-recap-gap-backfill-btn="true"
                disabled={generating}
                onClick={() => void onGenerateWithStrategy('backfill_first')}
              >
                <RefreshCw size={14} aria-hidden="true" />
                <span>{generating ? t('recap.rollup.gapRunning') : t('recap.rollup.gapBackfillFirst')}</span>
              </button>
              <button
                type="button"
                className="recap-btn"
                data-recap-gap-disclose-btn="true"
                disabled={generating}
                onClick={() => void onGenerateWithStrategy('disclose_gaps')}
              >
                <span>{generating ? t('recap.rollup.gapRunning') : t('recap.rollup.gapDiscloseProceed')}</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {backfillNotice ? (
        <div className="recap-banner" data-recap-gap-notice="true">
          {backfillNotice}
        </div>
      ) : null}
    </div>
  );
}

export function RecapPeriodTabs(props: RecapPeriodTabsProps) {
  const { t } = useRecapRollupT();
  return RecapPeriodTabsView({ ...props, t });
}
