import type { AcpUsage } from '../lib/api';
import { usageTone } from '../lib/sessionUsage';
import { useT } from '../i18n/store';

export function SessionUsageMetrics({ usage }: { usage: AcpUsage }) {
  const { t } = useT();
  const tone = usageTone(usage.used);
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
    </>
  );
}
