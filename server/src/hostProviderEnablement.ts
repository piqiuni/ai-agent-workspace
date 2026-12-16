import { PROVIDER_IDS, type ProviderId } from "./contracts.js";
import type { HostConfig } from "./db.js";

/**
 * Host-level Provider switches are authoritative. An omitted list means every
 * Provider is enabled; an explicit empty list disables all Provider adapters.
 */
export function enabledHostProviders(config: HostConfig): ProviderId[] {
  if (config.enabled === false) return [];
  const configured = Array.isArray(config.providers) ? config.providers : PROVIDER_IDS;
  return PROVIDER_IDS.filter((provider) => configured.includes(provider));
}

export function hostProviderEnabled(
  config: HostConfig,
  provider: ProviderId,
): boolean {
  return enabledHostProviders(config).includes(provider);
}
