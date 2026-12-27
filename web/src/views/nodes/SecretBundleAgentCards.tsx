import { Upload } from 'lucide-react';
import type { DeviceRecord, OwnerSecretBundleSummary } from '../../lib/api';
import { shortId } from '../../lib/format';
import {
  findSecretBundleAgentPreset,
  inferSecretBundleAgent,
  SECRET_BUNDLE_AGENT_PRESETS,
  type SecretBundleAgentId,
} from '../../lib/secretBundleAgents';
import { useT } from '../../i18n/store';

export interface SecretBundleAgentCardsProps {
  selectedAgent: SecretBundleAgentId;
  bundles: readonly OwnerSecretBundleSummary[];
  activeDevices: readonly DeviceRecord[];
  canUseLoopback: boolean;
  onSelectAgent: (agentId: SecretBundleAgentId) => void;
  onSyncAgent: (agentId: SecretBundleAgentId) => void;
}

export function SecretBundleAgentCards({
  selectedAgent,
  bundles,
  activeDevices,
  canUseLoopback,
  onSelectAgent,
  onSyncAgent,
}: SecretBundleAgentCardsProps) {
  const { t } = useT();
  const activePreset = findSecretBundleAgentPreset(selectedAgent);

  return (
    <div className="wp11-agent-selector" data-testid="wp11-agent-cards">
      <div className="wp11-agent-grid">
        {SECRET_BUNDLE_AGENT_PRESETS.map((preset) => {
          const isSelected = preset.id === selectedAgent;
          const matchingCount = bundles.filter(
            (bundle) => inferSecretBundleAgent(bundle) === preset.id,
          ).length;
          return (
            <button
              key={preset.id}
              type="button"
              className={
                isSelected
                  ? 'wp11-agent-card wp11-agent-card--active'
                  : 'wp11-agent-card'
              }
              data-secret-agent={preset.id}
              aria-pressed={isSelected}
              onClick={() => onSelectAgent(preset.id)}
            >
              <div className="wp11-agent-card__head">
                <span className="wp11-agent-card__title">{t(preset.titleKey)}</span>
                {matchingCount > 0 ? (
                  <span className="canvas-chip canvas-chip--accent">
                    {t('wp11.secrets.agentBundlesCount', { count: matchingCount })}
                  </span>
                ) : null}
              </div>
              <span className="wp11-agent-card__desc">{t(preset.descKey)}</span>
            </button>
          );
        })}
      </div>

      <div className="wp11-agent-footer">
        <div className="wp11-agent-devices" data-testid="wp11-paired-devices-summary">
          <span className="wp11-agent-devices__label">
            {t('wp11.secrets.pairedDevicesLabel')}
          </span>
          {activeDevices.length === 0 ? (
            <span className="canvas-note">{t('wp11.secrets.pairedDevicesNone')}</span>
          ) : (
            <div className="wp11-kv">
              {activeDevices.map((device) => (
                <span
                  className="canvas-chip canvas-chip--ok nodes-chip-truncate"
                  key={device.id}
                  title={device.displayLabel || device.id}
                >
                  {device.displayLabel || shortId(device.id, 12)}
                </span>
              ))}
            </div>
          )}
        </div>
        <button
          type="button"
          className="button button--small button--accent"
          data-testid="wp11-agent-sync-btn"
          disabled={!canUseLoopback}
          title={
            canUseLoopback
              ? t('wp11.secrets.loopbackReady')
              : t('wp11.secrets.loopbackUnsupported')
          }
          onClick={() => onSyncAgent(selectedAgent)}
        >
          <Upload size={12} aria-hidden="true" />
          <span>
            {t('wp11.secrets.agentSyncCta', {
              agent: t(activePreset.titleKey),
            })}
          </span>
        </button>
      </div>
    </div>
  );
}
