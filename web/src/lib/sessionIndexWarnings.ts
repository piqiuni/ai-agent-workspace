import type { ProviderId } from './api';
import { localizeHostError } from './hostErrorLocale';
import { mentionProviderLabel } from './mentions';
import { tNow, type Translator } from '../i18n/store';

export interface SessionIndexWarning {
  hostId: string;
  provider: ProviderId;
  message: string;
}

export interface SessionIndexWarningSummary {
  hosts: string[];
  summary: string;
  detail: string;
}

const MAX_HOSTS = 3;
const MAX_MESSAGE = 160;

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
 * Projects the index partial-failure list into one quiet line plus tooltip
 * detail. Repeated reports for the same Host/Provider collapse so a single
 * Provider retry loop cannot stack duplicates in the rail.
 */
export function summarizeSessionIndexWarnings(
  warnings: readonly SessionIndexWarning[],
  hosts: readonly { id: string; name: string }[],
  t: Translator['t'] = tNow,
): SessionIndexWarningSummary | null {
  if (warnings.length === 0) return null;

  const seen = new Set<string>();
  const names: string[] = [];
  const details: string[] = [];
  for (const warning of warnings) {
    const key = `${warning.hostId}:${warning.provider}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const host = hosts.find((entry) => entry.id === warning.hostId);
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
