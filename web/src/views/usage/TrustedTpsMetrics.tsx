import { Info } from 'lucide-react';
import type {
  UsageTpsMetric,
  UsageTrustedTpsMetrics,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import { formatSpeedTps } from '../../lib/usageSpeedPrefs';

interface MetricDefinition {
  key: 'provider' | 'display' | 'endToEnd';
  labelKey: MessageKey;
  hintKey: MessageKey;
}

const DEFINITIONS: readonly MetricDefinition[] = [
  {
    key: 'provider',
    labelKey: 'usage.speed.providerTpsLabel',
    hintKey: 'usage.speed.providerTpsHint',
  },
  {
    key: 'display',
    labelKey: 'usage.speed.displayTpsLabel',
    hintKey: 'usage.speed.displayTpsHint',
  },
  {
    key: 'endToEnd',
    labelKey: 'usage.speed.endToEndTpsLabel',
    hintKey: 'usage.speed.endToEndTpsHint',
  },
];

function displayValue(
  metric: UsageTpsMetric | undefined,
  unavailableLabel: string,
): string {
  return !metric || metric.value === null || metric.state === 'unavailable'
    ? unavailableLabel
    : `${formatSpeedTps(metric.value)} tok/s`;
}

export function TrustedTpsRow({
  metrics,
  testId,
}: {
  metrics?: UsageTrustedTpsMetrics | null;
  testId: string;
}) {
  const { t } = useT();
  const unavailableLabel = t('usage.speed.trustedTpsUnavailable');
  const contributing = Math.max(
    metrics?.provider.contributingTurns ?? 0,
    metrics?.display.contributingTurns ?? 0,
    metrics?.endToEnd.contributingTurns ?? 0,
  );
  return (
    <span
      className="agent-speed-row__trusted"
      data-testid={testId}
      title={DEFINITIONS.map((definition) => t(definition.hintKey)).join('\n')}
    >
      {DEFINITIONS.map((definition) => (
        <span key={definition.key} title={t(definition.hintKey)}>
          {t(definition.labelKey)}:{' '}
          {displayValue(metrics?.[definition.key], unavailableLabel)}
          {metrics?.[definition.key]?.state === 'stale'
            ? ` · ${t('usage.speed.trustedTpsStale')}`
            : ''}
        </span>
      ))}
      {metrics?.scope ? (
        <span className="trusted-tps__scope">
          {t(
            metrics.scope === 'terminal'
              ? 'usage.speed.trustedTpsScopeTerminal'
              : 'usage.speed.trustedTpsScopeActive',
          )}
          {' · '}
          {t('usage.speed.trustedTpsTurns')}: {contributing}
        </span>
      ) : null}
    </span>
  );
}

export function TrustedTpsMetrics({
  metrics,
}: {
  metrics?: UsageTrustedTpsMetrics | null;
}) {
  const { t } = useT();
  const unavailableLabel = t('usage.speed.trustedTpsUnavailable');
  const contributing = Math.max(
    metrics?.provider.contributingTurns ?? 0,
    metrics?.display.contributingTurns ?? 0,
    metrics?.endToEnd.contributingTurns ?? 0,
  );
  return (
    <div
      className="trusted-tps"
      role="group"
      aria-label={t('usage.speed.trustedTpsTitle')}
      data-testid="trusted-tps-definitions"
    >
      {DEFINITIONS.map((definition) => {
        const metric = metrics?.[definition.key];
        const state = metric?.state ?? 'unavailable';
        const value = displayValue(metric, unavailableLabel);
        const label = t(definition.labelKey);
        const hint = t(definition.hintKey);
        return (
          <div
            key={definition.key}
            className={`trusted-tps__metric is-${state}`}
            data-testid={`trusted-tps-${definition.key}`}
            data-state={state}
            data-reason={metric?.reason ?? 'missing_metric'}
            title={hint}
            aria-label={`${label}: ${value}. ${hint}`}
          >
            <span className="trusted-tps__label">
              <Info size={11} aria-hidden="true" />
              {label}
            </span>
            <span className="trusted-tps__value">{value}</span>
            {state === 'stale' ? (
              <span className="trusted-tps__state">
                {t('usage.speed.trustedTpsStale')}
              </span>
            ) : null}
          </div>
        );
      })}
      {metrics?.scope ? (
        <div className="trusted-tps__scope" data-testid="trusted-tps-scope">
          {t(
            metrics.scope === 'terminal'
              ? 'usage.speed.trustedTpsScopeTerminal'
              : 'usage.speed.trustedTpsScopeActive',
          )}
          {' · '}
          {t('usage.speed.trustedTpsTurns')}: {contributing}
        </div>
      ) : null}
    </div>
  );
}
