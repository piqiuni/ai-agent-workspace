import * as React from 'react';
import { Globe, Monitor, Radio, Server } from 'lucide-react';
import type { Host } from '../../lib/api';
import { useT } from '../../i18n/store';
import {
  HostStatusDot,
  hostStatusLabel,
  normalizeHostStatus,
} from '../HostStatusDot';

export function hostKindIcon(kind: Host['kind']) {
  if (kind === 'local') return Monitor;
  if (kind === 'ssh') return Server;
  if (kind === 'agent') return Radio;
  return Globe;
}

export interface HostBadgeProps {
  host: Host;
  className?: string;
}

/**
 * Compact, WCAG AA legible host indicator badge for `by-project` workspace rows:
 * renders host kind icon + unified connection status dot + host name.
 */
export function HostBadge({ host, className }: HostBadgeProps) {
  const { t } = useT();
  const HostIcon = hostKindIcon(host.kind);
  const normalized = normalizeHostStatus(host.status);
  const statusText = hostStatusLabel(normalized, t);
  const tooltip = `${host.name} · ${statusText}`;

  return (
    <span
      className={`paseo-host-badge${className ? ` ${className}` : ''}`}
      data-host-badge={host.id}
      data-host-status={normalized}
      title={tooltip}
    >
      <HostIcon size={10} className="paseo-host-badge__icon" aria-hidden="true" />
      <HostStatusDot status={host.status} hostName={host.name} size="sm" />
      <span
        className="paseo-workspace__host"
        data-workspace-host-badge={host.id}
      >
        {host.name}
      </span>
    </span>
  );
}
