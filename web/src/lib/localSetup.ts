import type { Host } from './api';

/**
 * Register the local Host before probing it, so the setup guide's first step
 * reflects the Host that was just created rather than the previous index.
 */
export async function applyLocalHostSetup(
  ensureLocalHost: () => Promise<{ host: Host }>,
  applyHost: (host: Host) => void,
  probeHost: (host: Host) => Promise<void>,
): Promise<Host> {
  const result = await ensureLocalHost();
  applyHost(result.host);
  await probeHost(result.host);
  return result.host;
}
