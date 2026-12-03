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
  deploymentMode: RemoteEntryDescriptor['boundary']['deploymentMode'];
  action: string;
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

export function deploymentModeLabel(
  mode: RemoteEntryDescriptor['boundary']['deploymentMode'],
  t?: Translator['t'],
): string {
  if (mode === 'loopback') return t ? t('settings.security.modeLoopback') : 'Loopback dev';
  if (mode === 'lan-http') return t ? t('settings.security.modeLanHttp') : 'LAN HTTP';
  if (mode === 'https-proxy') return t ? t('settings.security.modeHttpsProxy') : 'HTTPS proxy';
  if (mode === 'tunnel') return t ? t('settings.security.modeTunnel') : 'TLS tunnel';
  return t ? t('settings.security.modeUnknown') : 'Unknown';
}

function deploymentAction(
  mode: RemoteEntryDescriptor['boundary']['deploymentMode'],
  t?: Translator['t'],
): string {
  if (mode === 'loopback') {
    return t
      ? t('settings.security.actionLoopback')
      : 'Loopback only. For phone or public access, terminate TLS in a reverse proxy or tunnel; the Gateway does not open a public port.';
  }
  if (mode === 'lan-http') {
    return t
      ? t('settings.security.actionLanHttp')
      : 'LAN HTTP only. Before access outside a trusted network, terminate TLS in a reverse proxy or tunnel.';
  }
  if (mode === 'https-proxy' || mode === 'tunnel') {
    return t
      ? t('settings.security.actionTls')
      : 'TLS terminates in front of the Gateway. Keep certificates, HSTS, and WebSocket forwarding there, and run remote-secure explicitly when the Gateway binds loopback.';
  }
  return t
    ? t('settings.security.actionUnknown')
    : 'Confirm the bind address and request scheme. Public access requires an HTTPS reverse proxy or tunnel.';
}

export function describeRemoteEntryView(
  entry: RemoteEntryDescriptor,
  t?: Translator['t'],
): RemoteEntryView {
  const exposure = exposureLabel(entry.gateway.exposure, t);
  const bindTone: RemoteEntryTone = entry.gateway.exposure === 'loopback' ? 'ok' : 'warn';
  const mode = entry.boundary.deploymentMode;
  const modeTone: RemoteEntryTone =
    mode === 'lan-http' || mode === 'unknown' ? 'warn' : mode === 'loopback' ? 'ok' : 'muted';
  const scheme = entry.boundary.scheme;
  const schemeKind = entry.boundary.forwardedProto
    ? t ? t('settings.security.schemeForwarded') : 'proxy header'
    : t ? t('settings.security.schemeDirect') : 'direct';
  const schemeText =
    scheme === 'unknown'
      ? t ? t('settings.security.modeUnknown') : 'Unknown'
      : `${scheme} (${schemeKind})`;

  return {
    exposure,
    deploymentMode: mode,
    action: deploymentAction(mode, t),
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
        label: t ? t('settings.security.entryMode') : 'Entry',
        value: deploymentModeLabel(mode, t),
        tone: modeTone,
      },
      {
        label: t ? t('settings.security.scheme') : 'Scheme',
        value: schemeText,
        tone: mode === 'lan-http' || scheme === 'unknown' ? 'warn' : 'ok',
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
