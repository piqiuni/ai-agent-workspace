import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  RefreshCw,
  Settings2,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type UsageHostsResponse,
  type UsageOverviewResponse,
  type UsageProviderId,
  type UsageRange,
  type UsageSessionsResponse,
  type UsageSessionsSort,
  type UsageSettingsResponse,
  type UsageSyncResponse,
} from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/usageCatalogs';
import { QuotaRemainingBar } from './QuotaRemainingBar';
import { UsageChartsSection } from './UsageChartsSection';
import { UsageDrilldownSection } from './UsageDrilldownSection';
import { UsageSettingsPanel } from './UsageSettingsPanel';
import { providerDisplayName, USAGE_PROVIDERS } from './usageFormat';

const RANGES: readonly UsageRange[] = ['today', '7d', '30d', 'all'];
const PAGE_LIMIT = 50;

export interface UsageAnalyticsViewProps {
  hosts?: readonly Host[];
  onOpenSession: (hostId: string, sessionId: string) => void;
  /** Optional preloaded fixtures for deterministic SSR/unit tests. */
  initialOverview?: UsageOverviewResponse | null;
  initialHosts?: UsageHostsResponse | null;
  initialSessions?: UsageSessionsResponse | null;
  initialSettings?: UsageSettingsResponse | null;
  initialSyncResult?: UsageSyncResponse | null;
  initialSettingsOpen?: boolean;
  autoLoad?: boolean;
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

/**
 * Domain ⑤ (Usage Analytics & Quota) full-canvas host (ADR 0028 §4).
 * Loaded lazily via ActivityCanvasHost so main bundle size stays flat.
 */
export function UsageAnalyticsView({
  hosts: configuredHosts = [],
  onOpenSession,
  initialOverview = null,
  initialHosts = null,
  initialSessions = null,
  initialSettings = null,
  initialSyncResult = null,
  initialSettingsOpen = false,
  autoLoad = true,
}: UsageAnalyticsViewProps) {
  const { t } = useT();
  const [range, setRange] = useState<UsageRange>(initialOverview?.range ?? '7d');
  const [hostId, setHostId] = useState('');
  const [provider, setProvider] = useState<UsageProviderId | ''>('');
  const [model, setModel] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<UsageSessionsSort>('recent');
  const [offset, setOffset] = useState(0);

  const [overview, setOverview] = useState<UsageOverviewResponse | null>(
    initialOverview,
  );
  const [hostsData, setHostsData] = useState<UsageHostsResponse | null>(
    initialHosts,
  );
  const [sessionsData, setSessionsData] = useState<UsageSessionsResponse | null>(
    initialSessions,
  );
  const [loading, setLoading] = useState<boolean>(autoLoad && !initialOverview);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<UsageSyncResponse | null>(
    initialSyncResult,
  );
  const [error, setError] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [nextOverview, nextHosts, nextSessions] = await Promise.all([
        api.usageOverview({
          range,
          hostId: hostId || undefined,
          provider: provider || undefined,
          model: model || undefined,
        }),
        api.usageHosts({ range }),
        api.usageSessions({
          range,
          hostId: hostId || undefined,
          provider: provider || undefined,
          model: model || undefined,
          q: search || undefined,
          sort,
          limit: PAGE_LIMIT,
          offset,
        }),
      ]);
      setOverview(nextOverview);
      setHostsData(nextHosts);
      setSessionsData(nextSessions);
      setError('');
    } catch (cause) {
      setError(errorMessage(cause, t('usage.error.load')));
    } finally {
      setLoading(false);
    }
  }, [hostId, model, offset, provider, range, search, sort, t]);

  useEffect(() => {
    if (!autoLoad) return;
    void loadData();
  }, [autoLoad, loadData]);

  const handleSync = useCallback(async () => {
    setSyncing(true);
    setError('');
    try {
      const result = await api.usageSync(
        hostId ? { hostIds: [hostId] } : {},
      );
      setSyncResult(result);
      await loadData();
    } catch (cause) {
      setError(errorMessage(cause, t('usage.error.sync')));
    } finally {
      setSyncing(false);
    }
  }, [hostId, loadData, t]);

  const hostOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of hostsData?.hosts ?? []) {
      map.set(row.hostId, row.hostName);
    }
    for (const h of configuredHosts) {
      if (!map.has(h.id)) map.set(h.id, h.name);
    }
    return [...map.entries()];
  }, [configuredHosts, hostsData?.hosts]);

  const modelOptions = useMemo(() => {
    const set = new Set<string>();
    for (const item of overview?.byModel ?? []) {
      if (item.model && item.model !== 'unknown') set.add(item.model);
    }
    if (model) set.add(model);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [model, overview?.byModel]);

  const hasFilters = Boolean(hostId || provider || model);
  const clearFilters = () => {
    setHostId('');
    setProvider('');
    setModel('');
    setOffset(0);
  };

  const rangeLabel = (r: UsageRange): string => {
    switch (r) {
      case 'today':
        return t('usage.range.today');
      case '7d':
        return t('usage.range.7d');
      case '30d':
        return t('usage.range.30d');
      case 'all':
        return t('usage.range.all');
    }
  };

  const hostRows = hostsData?.hosts ?? [];
  const activeHostsCount = hostRows.filter((row) => row.sessionsCount > 0).length;
  const totalHostsCount = Math.max(
    overview?.syncMeta.hostsTotal ?? 0,
    hostRows.length,
    configuredHosts.length,
  );
  const lastSyncedText = overview?.syncMeta.lastSyncedAt
    ? t('usage.sync.lastAt', {
        time: formatRelative(overview.syncMeta.lastSyncedAt) || '—',
      })
    : t('usage.sync.never');

  return (
    <div className="usage-shell" data-testid="usage-analytics-view">
      <div className="usage-toolbar" data-testid="usage-toolbar">
        <div className="usage-toolbar__row">
          <div
            className="usage-segmented"
            role="group"
            aria-label={t('usage.range.label')}
          >
            {RANGES.map((item) => (
              <button
                key={item}
                type="button"
                className={`usage-segmented__btn${range === item ? ' is-active' : ''}`}
                data-usage-range={item}
                aria-pressed={range === item}
                onClick={() => {
                  setRange(item);
                  setOffset(0);
                }}
              >
                {rangeLabel(item)}
              </button>
            ))}
          </div>

          <div className="usage-toolbar__filters">
            <select
              className="usage-select"
              aria-label={t('usage.filter.host')}
              value={hostId}
              onChange={(event) => {
                setHostId(event.target.value);
                setOffset(0);
              }}
            >
              <option value="">{t('usage.filter.hostAll')}</option>
              {hostOptions.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>

            <select
              className="usage-select"
              aria-label={t('usage.filter.provider')}
              value={provider}
              onChange={(event) => {
                setProvider(event.target.value as UsageProviderId | '');
                setOffset(0);
              }}
            >
              <option value="">{t('usage.filter.providerAll')}</option>
              {USAGE_PROVIDERS.map((item) => (
                <option key={item} value={item}>
                  {providerDisplayName(item)}
                </option>
              ))}
            </select>

            <select
              className="usage-select"
              aria-label={t('usage.filter.model')}
              value={model}
              onChange={(event) => {
                setModel(event.target.value);
                setOffset(0);
              }}
            >
              <option value="">{t('usage.filter.modelAll')}</option>
              {modelOptions.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>

            {hasFilters ? (
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={clearFilters}
              >
                <X size={12} aria-hidden="true" />
                <span>{t('usage.filter.clear')}</span>
              </button>
            ) : null}
          </div>

          <div className="usage-toolbar__actions">
            <button
              type="button"
              className="button button--small button--primary"
              data-testid="usage-sync-button"
              disabled={syncing}
              onClick={() => void handleSync()}
            >
              {syncing ? (
                <Spinner size={12} />
              ) : (
                <RefreshCw size={12} aria-hidden="true" />
              )}
              <span>
                {syncing ? t('usage.action.syncing') : t('usage.action.sync')}
              </span>
            </button>

            <button
              type="button"
              className={`button button--small button--ghost${settingsOpen ? ' is-active' : ''}`}
              data-testid="usage-settings-toggle"
              aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen((current) => !current)}
            >
              <Settings2 size={12} aria-hidden="true" />
              <span>
                {settingsOpen
                  ? t('usage.action.closeSettings')
                  : t('usage.action.settings')}
              </span>
            </button>
          </div>
        </div>

        <div className="usage-sync-meta">
          <span>{lastSyncedText}</span>
          {overview ? (
            <span>
              {t('usage.sync.hostsProgress', {
                synced: overview.syncMeta.hostsSynced,
                total: overview.syncMeta.hostsTotal,
              })}
            </span>
          ) : null}
          {overview?.syncMeta.stale ? (
            <span className="canvas-chip canvas-chip--warn">
              {t('usage.sync.stale')}
            </span>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="usage-banner usage-banner--danger" role="alert">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      {syncResult ? (
        <div className="usage-banner usage-banner--ok" data-testid="usage-sync-result">
          <span>
            {t('usage.sync.completed', {
              hosts: syncResult.syncedHosts,
              updated: syncResult.updatedSessions,
              skipped: syncResult.skippedUnchanged,
            })}
          </span>
        </div>
      ) : null}

      {syncResult && syncResult.warnings.length > 0 ? (
        <div className="usage-banner usage-banner--warn" data-testid="usage-sync-warnings">
          <div className="usage-banner__title">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>
              {t('usage.sync.warningsTitle', {
                count: syncResult.warnings.length,
              })}
            </span>
          </div>
          <ul className="usage-warnings-list">
            {syncResult.warnings.map((warning) => (
              <li key={`${warning.hostId}:${warning.code}`}>
                <strong>{warning.hostName}</strong>: {warning.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {settingsOpen ? (
        <UsageSettingsPanel
          initialData={initialSettings}
          autoLoad={autoLoad}
          onClose={() => setSettingsOpen(false)}
          onSaved={() => {
            if (autoLoad) void loadData();
          }}
        />
      ) : null}

      {loading && !overview ? (
        <div className="canvas-card usage-loading-card">
          <Spinner size={16} />
          <span>{t('usage.loading')}</span>
        </div>
      ) : overview ? (
        <>
          <QuotaRemainingBar
            quotas={overview.quotas}
            budgets={overview.budgets}
            onOpenSettings={() => setSettingsOpen(true)}
          />

          <UsageChartsSection
            overview={overview}
            activeHostsCount={activeHostsCount}
            totalHostsCount={totalHostsCount}
          />

          <UsageDrilldownSection
            hosts={hostRows}
            selectedHostId={hostId}
            onSelectHost={(nextHost) => {
              setHostId(nextHost);
              setOffset(0);
            }}
            sessions={sessionsData?.sessions ?? []}
            sessionsTotal={sessionsData?.total ?? 0}
            search={search}
            onSearchChange={(value) => {
              setSearch(value);
              setOffset(0);
            }}
            sort={sort}
            onSortChange={(nextSort) => {
              setSort(nextSort);
              setOffset(0);
            }}
            offset={offset}
            limit={PAGE_LIMIT}
            onOffsetChange={setOffset}
            onOpenSession={onOpenSession}
          />
        </>
      ) : (
        <div className="canvas-card">
          <p className="canvas-note">{t('usage.empty')}</p>
        </div>
      )}
    </div>
  );
}
