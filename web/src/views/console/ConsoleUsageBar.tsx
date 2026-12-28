import { History } from 'lucide-react';
import type { AcpConfigOption, AcpUsage, ProviderId } from '../../lib/api';
import type { LiveSessionSpeedSample } from '../../lib/sessionUsage';
import type { TurnView } from '../../lib/transcriptStore';
import { SessionUsageMetrics } from '../../components/SessionUsageMetrics';
import { useT } from '../../i18n/store';

export interface ConsoleUsageBarProps {
  effectiveProvider: ProviderId;
  hasUsageBar: boolean;
  showCheckpointTrigger: boolean;
  acpUsage: AcpUsage | null;
  structure: TurnView[];
  liveSpeed: LiveSessionSpeedSample | null;
  running: boolean;
  acpConfigOptions: AcpConfigOption[];
  acpConfigBusy: boolean;
  updateAcpConfig: (configId: string, value: string | boolean) => Promise<void>;
  onOpenCheckpoints: () => void;
}

export function ConsoleUsageBar({
  effectiveProvider,
  hasUsageBar,
  showCheckpointTrigger,
  acpUsage,
  structure,
  liveSpeed,
  running,
  acpConfigOptions,
  acpConfigBusy,
  updateAcpConfig,
  onOpenCheckpoints,
}: ConsoleUsageBarProps) {
  const { t } = useT();
  if (!hasUsageBar && !showCheckpointTrigger) return null;

  return (
    <div
      className="acp-usage"
      role="status"
      aria-label={
        effectiveProvider === 'agy'
          ? t('console.acp.status')
          : effectiveProvider === 'claude-code'
            ? t('console.acp.claudeStatus')
            : t('console.acp.codexStatus')
      }
    >
      <div className="acp-usage__inner">
        {hasUsageBar ? (
          <SessionUsageMetrics
            usage={acpUsage}
            turns={structure}
            liveSpeed={liveSpeed}
            running={running}
          />
        ) : null}
        {acpUsage?.cost ? (
          <span className="acp-usage__metric">
            {t('console.acp.cost', {
              amount: acpUsage.cost.amount,
              currency: acpUsage.cost.currency,
            })}
          </span>
        ) : null}
        {effectiveProvider === 'agy'
          ? acpConfigOptions
              .filter(
                (option) =>
                  option.type === 'select' &&
                  ['thought_level', 'model', 'speed', 'model_config'].includes(
                    option.category ?? '',
                  ),
              )
              .map((option) => (
                <label className="acp-usage__config" key={option.id}>
                  <span>{option.name}</span>
                  <select
                    value={String(option.currentValue)}
                    disabled={acpConfigBusy}
                    onChange={(event) =>
                      void updateAcpConfig(option.id, event.target.value)
                    }
                  >
                    {(option.options ?? []).map((entry) => (
                      <option value={entry.value} key={entry.value}>
                        {entry.name}
                      </option>
                    ))}
                  </select>
                </label>
              ))
          : null}
        {showCheckpointTrigger ? (
          <button
            type="button"
            className="checkpoint-trigger"
            data-testid="checkpoint-trigger"
            onClick={onOpenCheckpoints}
          >
            <History size={13} aria-hidden="true" />
            <span>{t('checkpoints.action.open')}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
