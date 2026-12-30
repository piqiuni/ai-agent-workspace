import * as React from 'react';
import { memo } from 'react';
import type { AcpUsage, ProviderId } from '../lib/api';
import { resolveContextCapacity } from '../lib/cliModelCatalog';
import { formatCompactTokens } from '../lib/sessionUsage';
import { useT } from '../i18n/store';

export interface ComposerContextIndicatorProps {
  usage?: Pick<AcpUsage, 'used' | 'size' | 'autoCompactWindow'> | null;
  model?: string | null;
  provider?: ProviderId | null;
  telemetryUnavailable?: boolean;
  className?: string;
}

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * Compact 14x14 used-context ring + tabular `% · usedK`
 * displayed immediately left of the Send button across Draft, Active, Popout,
 * and Split composers.
 */
export const ComposerContextIndicator = memo(function ComposerContextIndicator({
  usage,
  model,
  provider,
  telemetryUnavailable = false,
  className,
}: ComposerContextIndicatorProps) {
  const { t } = useT();
  const unavailable = telemetryUnavailable && !usage;
  const capacity = resolveContextCapacity(usage, model, provider);
  const availableText = formatCompactTokens(capacity.available) ?? '0';
  const totalText = formatCompactTokens(capacity.size) ?? '0';
  const usedText = formatCompactTokens(capacity.used) ?? '0';
  const dashOffset = unavailable
    ? RING_CIRCUMFERENCE
    : RING_CIRCUMFERENCE * (1 - capacity.usedPct / 100);

  const tooltip = unavailable
    ? t('composer.context.unavailableTooltip')
    : t('composer.context.tooltip', {
        used: capacity.used.toLocaleString(),
        total: capacity.size.toLocaleString(),
        available: capacity.available.toLocaleString(),
        percent: capacity.usedPct,
      });
  const ariaLabel = unavailable
    ? t('composer.context.unavailableAria')
    : t('composer.context.aria', {
        percent: capacity.usedPct,
        used: usedText,
        total: totalText,
        available: availableText,
      });

  const classes = [
    'composer-context-indicator',
    unavailable ? 'is-unavailable' : capacity.tone !== 'normal' ? `is-${capacity.tone}` : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span
      className={classes}
      role="status"
      title={tooltip}
      aria-label={ariaLabel}
      data-testid="composer-context-indicator"
      data-context-tone={unavailable ? 'unavailable' : capacity.tone}
      data-context-unavailable={unavailable ? 'true' : undefined}
      data-context-used-pct={unavailable ? undefined : capacity.usedPct}
      data-context-used={unavailable ? undefined : usedText}
      data-context-size={unavailable ? undefined : totalText}
    >
      <svg
        className="composer-context-indicator__ring"
        width="14"
        height="14"
        viewBox="0 0 14 14"
        aria-hidden="true"
      >
        <circle
          className="composer-context-indicator__track"
          cx="7"
          cy="7"
          r={RING_RADIUS}
          fill="none"
          strokeWidth="1.75"
        />
        <circle
          className="composer-context-indicator__fill"
          cx="7"
          cy="7"
          r={RING_RADIUS}
          fill="none"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE.toFixed(2)}
          strokeDashoffset={dashOffset.toFixed(2)}
          transform="rotate(-90 7 7)"
        />
      </svg>
      <span className="composer-context-indicator__label">
        {unavailable ? '—' : `${capacity.usedPct}% · ${usedText}`}
      </span>
    </span>
  );
});
