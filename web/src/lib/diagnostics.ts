import type { GatewayStatus } from './desktop';
import type { Host, ProviderId, ProviderProbe } from './api';
import type { MessageKey } from '../i18n/types';
import type { Translator } from '../i18n/store';

const LOCAL_CLI_HINTS: Record<
  ProviderId,
  Record<'login' | 'check' | 'missing' | 'unconfigured', MessageKey>
> = {
  codex: {
    login: 'settings.localCli.codexLoginHint',
    check: 'settings.localCli.codexCheckHint',
    missing: 'settings.localCli.missingHint',
    unconfigured: 'settings.localCli.unconfiguredHint',
  },
  'claude-code': {
    login: 'settings.localCli.claudeLoginHint',
    check: 'settings.localCli.claudeCheckHint',
    missing: 'settings.localCli.claudeMissingHint',
    unconfigured: 'settings.localCli.claudeUnconfiguredHint',
  },
  agy: {
    login: 'settings.localCli.agyLoginHint',
    check: 'settings.localCli.agyCheckHint',
    missing: 'settings.localCli.agyMissingHint',
    unconfigured: 'settings.localCli.agyUnconfiguredHint',
  },
};

export interface DiagnosticsRow {
  label: string;
  value: string;
  tone?: 'warn';
}

export interface DiagnosticsView {
  rows: DiagnosticsRow[];
  phase: string;
  canRestartGateway: boolean;
  canOpenLogs: boolean;
  canQuitApp: boolean;
}

export type LocalCliLoginStatus =
  | 'authenticated'
  | 'unauthenticated'
  | 'unknown'
  | 'missing';

export interface LocalCliRow {
  provider: ProviderId;
  label: string;
  availability: ProviderProbe['availability'] | 'unchecked';
  version: string | null;
  loginStatus: LocalCliLoginStatus;
  tone: 'ok' | 'warn' | 'error' | 'muted';
  headline: string;
  detail: string;
}

export interface LocalCliProbeOutcome {
  probes: Partial<Record<ProviderId, ProviderProbe>>;
  failed: ProviderId[];
}

interface LocalCliProvider {
  id: ProviderId;
  label: string;
  loginHint: string;
  checkHint: string;
  missingHint: string;
  unconfiguredHint: string;
}

export const LOCAL_CLI_PROVIDERS: readonly LocalCliProvider[] = [
  {
    id: 'codex',
    label: 'Codex',
    loginHint: 'Run `codex login` on this computer, then Check again.',
    checkHint: 'Run `codex login status` or Check again.',
    missingHint:
      'Install the Codex CLI, or set its binary path in Host settings, then Check again.',
    unconfiguredHint: 'Set the Codex CLI path in Host settings if you use this Provider.',
  },
  {
    id: 'claude-code',
    label: 'Claude',
    loginHint: 'Sign in with `claude` on this computer, then Check again.',
    checkHint: 'Claude does not report its login state through this probe. Check again.',
    missingHint:
      'Install the Claude Code CLI, or set its binary path in Host settings, then Check again.',
    unconfiguredHint: 'Set the Claude CLI path in Host settings if you use this Provider.',
  },
  {
    id: 'agy',
    label: 'AGY',
    loginHint: 'Sign in with the AGY CLI on this computer, then Check again.',
    checkHint: 'AGY does not report its login state through this probe. Check again.',
    missingHint:
      'Install the AGY CLI, or set CODEX_HUB_AGY_BIN / agyBin, then Check again.',
    unconfiguredHint:
      'Set CODEX_HUB_AGY_BIN or the Host agyBin if you use this Provider.',
  },
];

/** Only an enabled Local Host can answer what this computer has installed. */
export function enabledLocalHost(hosts: Host[]): Host | null {
  return hosts.find((host) => host.kind === 'local' && host.enabled !== false) ?? null;
}

/**
 * Probe every local CLI with the same bounded Provider contract. An automatic
 * read reuses the Gateway's one-minute cache; Check again explicitly refreshes.
 * One Provider failure stays local to that row instead of hiding the others.
 */
export async function probeLocalClis(
  hostId: string,
  probe: (
    hostId: string,
    provider: ProviderId,
    options: { force?: boolean },
  ) => Promise<ProviderProbe>,
  options: { force?: boolean } = {},
): Promise<LocalCliProbeOutcome> {
  const force = options.force ?? false;
  const probes: Partial<Record<ProviderId, ProviderProbe>> = {};
  const failed: ProviderId[] = [];
  await Promise.all(
    LOCAL_CLI_PROVIDERS.map(async (provider) => {
      try {
        probes[provider.id] = await probe(hostId, provider.id, { force });
      } catch {
        failed.push(provider.id);
      }
    }),
  );
  return { probes, failed };
}

function localCliLoginStatus(probe: ProviderProbe | undefined): LocalCliLoginStatus {
  if (!probe) return 'unknown';
  if (probe.availability === 'missing') return 'missing';
  if (probe.availability !== 'available') return 'unknown';
  if (probe.loginStatus === 'authenticated' || probe.loginStatus === 'unauthenticated') {
    return probe.loginStatus;
  }
  return 'unknown';
}

function loginLabel(status: LocalCliLoginStatus, t?: Translator['t']): string {
  if (status === 'authenticated') return t ? t('settings.localCli.signedIn') : 'signed in';
  if (status === 'unauthenticated') return t ? t('settings.localCli.notSignedIn') : 'not signed in';
  if (status === 'missing') return t ? t('settings.localCli.missing') : 'missing';
  return t ? t('settings.localCli.loginUnknown') : 'login unknown';
}

function describeLocalCliRow(
  provider: LocalCliProvider,
  probe: ProviderProbe | undefined,
  options: { loading?: boolean; failed?: boolean },
  t?: Translator['t'],
): LocalCliRow {
  if (options.loading) {
    return {
      provider: provider.id,
      label: provider.label,
      availability: 'unchecked',
      version: null,
      loginStatus: 'unknown',
      tone: 'muted',
      headline: t ? t('settings.localCli.checking') : 'checking',
      detail: t
        ? t('settings.localCli.waiting')
        : 'Waiting for this computer to report its CLI.',
    };
  }
  if (options.failed) {
    return {
      provider: provider.id,
      label: provider.label,
      availability: 'unknown',
      version: null,
      loginStatus: 'unknown',
      tone: 'warn',
      headline: t ? t('settings.hosts.telemetryUnknown') : 'unknown',
      detail: t
        ? t('settings.localCli.failed')
        : 'The CLI check did not complete. Check again.',
    };
  }
  if (!probe) {
    return {
      provider: provider.id,
      label: provider.label,
      availability: 'unchecked',
      version: null,
      loginStatus: 'unknown',
      tone: 'muted',
      headline: t ? t('settings.localCli.notChecked') : 'not checked',
      detail: t
        ? t('settings.localCli.noResult')
        : 'No CLI result has been reported for this computer yet.',
    };
  }

  const loginStatus = localCliLoginStatus(probe);
  if (probe.availability === 'missing') {
    return {
      provider: provider.id,
      label: provider.label,
      availability: probe.availability,
      version: null,
      loginStatus,
      tone: 'error',
      headline: t ? t('settings.localCli.missing') : 'missing',
      detail: t ? t(LOCAL_CLI_HINTS[provider.id].missing) : provider.missingHint,
    };
  }
  if (probe.availability === 'unsupported') {
    return {
      provider: provider.id,
      label: provider.label,
      availability: probe.availability,
      version: null,
      loginStatus,
      tone: 'muted',
      headline: t ? t('settings.localCli.notConfigured') : 'not configured',
      detail: t ? t(LOCAL_CLI_HINTS[provider.id].unconfigured) : provider.unconfiguredHint,
    };
  }
  if (probe.availability !== 'available') {
    return {
      provider: provider.id,
      label: provider.label,
      availability: probe.availability,
      version: null,
      loginStatus,
      tone: 'warn',
      headline: t ? t('settings.hosts.telemetryUnknown') : 'unknown',
      detail: t
        ? t('settings.localCli.failed')
        : 'The CLI check did not complete. Check again.',
    };
  }

  const version = probe.version
    ? `v${probe.version}`
    : t ? t('settings.localCli.versionUnknown') : 'version unknown';
  const headline = t
    ? t('settings.localCli.availableLine', {
        version,
        login: loginLabel(loginStatus, t),
      })
    : `available \u00b7 ${version} \u00b7 ${loginLabel(loginStatus)}`;
  if (loginStatus === 'authenticated') {
    return {
      provider: provider.id,
      label: provider.label,
      availability: probe.availability,
      version: probe.version,
      loginStatus,
      tone: 'ok',
      headline,
      detail: t
        ? t('settings.localCli.signedInDetail')
        : 'Signed in, or using a configured API key. Model access is checked when a request is sent.',
    };
  }
  if (loginStatus === 'unauthenticated') {
    return {
      provider: provider.id,
      label: provider.label,
      availability: probe.availability,
      version: probe.version,
      loginStatus,
      tone: 'warn',
      headline,
      detail: t ? t(LOCAL_CLI_HINTS[provider.id].login) : provider.loginHint,
    };
  }
  return {
    provider: provider.id,
    label: provider.label,
    availability: probe.availability,
    version: probe.version,
    loginStatus,
    tone: 'warn',
    headline,
    detail: t ? t(LOCAL_CLI_HINTS[provider.id].check) : provider.checkHint,
  };
}

/**
 * Project the local CLI probes into compact Diagnostics rows. SSH Hosts are
 * never selected here, so a remote CLI can never be presented as this machine.
 */
export function describeLocalCliRows(
  host: Host | null,
  probes: Partial<Record<ProviderId, ProviderProbe>>,
  options: { loading?: boolean; failed?: readonly ProviderId[] } = {},
  t?: Translator['t'],
): LocalCliRow[] {
  if (!host) return [];
  const failed = options.failed ?? [];
  return LOCAL_CLI_PROVIDERS.map((provider) =>
    describeLocalCliRow(provider, probes[provider.id], {
      loading: options.loading,
      failed: failed.includes(provider.id),
    }, t),
  );
}

/** The quit confirmation must name the Gateway stop, not just the window. */
export const QUIT_APP_CONFIRMATION =
  'Quit Sovrel? The local Gateway will stop and this window will close.';

/**
 * Derive the log directory from the Gateway log path for display. Only the
 * parent is shown; the drawer never accepts or opens a caller-provided path.
 */
export function logsDirectory(logPath: string): string {
  const value = logPath.trim().replace(/[\\/]+$/, '');
  if (!value) return '';
  const index = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  return index > 0 ? value.slice(0, index) : '';
}

export function describeDiagnostics(
  status: GatewayStatus | null,
  nativeShell: boolean,
  t?: Translator['t'],
): DiagnosticsView {
  const gateway = status
    ? [status.phase, status.version ?? ''].filter(Boolean).join(' \u00b7 ')
    : 'unknown';
  const gatewayRow: DiagnosticsRow = {
    label: t ? t('common.label.gateway') : 'Gateway',
    value: gateway,
  };
  if (status?.phase === 'failed') gatewayRow.tone = 'warn';
  const rows: DiagnosticsRow[] = [
    {
      label: t ? t('common.label.app') : 'App',
      value: status?.productVersion || (t ? t('common.state.unknown') : 'unknown'),
    },
    gatewayRow,
    {
      label: t ? t('common.label.url') : 'URL',
      value: status?.baseUrl || (t ? t('common.state.unavailable') : 'unavailable'),
    },
    {
      label: t ? t('common.label.logs') : 'Logs',
      value:
        logsDirectory(status?.logPath ?? '') ||
        (t ? t('common.state.unavailable') : 'unavailable'),
    },
  ];
  const shortcut = status?.quickComposeShortcut;
  if (shortcut) {
    const label = t ? t('common.label.quickComposeShortcut') : 'Quick Compose shortcut';
    if (shortcut.registered) {
      rows.push({
        label,
        value: `${shortcut.shortcut} \u00b7 ${t ? t('common.state.registered') : 'registered'}`,
      });
    } else {
      const reason = shortcut.error?.trim();
      const unavailableText = t
        ? t('common.state.shortcutConflict')
        : 'unavailable (may conflict with IME or another app)';
      rows.push({
        label,
        value: reason
          ? `${shortcut.shortcut} \u00b7 ${unavailableText} (${reason})`
          : `${shortcut.shortcut} \u00b7 ${unavailableText}`,
        tone: 'warn',
      });
    }
  }
  return {
    rows,
    phase: status?.phase ?? (t ? t('common.state.unknown') : 'unknown'),
    canRestartGateway: nativeShell,
    canOpenLogs: nativeShell,
    canQuitApp: nativeShell,
  };
}
