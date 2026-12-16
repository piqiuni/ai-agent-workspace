import * as React from 'react';
import { Check, Minus } from 'lucide-react';
import type { HostKind, ProviderId } from '../../lib/api';
import {
  HOST_PROVIDER_LABELS,
  HOST_PROVIDER_ORDER,
  providersSupportedByHostKind,
} from '../../lib/hostProviders';
import type { Translator } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';

const PROVIDER_HINTS: Record<ProviderId, MessageKey> = {
  codex: 'dialog.host.providerHint.codex',
  agy: 'dialog.host.providerHint.agy',
  'claude-code': 'dialog.host.providerHint.claude',
};

export function HostProviderToggles({
  kind,
  providers,
  onChange,
  t,
}: {
  kind: HostKind;
  providers: ProviderId[];
  onChange: (next: ProviderId[]) => void;
  t: Translator['t'];
}) {
  const supported = providersSupportedByHostKind(kind);
  return (
    <div className="host-provider-toggles" data-testid="host-provider-toggles">
      {HOST_PROVIDER_ORDER.map((provider) => {
        const canEnable = supported.includes(provider);
        const enabled = canEnable && providers.includes(provider);
        return (
          <button
            key={provider}
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={t('dialog.host.providerToggleLabel', {
              provider: HOST_PROVIDER_LABELS[provider],
            })}
            className={`host-provider-toggle${enabled ? ' is-on' : ''}`}
            data-host-provider={provider}
            disabled={!canEnable}
            onClick={() => {
              const next = providers.filter((entry) => entry !== provider);
              onChange(enabled ? next : [...next, provider]);
            }}
          >
            <span className="host-provider-toggle__mark" aria-hidden="true">
              {enabled ? <Check size={12} /> : <Minus size={12} />}
            </span>
            <span className="host-provider-toggle__copy">
              <strong>{HOST_PROVIDER_LABELS[provider]}</strong>
              <span>
                {canEnable
                  ? t(PROVIDER_HINTS[provider])
                  : t('dialog.host.providerKindUnsupported')}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
