import { PROVIDER_IDS, type ProviderId } from '../../../server/src/contracts.js';
import type { Host, HostKind } from './api';

export const HOST_PROVIDER_ORDER = PROVIDER_IDS;

export const HOST_PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  agy: 'AGY',
  'claude-code': 'Claude',
};

/** An omitted list means all Providers; an explicit list, including [], is authoritative. */
export function enabledHostProviderIds(
  host: Pick<Host, 'enabled' | 'providers'> | null | undefined,
): ProviderId[] {
  if (!host || host.enabled === false) return [];
  const configured = Array.isArray(host.providers) ? host.providers : PROVIDER_IDS;
  return PROVIDER_IDS.filter((provider) => configured.includes(provider));
}

export function hostProviderEnabled(
  host: Pick<Host, 'enabled' | 'providers'> | null | undefined,
  provider: ProviderId,
): boolean {
  return enabledHostProviderIds(host).includes(provider);
}

export function providersSupportedByHostKind(kind: HostKind): ProviderId[] {
  if (kind === 'local' || kind === 'ssh') return [...PROVIDER_IDS];
  if (kind === 'agent') return ['codex', 'agy'];
  return ['codex'];
}
