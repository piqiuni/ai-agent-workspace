import type { AcpUsage } from '../lib/api';
import {
  formatOutputSpeed,
  formatTurnDuration,
  resolveLatestOutputMetrics,
  usageTone,
  type LiveSessionSpeedSample,
} from '../lib/sessionUsage';
import type { TurnView } from '../lib/transcriptStore';
import { useT } from '../i18n/store';

export function SessionUsageMetrics({
  usage,
  turns,
  liveSpeed,
  running = false,
}: {
  usage: AcpUsage;
  turns?: readonly TurnView[];
  liveSpeed?: LiveSessionSpeedSample | null;
  running?: boolean;
}) {
  const { t } = useT();
  const tone = usageTone(usage.used);
  const output = resolveLatestOutputMetrics({ usage, turns, liveSpeed, running });
  const speedText = formatOutputSpeed(output.tokensPerSecond);
  const durationText = formatTurnDuration(output.durationMs);
  const hasOutputInfo =
    output.outputTokens !== null || speedText !== null || durationText !== null;

  return (
    <>
      <span
        className={`acp-usage__metric acp-usage__context${tone ? ` acp-usage__context--${tone}` : ''}`}
      >
        {t('console.acp.context')}
        {' '}
        {usage.used !== null ? usage.used.toLocaleString() : t('console.acp.unknown')}
        {usage.size !== null ? ` / ${usage.size.toLocaleString()}` : ''}
      </span>
      <span className="acp-usage__metric">
        {t('console.acp.steps', { count: usage.steps })}
      </span>
      {hasOutputInfo ? (
        <span className="acp-usage__output" data-usage-output="true">
          {output.outputTokens !== null ? (
            <span
              className="acp-usage__metric acp-usage__output-tokens"
              data-usage-output-tokens={output.outputTokens}
            >
              {t('console.acp.outputTokens', {
                tokens: output.outputTokens.toLocaleString(),
              })}
            </span>
          ) : null}
          {speedText !== null ? (
            <span
              className={`acp-usage__metric acp-usage__speed${running ? ' is-live' : ''}`}
              data-usage-tps={speedText}
            >
              {t('console.acp.speed', { tps: speedText })}
            </span>
          ) : null}
          {durationText !== null ? (
            <span
              className="acp-usage__metric acp-usage__duration"
              data-usage-duration={durationText}
            >
              {durationText}
            </span>
          ) : null}
        </span>
      ) : null}
    </>
  );
}
