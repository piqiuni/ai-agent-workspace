import { memo } from 'react';
import type { AcpUsage } from '../lib/api';
import {
  computeContextRatio,
  formatCacheHitRate,
  formatCompactTokens,
  formatOutputSpeed,
  formatTurnDuration,
  resolveLatestOutputMetrics,
  usageTone,
  type LiveSessionSpeedSample,
} from '../lib/sessionUsage';
import type { TurnView } from '../lib/transcriptStore';
import { useT } from '../i18n/store';

export const SessionUsageMetrics = memo(function SessionUsageMetrics({
  usage,
  turns,
  liveSpeed,
  running = false,
}: {
  usage: AcpUsage | null;
  turns?: readonly TurnView[];
  liveSpeed?: LiveSessionSpeedSample | null;
  running?: boolean;
}) {
  const { t } = useT();
  const tone = usage ? usageTone(usage.used) : null;
  const ratio = usage ? computeContextRatio(usage.used, usage.size) : null;
  const output = resolveLatestOutputMetrics({ usage, turns, liveSpeed, running });
  const cacheHitText = formatCacheHitRate(output.cacheHitRate);
  const speedText = formatOutputSpeed(output.tokensPerSecond);
  const durationText = formatTurnDuration(output.durationMs);
  const compactOutput = formatCompactTokens(output.outputTokens);
  const hasSecondaryInfo =
    compactOutput !== null ||
    cacheHitText !== null ||
    speedText !== null ||
    durationText !== null;

  const compactUsed = usage ? formatCompactTokens(usage.used) : null;
  const compactSize = usage ? formatCompactTokens(usage.size) : null;
  const exactContextTitle = usage
    ? `${t('console.acp.context')} ${
        usage.used !== null ? usage.used.toLocaleString() : t('console.acp.unknown')
      }${usage.size !== null ? ` / ${usage.size.toLocaleString()}` : ''}`
    : undefined;

  return (
    <>
      {usage ? (
        <span className="acp-usage__primary" data-usage-primary="true">
          {ratio !== null ? (
            <span
              className="acp-usage__bar"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={ratio}
              aria-label={t('console.acp.contextPercent', { percent: ratio })}
              title={t('console.acp.contextPercent', { percent: ratio })}
            >
              <span
                className={`acp-usage__bar-fill${tone ? ` acp-usage__bar-fill--${tone}` : ''}`}
                style={{ width: `${ratio}%` }}
              />
            </span>
          ) : null}
          <span
            className={`acp-usage__metric acp-usage__context${tone ? ` acp-usage__context--${tone}` : ''}`}
            title={exactContextTitle}
          >
            {t('console.acp.context')}
            {' '}
            {compactUsed ?? t('console.acp.unknown')}
            {compactSize !== null ? ` / ${compactSize}` : ''}
          </span>
          <span className="acp-usage__metric acp-usage__steps">
            {t('console.acp.steps', { count: usage.steps })}
          </span>
        </span>
      ) : null}

      {hasSecondaryInfo ? (
        <span className="acp-usage__output acp-usage__secondary" data-usage-output="true">
          {compactOutput !== null ? (
            <span
              className="acp-usage__subitem acp-usage__output-tokens"
              data-usage-output-tokens={output.outputTokens ?? undefined}
            >
              {t('console.acp.recentOutput', { tokens: compactOutput })}
            </span>
          ) : null}
          {cacheHitText !== null ? (
            <span
              className="acp-usage__subitem acp-usage__cache-rate"
              data-usage-cache-rate={cacheHitText}
            >
              {t('console.acp.cacheHitRate', { rate: cacheHitText })}
            </span>
          ) : null}
          {speedText !== null ? (
            <span
              className={`acp-usage__subitem acp-usage__speed${running ? ' is-live' : ''}`}
              data-usage-tps={speedText}
            >
              {t('console.acp.speed', { tps: speedText })}
            </span>
          ) : null}
          {durationText !== null ? (
            <span
              className="acp-usage__subitem acp-usage__duration"
              data-usage-duration={durationText}
            >
              {durationText}
            </span>
          ) : null}
        </span>
      ) : null}
    </>
  );
});
