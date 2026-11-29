import type { RemoteEntryDescriptor } from './api';

export type RemoteEntryTone = 'ok' | 'warn' | 'muted';

export interface RemoteEntryRow {
  label: string;
  value: string;
  tone: RemoteEntryTone;
}

export interface RemoteEntryView {
  exposure: string;
  rows: RemoteEntryRow[];
  warnings: string[];
}

export function exposureLabel(exposure: RemoteEntryDescriptor['gateway']['exposure']): string {
  if (exposure === 'loopback') return 'loopback only';
  if (exposure === 'all_interfaces') return 'all interfaces';
  return 'specific address';
}

export function describeRemoteEntryView(entry: RemoteEntryDescriptor): RemoteEntryView {
  const exposure = exposureLabel(entry.gateway.exposure);
  const bindTone: RemoteEntryTone = entry.gateway.exposure === 'loopback' ? 'ok' : 'warn';

  return {
    exposure,
    rows: [
      {
        label: 'Bind',
        value: `${entry.gateway.host}:${entry.gateway.port}`,
        tone: bindTone,
      },
      {
        label: 'Exposure',
        value: exposure,
        tone: bindTone,
      },
      {
        label: 'Session',
        value:
          `${entry.session.cookieName} | HttpOnly | SameSite=${entry.session.sameSite} | ` +
          `${entry.session.secure ? 'Secure' : 'not Secure'}`,
        tone: entry.session.secure ? 'ok' : 'warn',
      },
      {
        label: 'CSRF',
        value: entry.csrf.status.replace('_', ' '),
        tone: entry.csrf.status === 'not_enforced' ? 'warn' : 'ok',
      },
      {
        label: 'CSP',
        value: entry.csp.status.replace('_', ' '),
        tone: entry.csp.status === 'not_set' ? 'warn' : 'ok',
      },
      {
        label: 'Relay',
        value: entry.relay.status.replace('_', ' '),
        tone: entry.relay.status === 'not_configured' ? 'muted' : 'ok',
      },
    ],
    warnings: entry.warnings,
  };
}
