import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Pause, Play, RefreshCw, SlidersHorizontal } from 'lucide-react';
import {
  isTelemetryIntervalHighFrequency,
  TELEMETRY_INTERVAL_OPTIONS,
  TELEMETRY_METRIC_KEYS,
  type TelemetryIntervalSec,
  type TelemetryMetricKey,
  type TelemetryPrefs,
} from '../../lib/telemetryPrefs';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import '../../i18n/settingsCatalogs';

const METRIC_LABEL_KEYS: Record<TelemetryMetricKey, MessageKey> = {
  cpu: 'shell.nodes.telemetry.metric.cpu',
  memory: 'shell.nodes.telemetry.metric.memory',
  disk: 'shell.nodes.telemetry.metric.disk',
  gpuPerCard: 'shell.nodes.telemetry.metric.gpuPerCard',
  gpuTempPower: 'shell.nodes.telemetry.metric.gpuTempPower',
  networkTraffic: 'shell.nodes.telemetry.metric.networkTraffic',
  networkBandwidth: 'shell.nodes.telemetry.metric.networkBandwidth',
  swapUptime: 'shell.nodes.telemetry.metric.swapUptime',
};

export interface TelemetryIntervalBarProps {
  prefs: TelemetryPrefs;
  onChangeInterval: (seconds: TelemetryIntervalSec) => void;
  onTogglePaused: () => void;
  onToggleMetric?: (key: TelemetryMetricKey) => void;
  onSampleNow?: () => void;
  sampling?: boolean;
  compact?: boolean;
}

export function TelemetryIntervalBar({
  prefs,
  onChangeInterval,
  onTogglePaused,
  onToggleMetric,
  onSampleNow,
  sampling = false,
  compact = false,
}: TelemetryIntervalBarProps) {
  const { t } = useT();
  const [metricsOpen, setMetricsOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const highFreqWarning = !prefs.paused && isTelemetryIntervalHighFrequency(prefs.intervalSec);

  useEffect(() => {
    if (!metricsOpen) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current && event.target instanceof Node && wrapRef.current.contains(event.target)) {
        return;
      }
      setMetricsOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMetricsOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [metricsOpen]);

  return (
    <div
      ref={wrapRef}
      className={`nodes-telemetry-bar${compact ? ' nodes-telemetry-bar--compact' : ''}`}
      data-testid="telemetry-interval-bar"
    >
      <label className="nodes-telemetry-bar__field">
        <span className="nodes-telemetry-bar__label">
          {t('shell.nodes.telemetry.intervalLabel')}
        </span>
        <select
          className="nodes-telemetry-bar__select"
          aria-label={t('shell.nodes.telemetry.intervalLabel')}
          data-testid="telemetry-interval-select"
          value={String(prefs.intervalSec)}
          onChange={(event) => {
            onChangeInterval(Number(event.target.value) as TelemetryIntervalSec);
          }}
        >
          {TELEMETRY_INTERVAL_OPTIONS.map((sec) => (
            <option key={sec} value={String(sec)}>
              {sec === 0
                ? t('shell.nodes.telemetry.manual')
                : t('shell.nodes.telemetry.everySec', { seconds: sec })}
            </option>
          ))}
        </select>
      </label>

      {onToggleMetric ? (
        <div className="nodes-telemetry-metrics-wrap">
          <button
            type="button"
            className={`button button--small button--ghost nodes-telemetry-metrics-btn${
              metricsOpen ? ' is-open' : ''
            }`}
            aria-expanded={metricsOpen}
            aria-haspopup="menu"
            data-testid="telemetry-metrics-toggle"
            onClick={() => setMetricsOpen((current) => !current)}
          >
            <SlidersHorizontal size={11} aria-hidden="true" />
            <span>{t('shell.nodes.telemetry.metricsBtn')}</span>
          </button>
          {metricsOpen ? (
            <div
              className="nodes-telemetry-metrics-popover"
              role="menu"
              aria-label={t('shell.nodes.telemetry.metricsTitle')}
              data-testid="telemetry-metrics-popover"
            >
              <div className="nodes-telemetry-metrics-popover__title">
                {t('shell.nodes.telemetry.metricsTitle')}
              </div>
              {TELEMETRY_METRIC_KEYS.map((key) => {
                const checked = prefs.metrics[key];
                return (
                  <label
                    key={key}
                    className="nodes-telemetry-metric-check"
                    data-telemetry-metric-option={key}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleMetric(key)}
                    />
                    <span>{t(METRIC_LABEL_KEYS[key])}</span>
                  </label>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {prefs.intervalSec > 0 ? (
        <button
          type="button"
          className={`button button--small button--ghost nodes-telemetry-bar__pause${
            prefs.paused ? ' is-paused' : ''
          }`}
          data-testid="telemetry-pause-toggle"
          aria-pressed={prefs.paused}
          onClick={onTogglePaused}
        >
          {prefs.paused ? (
            <Play size={11} aria-hidden="true" />
          ) : (
            <Pause size={11} aria-hidden="true" />
          )}
          <span>
            {prefs.paused
              ? t('shell.nodes.telemetry.resume')
              : t('shell.nodes.telemetry.pause')}
          </span>
        </button>
      ) : null}

      {onSampleNow ? (
        <button
          type="button"
          className="button button--small button--ghost"
          data-testid="telemetry-sample-now"
          disabled={sampling}
          onClick={onSampleNow}
        >
          {sampling ? (
            <Spinner size={11} />
          ) : (
            <RefreshCw size={11} aria-hidden="true" />
          )}
          <span>{t('shell.nodes.telemetry.sampleNow')}</span>
        </button>
      ) : null}

      {highFreqWarning ? (
        <span
          className="nodes-telemetry-bar__warn"
          role="alert"
          data-testid="telemetry-interval-warning"
          title={t('shell.nodes.telemetry.highFreqWarning')}
        >
          <AlertTriangle size={11} aria-hidden="true" />
          <span>{t('shell.nodes.telemetry.highFreqWarning')}</span>
        </span>
      ) : !compact ? (
        <span
          className="nodes-telemetry-bar__hint nodes-telemetry-bar__hint--icon"
          data-testid="telemetry-interval-hint"
          role="note"
          title={t('shell.nodes.telemetry.recommendedHint')}
          aria-label={t('shell.nodes.telemetry.recommendedHint')}
        >
          ?
        </span>
      ) : null}
    </div>
  );
}
