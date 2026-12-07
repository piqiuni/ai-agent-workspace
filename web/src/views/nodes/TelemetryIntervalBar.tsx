import { Pause, Play, RefreshCw } from 'lucide-react';
import {
  TELEMETRY_INTERVAL_OPTIONS,
  type TelemetryIntervalSec,
  type TelemetryPrefs,
} from '../../lib/telemetryPrefs';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export interface TelemetryIntervalBarProps {
  prefs: TelemetryPrefs;
  onChangeInterval: (seconds: TelemetryIntervalSec) => void;
  onTogglePaused: () => void;
  onSampleNow?: () => void;
  sampling?: boolean;
  compact?: boolean;
}

export function TelemetryIntervalBar({
  prefs,
  onChangeInterval,
  onTogglePaused,
  onSampleNow,
  sampling = false,
  compact = false,
}: TelemetryIntervalBarProps) {
  const { t } = useT();
  return (
    <div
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
    </div>
  );
}
