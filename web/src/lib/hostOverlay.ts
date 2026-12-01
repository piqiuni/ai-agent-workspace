import type { Host } from './api';

/**
 * Probe and toggle results that should replace the Host a parent last sent
 * down as a prop. Each entry remembers the prop snapshot it superseded so a
 * newer prop revision wins instead of being overwritten by stale state.
 */
export interface HostOverlayEntry {
  /** Signature of the prop Host this entry replaced. */
  base: string;
  host: Host;
}

export type HostOverlay = Record<string, HostOverlayEntry>;

/** Connection facts a probe or toggle can legitimately change. */
export function hostBaseSignature(host: Host): string {
  return JSON.stringify([
    host.enabled ?? null,
    host.status,
    host.error ?? null,
    host.errorKind ?? null,
    host.serverVersion ?? null,
  ]);
}

/** `hosts` in the parent's order, with still-applicable overlay rows applied. */
export function overlayHosts(hosts: Host[], overlay: HostOverlay): Host[] {
  return hosts.map((host) => {
    const entry = overlay[host.id];
    return entry && entry.base === hostBaseSignature(host) ? entry.host : host;
  });
}

/** Record a resolved Host as the replacement for the prop snapshot it came from. */
export function recordHostOverlay(
  overlay: HostOverlay,
  base: Host,
  resolved: Host,
): HostOverlay {
  return {
    ...overlay,
    [resolved.id]: { base: hostBaseSignature(base), host: resolved },
  };
}

/** Drop entries whose Host disappeared or whose prop snapshot was revised. */
export function reconcileHostOverlay(hosts: Host[], overlay: HostOverlay): HostOverlay {
  const byId = new Map(hosts.map((host) => [host.id, host]));
  const next: HostOverlay = {};
  let changed = false;
  for (const [id, entry] of Object.entries(overlay)) {
    const host = byId.get(id);
    if (!host || entry.base !== hostBaseSignature(host)) {
      changed = true;
      continue;
    }
    next[id] = entry;
  }
  return changed ? next : overlay;
}
