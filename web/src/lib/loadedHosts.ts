import type { Host } from './api';
import type { SessionIndexWarning } from './sessionIndexWarnings';

/**
 * A Host is only counted as loaded for the "N loaded hosts" copy when it is
 * enabled, reachable, and its session index did not report a partial failure.
 * The rows for a failed Host may still be retained for continuity; they just
 * must not inflate the loaded count.
 */
export function loadedHostCount(
  hosts: readonly Host[],
  warnings: readonly SessionIndexWarning[],
): number {
  const warnedHosts = new Set(warnings.map((warning) => warning.hostId));
  return hosts.filter(
    (host) =>
      host.enabled !== false &&
      host.status !== 'offline' &&
      host.status !== 'auth-required' &&
      host.status !== 'disabled' &&
      !warnedHosts.has(host.id),
  ).length;
}
