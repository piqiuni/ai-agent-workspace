import { useT } from '../../i18n/store';
import '../../i18n/recapCatalogs';
import type { HostProviderCapability, ProviderProbeErrorKind } from '../../lib/api/types';
import type { RecapCliProvider } from '../../lib/api/recap';
import { CLI_PROVIDER_DISPLAY_NAMES } from './recapCliModels';

export const RECAP_CLI_PROVIDERS: readonly RecapCliProvider[] = ['codex', 'claude-code', 'agy'];

export interface RecapProviderReadiness {
  provider: RecapCliProvider;
  label: string;
  availability: 'available' | 'unavailable' | 'unknown';
  version: string | null;
  reason: string | null;
}

function errorKindReasonKey(kind: ProviderProbeErrorKind | null | undefined): string | null {
  if (kind === 'cli-missing') return 'recap.provider.reason.cliMissing';
  if (kind === 'cli-not-executable') return 'recap.provider.reason.notExecutable';
  if (kind === 'auth-required') return 'recap.provider.reason.authRequired';
  if (kind === 'host-key') return 'recap.provider.reason.hostKey';
  if (kind === 'timeout') return 'recap.provider.reason.timeout';
  if (kind === 'unreachable' || kind === 'transport') return 'recap.provider.reason.unreachable';
  if (kind === 'unsupported-host') return 'recap.provider.reason.unsupportedHost';
  if (kind === 'not-configured') return 'recap.provider.reason.notConfigured';
  return null;
}

function selectCapability(
  provider: RecapCliProvider,
  hostId: string | null | undefined,
  capabilities: readonly HostProviderCapability[],
): HostProviderCapability | null {
  const matches = capabilities.filter((item) => item.provider === provider);
  if (matches.length === 0) return null;
  if (hostId) {
    const exact = matches.find((item) => item.hostId === hostId);
    if (exact) return exact;
  }
  return matches.find((item) => item.availability === 'available') ?? matches[0] ?? null;
}

export function resolveRecapProviderReadiness(
  provider: RecapCliProvider,
  hostId: string | null | undefined,
  capabilities: readonly HostProviderCapability[],
  t: (key: string, params?: Record<string, string | number>) => string,
): RecapProviderReadiness {
  const label = CLI_PROVIDER_DISPLAY_NAMES[provider] ?? provider;
  const descriptor = selectCapability(provider, hostId, capabilities);
  if (!descriptor) {
    return {
      provider,
      label,
      availability: 'unknown',
      version: null,
      reason: t('recap.provider.reason.unprobed'),
    };
  }
  if (descriptor.availability === 'available') {
    return {
      provider,
      label,
      availability: 'available',
      version: descriptor.version ?? descriptor.probe?.version ?? null,
      reason: null,
    };
  }
  if (descriptor.availability === 'unknown') {
    return {
      provider,
      label,
      availability: 'unknown',
      version: descriptor.version ?? null,
      reason: t('recap.provider.reason.unprobed'),
    };
  }
  const probeKindKey = errorKindReasonKey(descriptor.probe?.errorKind);
  const reason =
    (probeKindKey ? t(probeKindKey) : null) ||
    descriptor.probe?.error ||
    (descriptor.availability === 'unsupported'
      ? t('recap.provider.reason.unsupportedHost')
      : t('recap.provider.reason.cliMissing'));
  return {
    provider,
    label,
    availability: 'unavailable',
    version: descriptor.version ?? null,
    reason,
  };
}

export interface RecapProviderSwitcherProps {
  value: RecapCliProvider;
  hostId?: string | null;
  hostName?: string | null;
  providerCapabilities?: readonly HostProviderCapability[];
  disabled?: boolean;
  compact?: boolean;
  onChange: (provider: RecapCliProvider) => void;
  testId?: string;
}

/**
 * Visible CLI provider switcher exposing codex / claude-code / agy directly in
 * Recap's header toolbar and empty state with host readiness & failure reasons.
 */
export function RecapProviderSwitcher({
  value,
  hostId = null,
  hostName = null,
  providerCapabilities = [],
  disabled = false,
  compact = false,
  onChange,
  testId = 'recap-provider-switcher',
}: RecapProviderSwitcherProps) {
  const { t } = useT();
  const items = RECAP_CLI_PROVIDERS.map((provider) =>
    resolveRecapProviderReadiness(provider, hostId, providerCapabilities, t as never),
  );
  const activeItem = items.find((item) => item.provider === value) ?? items[0]!;

  return (
    <div
      className={`recap-provider-switcher${compact ? ' recap-provider-switcher--compact' : ''}`}
      data-testid={testId}
      data-selected-provider={value}
    >
      <div
        className="recap-provider-switcher__group"
        role="group"
        aria-label={t('recap.provider.switcherLabel')}
      >
        {items.map((item) => {
          const active = item.provider === value;
          const statusText =
            item.availability === 'available'
              ? item.version
                ? `${item.label} ${item.version}`
                : t('recap.provider.statusReady')
              : item.availability === 'unavailable'
                ? item.reason || t('recap.provider.statusUnavailable')
                : t('recap.provider.statusUnknown');
          const tooltip = [
            item.label,
            hostName ? `${hostName}` : null,
            statusText,
          ]
            .filter(Boolean)
            .join(' · ');

          return (
            <button
              key={item.provider}
              type="button"
              className={`recap-provider-switcher__btn${active ? ' is-active' : ''} is-${item.availability}`}
              aria-pressed={active}
              disabled={disabled}
              title={tooltip}
              data-recap-provider-option={item.provider}
              data-recap-provider-availability={item.availability}
              onClick={() => onChange(item.provider)}
            >
              <span
                className={`recap-provider-switcher__dot recap-provider-switcher__dot--${item.availability}`}
                aria-hidden="true"
              />
              <span>{item.label}</span>
              {!compact && item.availability === 'unavailable' && item.reason ? (
                <span className="recap-provider-switcher__reason">{item.reason}</span>
              ) : null}
            </button>
          );
        })}
      </div>

      {!compact && activeItem.availability === 'unavailable' && activeItem.reason ? (
        <span
          className="recap-provider-switcher__hint"
          role="status"
          data-testid="recap-provider-unavailable-reason"
        >
          {t('recap.provider.unavailableNotice', {
            provider: activeItem.label,
            reason: activeItem.reason,
          })}
        </span>
      ) : null}
    </div>
  );
}
