import type { RemoteEntryDescriptor } from './api';
import type { Translator } from '../i18n/store';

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

export function exposureLabel(
  exposure: RemoteEntryDescriptor['gateway']['exposure'],
  t?: Translator['t'],
): string {
  if (exposure === 'loopback') {
    return t ? t('settings.security.bindLoopback') : 'loopback only';
  }
  if (exposure === 'all_interfaces') {
    return t ? t('settings.security.bindAll') : 'all interfaces';
  }
  return t ? t('settings.security.bindSpecific') : 'specific address';
}

export function describeRemoteEntryView(
  entry: RemoteEntryDescriptor,
  t?: Translator['t'],
): RemoteEntryView {
  const exposure = exposureLabel(entry.gateway.exposure, t);
  const bindTone: RemoteEntryTone = entry.gateway.exposure === 'loopback' ? 'ok' : 'warn';

  return {
    exposure,
    rows: [
      {
        label: t ? t('common.label.bind') : 'Bind',
        value: `${entry.gateway.host}:${entry.gateway.port}`,
        tone: bindTone,
      },
      {
        label: t ? t('common.label.exposure') : 'Exposure',
        value: exposure,
        tone: bindTone,
      },
      {
        label: t ? t('common.label.session') : 'Session',
        value: `${entry.session.cookieName} | HttpOnly | SameSite=${entry.session.sameSite} | ${
          entry.session.secure
            ? t ? t('settings.security.sessionSecure') : 'Secure'
            : t ? t('settings.security.sessionNotSecure') : 'not Secure'
        }`,
        tone: entry.session.secure ? 'ok' : 'warn',
      },
      {
        label: t ? t('common.label.csrf') : 'CSRF',
        value: entry.csrf.status.replace('_', ' '),
        tone: entry.csrf.status === 'not_enforced' ? 'warn' : 'ok',
      },
      {
        label: t ? t('common.label.csp') : 'CSP',
        value: entry.csp.status.replace('_', ' '),
        tone: entry.csp.status === 'not_set' ? 'warn' : 'ok',
      },
      {
        label: t ? t('common.label.relay') : 'Relay',
        value: entry.relay.status.replace('_', ' '),
        tone: entry.relay.status === 'not_configured' ? 'muted' : 'ok',
      },
    ],
    warnings: entry.warnings,
  };
}
