import { Zap } from 'lucide-react';
import type { ServiceInfo } from '../lib/api';
import {
  COMMON_SERVICE_PORT_PRESETS,
  type ServicePortPreset,
} from '../lib/servicePresets';
import { useT } from '../i18n/store';

export interface ServicePresetsBarProps {
  presets?: readonly ServicePortPreset[];
  existingServices?: readonly ServiceInfo[];
  hostId?: string | null;
  activePort?: number | null;
  busyPort?: number | null;
  disabled?: boolean;
  compact?: boolean;
  title?: string;
  hint?: string;
  onSelectPreset: (preset: ServicePortPreset, existing: ServiceInfo | null) => void;
}

export function ServicePresetsBar({
  presets = COMMON_SERVICE_PORT_PRESETS,
  existingServices = [],
  hostId = null,
  activePort = null,
  busyPort = null,
  disabled = false,
  compact = false,
  title,
  hint,
  onSelectPreset,
}: ServicePresetsBarProps) {
  const { t } = useT();

  return (
    <div
      className={compact ? 'service-presets service-presets--compact' : 'service-presets'}
      data-testid="service-presets-bar"
    >
      <div className="service-presets__head">
        <span className="service-presets__title">
          <Zap size={12} aria-hidden="true" />
          <span>{title ?? t('dialog.services.presetsTitle')}</span>
        </span>
        {hint ? <span className="service-presets__hint">{hint}</span> : null}
      </div>
      <div className="service-presets__list">
        {presets.map((preset) => {
          const existing =
            existingServices.find(
              (svc) => svc.port === preset.port && (!hostId || svc.hostId === hostId),
            ) ?? null;
          const isActive = Boolean(existing || activePort === preset.port);
          const isBusy = busyPort === preset.port;
          return (
            <button
              key={preset.port}
              type="button"
              className={
                isActive
                  ? 'service-preset-chip service-preset-chip--active'
                  : 'service-preset-chip'
              }
              data-service-preset-port={preset.port}
              data-service-mapped={existing ? 'true' : 'false'}
              disabled={disabled || isBusy}
              onClick={() => onSelectPreset(preset, existing)}
            >
              <span>{t(preset.i18nKey)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
