import '../i18n/settingsCatalogs';
import type { HostProviderAuthGroup } from './api';
import { PROVIDER_AUTH_LABELS } from './providerAuth';
import { tNow, type Translator } from '../i18n/store';
import type { MessageKey } from '../i18n/types';

type TranslateFn = Translator['t'];

interface HostErrorPattern {
  pattern: RegExp;
  key: MessageKey;
}

const HOST_ERROR_PATTERNS: readonly HostErrorPattern[] = [
  {
    pattern: /host key verification failed|remote host identification has changed|ssh host key verification failed/i,
    key: 'settings.hosts.err.hostKey',
  },
  {
    pattern: /provider cli is not executable|cli-not-executable|spawn [^\\s]+ eacces/i,
    key: 'settings.hosts.err.cliNotExecutable',
  },
  {
    pattern: /ssh authentication failed|provider or ssh authentication required|permission denied/i,
    key: 'settings.hosts.err.authRequired',
  },
  {
    pattern: /codex cli was not found|provider cli was not found|command not found|enoent|cli-missing/i,
    key: 'settings.hosts.err.cliMissing',
  },
  {
    pattern: /provider cli is not configured for this host|not-configured/i,
    key: 'settings.hosts.err.notConfigured',
  },
  {
    pattern: /connection closed before the request completed|connection closed|transport closed/i,
    key: 'settings.hosts.err.connectionClosed',
  },
  {
    pattern: /app-server exited\s*\(code=\d+,\s*signal=\w+\)/i,
    key: 'settings.hosts.err.connectionClosed',
  },
  {
    pattern: /ssh transport could not start on the gateway/i,
    key: 'settings.hosts.err.sshClientStart',
  },
  {
    pattern: /ssh host unreachable/i,
    key: 'settings.hosts.err.sshUnreachable',
  },
  {
    pattern: /host could not be reached|not reachable|econnrefused|ehostunreach|enetunreach/i,
    key: 'settings.hosts.err.unreachable',
  },
  {
    pattern: /did not respond before the deadline|provider probe timed out|ssh probe timed out/i,
    key: 'settings.hosts.err.timeout',
  },
  {
    pattern: /remote telemetry command failed|agent telemetry command failed/i,
    key: 'settings.hosts.err.telemetryFailed',
  },
  {
    pattern: /remote telemetry unsupported|resource telemetry is not (?:available|implemented)|telemetry is only available/i,
    key: 'settings.hosts.err.telemetryUnsupported',
  },
  {
    pattern: /showing cached agy conversations/i,
    key: 'settings.hosts.err.agyCached',
  },
  {
    pattern: /^provider cli probe failed$|^probe failed$|^provider probe could not start$/i,
    key: 'settings.hosts.err.probeFailed',
  },
];

/**
 * Translate known backend English host/SSH/CLI error messages into friendly
 * localized copy. Unknown messages pass through unchanged so custom details
 * are preserved without fabricating causes.
 */
export function localizeHostError(
  raw: string | null | undefined,
  t: TranslateFn = tNow,
): string {
  const clean = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  for (const entry of HOST_ERROR_PATTERNS) {
    if (entry.pattern.test(clean)) {
      return t(entry.key);
    }
  }
  return clean;
}

/**
 * Build a concise, human-readable completion message after an explicit CLI
 * refresh for one or more hosts (e.g. "win 检测完成：Codex / AGY / Claude 均已就绪"
 * or "tencent 检测完成：Codex 缺失，AGY / Claude 未配置").
 */
export function formatProviderRefreshFeedback(
  groups: readonly HostProviderAuthGroup[],
  refreshedHostIds?: readonly string[],
  t: TranslateFn = tNow,
): string {
  const allowed =
    refreshedHostIds && refreshedHostIds.length > 0 ? new Set(refreshedHostIds) : null;
  const targetGroups = allowed
    ? groups.filter((group) => allowed.has(group.hostId))
    : groups;
  if (targetGroups.length === 0) return '';
  if (targetGroups.length > 1) {
    return t('settings.providerAuth.feedbackMulti', { count: targetGroups.length });
  }

  const group = targetGroups[0]!;
  const ready: string[] = [];
  const missing: string[] = [];
  const unauth: string[] = [];
  const unconfigured: string[] = [];
  const unknown: string[] = [];

  for (const row of group.providers) {
    const label = PROVIDER_AUTH_LABELS[row.provider];
    if (row.availability === 'available') {
      if (row.loginStatus === 'unauthenticated') unauth.push(label);
      else ready.push(label);
    } else if (row.availability === 'missing') {
      missing.push(label);
    } else if (row.availability === 'unsupported') {
      unconfigured.push(label);
    } else {
      unknown.push(label);
    }
  }

  if (
    ready.length > 0 &&
    missing.length === 0 &&
    unauth.length === 0 &&
    unconfigured.length === 0 &&
    unknown.length === 0
  ) {
    return t('settings.providerAuth.feedbackAllReady', {
      name: group.name,
      providers: ready.join(' / '),
    });
  }

  const parts: string[] = [];
  if (ready.length > 0) {
    parts.push(
      t('settings.providerAuth.feedbackReadyPart', { providers: ready.join(' / ') }),
    );
  }
  if (missing.length > 0) {
    parts.push(
      t('settings.providerAuth.feedbackMissingPart', { providers: missing.join(' / ') }),
    );
  }
  if (unauth.length > 0) {
    parts.push(
      t('settings.providerAuth.feedbackUnauthPart', { providers: unauth.join(' / ') }),
    );
  }
  if (unconfigured.length > 0) {
    parts.push(
      t('settings.providerAuth.feedbackUnconfiguredPart', {
        providers: unconfigured.join(' / '),
      }),
    );
  }
  if (unknown.length > 0) {
    parts.push(
      t('settings.providerAuth.feedbackUnknownPart', { providers: unknown.join(' / ') }),
    );
  }

  const separator = t('settings.providerAuth.refreshing').includes('检测') ? '，' : ', ';
  return t('settings.providerAuth.feedbackSummary', {
    name: group.name,
    details: parts.join(separator),
  });
}
