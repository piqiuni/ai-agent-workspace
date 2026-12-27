import * as React from 'react';
import { memo } from 'react';
import type { AcpUsage, ProviderId } from '../lib/api';
import { resolveContextCapacity } from '../lib/cliModelCatalog';
import { formatCompactTokens } from '../lib/sessionUsage';
import { useT } from '../i18n/store';

export interface ComposerContextIndicatorProps {
  usage?: Pick<AcpUsage, 'used' | 'size'> | null;
  model?: string | null;
  provider?: ProviderId | null;
  className?: string;
}

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * Compact 14x14 remaining-context-capacity ring + tabular `% · remainingK`
 * displayed immediately left of the Send button across Draft, Active, Popout,
 * and Split composers.
 */
export const ComposerContextIndicator = memo(function ComposerContextIndicator({
  usage,
  model,
  provider,
  className,
}: ComposerContextIndicatorProps) {
  const { t } = useT();
  const capacity = resolveContextCapacity(usage, model, provider);
  const availableText = formatCompactTokens(capacity.available) ?? '0';
  const totalText = formatCompactTokens(capacity.size) ?? '0';
  const usedText = formatCompactTokens(capacity.used) ?? '0';
  const dashOffset = RING_CIRCUMFERENCE * (1 - capacity.availablePct / 100);

  const tooltip = t('composer.context.tooltip', {
    available: capacity.available.toLocaleString(),
    total: capacity.size.toLocaleString(),
    used: capacity.used.toLocaleString(),
    percent: capacity.availablePct,
  });
  const ariaLabel = t('composer.context.aria', {
    percent: capacity.availablePct,
    available: availableText,
    total: totalText,
  });

  const classes = [
    'composer-context-indicator',
    capacity.tone !== 'normal' ? `is-${capacity.tone}` : '',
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
      data-context-tone={capacity.tone}
      data-context-available-pct={capacity.availablePct}
      data-context-used={usedText}
      data-context-size={totalText}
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
        {capacity.availablePct}% · {availableText}
      </span>
    </span>
  );
});
