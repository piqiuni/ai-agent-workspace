import type { UsageSpeedPanelConfig, UsageTpsMode } from '../../lib/api';
import { useT } from '../../i18n/store';

export interface UsageSpeedPanelSettingsProps {
  config: UsageSpeedPanelConfig;
  hosts: readonly { id: string; name: string }[];
  onChange: (patch: Partial<UsageSpeedPanelConfig>) => void;
}

export function UsageSpeedPanelSettings({
  config,
  hosts,
  onChange,
}: UsageSpeedPanelSettingsProps) {
  const { t } = useT();
  const toggleHost = (hostId: string) => {
    const next = config.hostIds.includes(hostId)
      ? config.hostIds.filter((id) => id !== hostId)
      : [...config.hostIds, hostId];
    onChange({ hostIds: next });
  };
  const toggleMetric = (metric: keyof UsageSpeedPanelConfig['metrics']) => {
    onChange({
      metrics: { ...config.metrics, [metric]: !config.metrics[metric] },
    });
  };

  return (
    <div className="usage-settings-block" data-testid="usage-speed-config">
      <h3 className="usage-settings-block__title">
        {t('usage.settings.sectionSpeedPanel')}
      </h3>
      <div className="usage-speed-config-grid">
        <label className="usage-mode-item">
          <span>{t('usage.settings.speedEnabled')}</span>
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={(e) => onChange({ enabled: e.target.checked })}
          />
        </label>
        <label className="usage-mode-item">
          <span>{t('usage.settings.speedPosition')}</span>
          <select
            className="usage-select"
            value={config.position}
            onChange={(e) =>
              onChange({
                position: e.target.value as UsageSpeedPanelConfig['position'],
              })
            }
          >
            <option value="both">{t('usage.settings.speedPositionBoth')}</option>
            <option value="pill">{t('usage.settings.speedPositionPill')}</option>
            <option value="usage">{t('usage.settings.speedPositionUsage')}</option>
            <option value="hidden">{t('usage.settings.speedPositionHidden')}</option>
          </select>
        </label>
        <label className="usage-mode-item">
          <span>{t('usage.settings.speedRefresh')}</span>
          <select
            className="usage-select"
            value={config.refreshSec}
            onChange={(e) =>
              onChange({
                refreshSec: Number(e.target.value) as UsageSpeedPanelConfig['refreshSec'],
              })
            }
          >
            {[3, 5, 10, 15, 30, 60].map((sec) => (
              <option key={sec} value={sec}>{`${sec}s`}</option>
            ))}
          </select>
        </label>
        <label className="usage-mode-item">
          <span>{t('usage.settings.speedTpsMode')}</span>
          <select
            className="usage-select"
            data-testid="usage-speed-tps-mode-select"
            value={config.tpsMode ?? 'end_to_end'}
            onChange={(e) =>
              onChange({
                tpsMode: e.target.value as UsageTpsMode,
              })
            }
          >
            <option value="end_to_end">{t('usage.settings.speedTpsModeEndToEnd')}</option>
            <option value="post_ttft">{t('usage.settings.speedTpsModePostTtft')}</option>
          </select>
        </label>
      </div>

      <div className="usage-speed-config-section">
        <span className="usage-speed-config-label">
          {t('usage.settings.speedHosts')}
        </span>
        <div className="usage-speed-config-chips">
          <button
            type="button"
            className={`canvas-chip${
              config.hostIds.length === 0 ? ' canvas-chip--ok' : ''
            }`}
            onClick={() => onChange({ hostIds: [] })}
          >
            {t('usage.settings.speedAllHosts')}
          </button>
          {hosts.map((host) => (
            <button
              key={host.id}
              type="button"
              className={`canvas-chip${
                config.hostIds.includes(host.id) ? ' canvas-chip--ok' : ''
              }`}
              onClick={() => toggleHost(host.id)}
            >
              {host.name}
            </button>
          ))}
        </div>
      </div>

      <div className="usage-speed-config-section">
        <span className="usage-speed-config-label">
          {t('usage.settings.speedMetrics')}
        </span>
        <div className="usage-speed-config-chips">
          {(
            [
              ['concurrency', 'usage.speed.concurrencyLabel'],
              ['tps', 'usage.settings.speedMetricTps'],
              ['peakTps', 'usage.settings.speedMetricPeak'],
              ['tokenRate', 'usage.settings.speedMetricTokens'],
              ['quotaBurn', 'usage.settings.speedMetricQuotaBurn'],
            ] as const
          ).map(([metric, label]) => (
            <label key={metric} className="usage-speed-config-check">
              <input
                type="checkbox"
                checked={config.metrics[metric]}
                onChange={() => toggleMetric(metric)}
              />
              <span>{t(label)}</span>
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}
