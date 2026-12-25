import type { ProviderId } from './api';
import { localizeHostError } from './hostErrorLocale';
import { mentionProviderLabel } from './mentions';
import { tNow, type Translator } from '../i18n/store';

export interface SessionIndexWarning {
  hostId: string;
  provider: ProviderId;
  message: string;
  kind?: string | null;
}

export interface SessionIndexWarningHost {
  id: string;
  name: string;
  status?: string;
  errorKind?: string | null;
  cliStatus?: string;
  hostReachable?: boolean;
}

export interface SessionIndexHostWarning {
  hostId: string;
  hostName: string;
  failedProviders: ProviderId[];
  reason: string;
  retryable: boolean;
}

export interface SessionIndexWarningSummary {
  hosts: string[];
  summary: string;
  detail: string;
  byHost?: SessionIndexHostWarning[];
}

const MAX_HOSTS = 3;
const MAX_MESSAGE = 160;
const CLI_MISSING_WARNING_RE =
  /codex cli was not found|provider cli was not found|claude(?: code)? cli was not found|command not found|cli-missing/i;
const REAL_CONNECTIVITY_FAILURE_RE =
  /timed? ?out|host key|authentication|permission denied|unauthori[sz]ed|login required|econnrefused|ehostunreach|enetunreach/i;
const NON_RETRYABLE_WARNING_RE =
  /host key verification failed|remote host identification has changed|cli-not-executable|provider cli is not executable/i;

function isBenignCliMissingWarning(
  warning: SessionIndexWarning,
  host: SessionIndexWarningHost | undefined,
): boolean {
  if (warning.kind === 'cli-missing' || warning.kind === 'not-configured') return true;
  if (CLI_MISSING_WARNING_RE.test(warning.message)) return true;
  if (!host) return false;
  if (REAL_CONNECTIVITY_FAILURE_RE.test(warning.message)) return false;
  const hostCliMissing =
    host.errorKind === 'cli-missing' ||
    host.cliStatus === 'missing' ||
    host.status === 'degraded';
  return hostCliMissing && host.hostReachable !== false;
}

function isWarningRetryable(warning: SessionIndexWarning): boolean {
  if (
    warning.kind === 'cli-missing' ||
    warning.kind === 'not-configured' ||
    warning.kind === 'cli-not-executable'
  ) {
    return false;
  }
  return !NON_RETRYABLE_WARNING_RE.test(warning.message);
}

function bounded(value: string): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_MESSAGE ? `${clean.slice(0, MAX_MESSAGE - 1)}...` : clean;
}

function hostLabel(hostId: string, t: Translator['t']): string {
  return hostId
    ? t('console.warnings.unknownHost', { id: hostId.slice(0, 8) })
    : t('console.warnings.unknownHostGeneric');
}

/**
 * Aggregates partial-failure index warnings into structured per-Host records.
 * Repeated reports for the same Host/Provider collapse, and benign cli-missing
 * / not-configured states stay suppressed to match summarizeSessionIndexWarnings.
 */
export function aggregateSessionIndexWarningsByHost(
  warnings: readonly SessionIndexWarning[],
  hosts: readonly SessionIndexWarningHost[],
  t: Translator['t'] = tNow,
): SessionIndexHostWarning[] {
  if (warnings.length === 0) return [];

  const seen = new Set<string>();
  const grouped = new Map<
    string,
    {
      hostId: string;
      hostName: string;
      failedProviders: ProviderId[];
      reasons: string[];
      retryable: boolean;
    }
  >();

  for (const warning of warnings) {
    const key = `${warning.hostId}:${warning.provider}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const host = hosts.find((entry) => entry.id === warning.hostId);
    if (isBenignCliMissingWarning(warning, host)) continue;

    const name = host?.name?.trim() || hostLabel(warning.hostId, t);
    const localized = bounded(localizeHostError(warning.message, t));
    const retryable = isWarningRetryable(warning);
    const existing = grouped.get(warning.hostId);
    if (existing) {
      if (!existing.failedProviders.includes(warning.provider)) {
        existing.failedProviders.push(warning.provider);
      }
      if (localized && !existing.reasons.includes(localized)) {
        existing.reasons.push(localized);
      }
      if (retryable) existing.retryable = true;
    } else {
      grouped.set(warning.hostId, {
        hostId: warning.hostId,
        hostName: name,
        failedProviders: [warning.provider],
        reasons: localized ? [localized] : [],
        retryable,
      });
    }
  }

  return [...grouped.values()].map((entry) => ({
    hostId: entry.hostId,
    hostName: entry.hostName,
    failedProviders: entry.failedProviders,
    reason: entry.reasons.join(' · '),
    retryable: entry.retryable,
  }));
}

/**
 * Resolves structured per-Host warnings from a summary object. Legacy or
 * top-level refresh errors without `byHost` become a single fallback record so
 * they remain discoverable in the footer indicator popover.
 */
export function resolveSessionIndexHostWarnings(
  warning: SessionIndexWarningSummary | null | undefined,
): SessionIndexHostWarning[] {
  if (!warning) return [];
  if (warning.byHost && warning.byHost.length > 0) return [...warning.byHost];
  const fallbackReason = bounded(warning.detail || warning.summary);
  const hostName = warning.hosts.join(', ') || warning.summary;
  if (!hostName && !fallbackReason) return [];
  return [
    {
      hostId: '',
      hostName,
      failedProviders: [],
      reason: fallbackReason,
      retryable: true,
    },
  ];
}

/**
 * Projects the index partial-failure list into one quiet line plus tooltip
 * detail and structured per-Host warning records. Repeated reports for the same
 * Host/Provider collapse so a single Provider retry loop cannot stack duplicates.
 */
export function summarizeSessionIndexWarnings(
  warnings: readonly SessionIndexWarning[],
  hosts: readonly SessionIndexWarningHost[],
  t: Translator['t'] = tNow,
): SessionIndexWarningSummary | null {
  if (warnings.length === 0) return null;

  const byHost = aggregateSessionIndexWarningsByHost(warnings, hosts, t);
  if (byHost.length === 0) return null;

  const seen = new Set<string>();
  const names: string[] = [];
  const details: string[] = [];
  for (const warning of warnings) {
    const key = `${warning.hostId}:${warning.provider}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const host = hosts.find((entry) => entry.id === warning.hostId);
    if (isBenignCliMissingWarning(warning, host)) continue;
    const name = host?.name?.trim() || hostLabel(warning.hostId, t);
    const provider = mentionProviderLabel(warning.provider);
    if (!names.includes(name)) names.push(name);
    const localized = bounded(localizeHostError(warning.message, t));
    details.push(
      localized
        ? `${name} (${provider}): ${localized}`
        : `${name} (${provider})`,
    );
  }
  if (details.length === 0) return null;

  const listed =
    names.length > MAX_HOSTS
      ? t('console.warnings.moreHosts', {
          hosts: names.slice(0, MAX_HOSTS).join(', '),
          more: names.length - MAX_HOSTS,
        })
      : names.join(', ');
  return {
    hosts: names,
    summary:
      names.length > 0
        ? t('console.warnings.partialSessions', { hosts: listed })
        : t('console.warnings.partialSessionsGeneric'),
    detail: details.join('\n'),
    byHost,
  };
}

export interface IndexedRow {
  id: string;
  provider?: ProviderId;
  status?: string;
}

function providerOf(row: IndexedRow): ProviderId {
  if (row.provider) return row.provider;
  if (row.id.startsWith('agy:')) return 'agy';
  if (row.id.startsWith('claude:')) return 'claude-code';
  return 'codex';
}

/**
 * A retained row is only the last known snapshot. An old `running` status
 * must not make the Composer steer/queue a turn against a Host we could not
 * refresh; downgrade it to the schema's explicit unknown state.
 */
function staleRunningRow<T extends IndexedRow>(row: T): T {
  if (row.status !== 'running') return row;
  return { ...row, status: 'unknown' } as T;
}

/**
 * A Host that timed out answered nothing, which is not the same as "no
 * sessions". When the filters did not change, keep the rows we already knew
 * for the failed Host/Provider pair so an open conversation does not vanish
 * from the rail while the warning explains the gap. A filter change still
 * replaces the map wholesale.
 */
export function mergePartialSessionIndex<T extends IndexedRow>(
  previous: ReadonlyMap<string, T[]>,
  next: ReadonlyMap<string, T[]>,
  warnings: readonly SessionIndexWarning[],
  retainPrevious: boolean,
): Map<string, T[]> {
  const merged = new Map(next);
  if (!retainPrevious || warnings.length === 0) return merged;

  const warned = new Map<string, Set<ProviderId>>();
  for (const warning of warnings) {
    const providers = warned.get(warning.hostId) ?? new Set<ProviderId>();
    providers.add(warning.provider);
    warned.set(warning.hostId, providers);
  }

  for (const [hostId, providers] of warned) {
    const current = merged.get(hostId);
    if (!current) continue;
    const present = new Set(current.map((row) => row.id));
    const retained = (previous.get(hostId) ?? [])
      .filter((row) => providers.has(providerOf(row)) && !present.has(row.id))
      .map(staleRunningRow);
    if (retained.length) merged.set(hostId, [...current, ...retained]);
  }
  return merged;
}
