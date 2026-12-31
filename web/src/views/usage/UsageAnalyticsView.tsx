import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ChevronDown, RefreshCw, Settings2, X } from 'lucide-react';
import {
  api, ApiError, type Host, type UsageHostsResponse, type UsageOverviewResponse,
  type UsageProviderId, type UsageRange, type UsageSessionsResponse,
  type UsageSessionsSort, type UsageSettingsResponse, type UsageSortDir,
  type UsageSpeedSnapshot, type UsageSyncResponse,
} from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/usageCatalogs';
import { AgentSpeedPanel } from './AgentSpeedPanel';
import { UsageErrorState, UsageRenderBoundary } from './UsageErrorState';
import {
  classifyUsageError,
  normalizeUsageHosts,
  normalizeUsageOverview,
  normalizeUsageSessions,
  type UsageErrorKind,
} from './usagePayload';
import { QuotaRemainingBar } from './QuotaRemainingBar';
import { setPendingSettingsGroup } from '../settings/view';
import { UsageBudgetModal, type BudgetModalScope } from './UsageBudgetModal';
import { UsageChartsSection } from './UsageChartsSection';
import { UsageDrilldownSection } from './UsageDrilldownSection';
import { UsageSettingsPanel } from './UsageSettingsPanel';
import {
  emitUsageSynced, getLocalTimeZoneQuery, hasDirtyUsageHint, maybeAutoSyncUsage,
  shouldAutoSyncUsage, useActiveAgyEmail, useUsageDirtyAutoSync,
} from './usageAutoSync';
import { providerDisplayName, USAGE_PROVIDERS } from './usageFormat';
const RANGES: readonly UsageRange[] = ['today', '7d', '30d', 'all'];
const PAGE_LIMIT = 50;

export interface UsageAnalyticsViewProps {
  hosts?: readonly Host[];
  onOpenSession: (hostId: string, sessionId: string) => void;
  onOpenSettings?: () => void;
  /** Optional preloaded fixtures for deterministic SSR/unit tests. */
  initialOverview?: UsageOverviewResponse | null;
  initialHosts?: UsageHostsResponse | null;
  initialSessions?: UsageSessionsResponse | null;
  initialSettings?: UsageSettingsResponse | null;
  initialSpeed?: UsageSpeedSnapshot | null;
  initialSyncResult?: UsageSyncResponse | null;
  initialSettingsOpen?: boolean;
  initialBudgetModalScope?: BudgetModalScope | null;
  autoLoad?: boolean;
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function isAbortError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  return (cause as { name?: string }).name === 'AbortError';
}

/**
 * Domain ⑤ (Usage Analytics & Quota) full-canvas host (ADR 0028 §4).
 * Loaded lazily via ActivityCanvasHost so main bundle size stays flat.
 */
export function UsageAnalyticsView(props: UsageAnalyticsViewProps) {
  return (
    <UsageRenderBoundary>
      <UsageAnalyticsViewInner {...props} />
    </UsageRenderBoundary>
  );
}

function UsageAnalyticsViewInner({
  hosts: configuredHosts = [],
  onOpenSession,
  onOpenSettings,
  initialOverview = null,
  initialHosts = null,
  initialSessions = null,
  initialSettings = null,
  initialSpeed = null,
  initialSyncResult = null,
  initialSettingsOpen = false,
  initialBudgetModalScope = null,
  autoLoad = true,
}: UsageAnalyticsViewProps) {
  const { t } = useT();
  const tRef = useRef(t);
  tRef.current = t;

  const [range, setRange] = useState<UsageRange>(initialOverview?.range ?? '7d');
  const [hostId, setHostId] = useState('');
  const [provider, setProvider] = useState<UsageProviderId | ''>('');
  const [model, setModel] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<UsageSessionsSort>('recent');
  const [sortDir, setSortDir] = useState<UsageSortDir>('desc');
  const [offset, setOffset] = useState(0);

  const [overview, setOverview] = useState<UsageOverviewResponse | null>(() => normalizeUsageOverview(initialOverview));
  const [hostsData, setHostsData] = useState<UsageHostsResponse | null>(() => normalizeUsageHosts(initialHosts));
  const [sessionsData, setSessionsData] = useState<UsageSessionsResponse | null>(() => normalizeUsageSessions(initialSessions));
  const [loading, setLoading] = useState<boolean>(autoLoad && !initialOverview);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<UsageSyncResponse | null>(initialSyncResult);
  const [error, setError] = useState('');
  const [errorKind, setErrorKind] = useState<UsageErrorKind>('unknown');
  const [softWarning, setSoftWarning] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen);
  const [budgetModalScope, setBudgetModalScope] = useState<BudgetModalScope | null>(initialBudgetModalScope);
  const [quickAction, setQuickAction] = useState<{
    mode: 'override' | 'alias';
    model: string;
    nonce: number;
  } | null>(null);
  const [autoSyncing, setAutoSyncing] = useState(false);
  const activeAgyEmail = useActiveAgyEmail(autoLoad);

  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const firstOpenSyncDoneRef = useRef(false);
  const hasOverviewRef = useRef(Boolean(initialOverview));
  hasOverviewRef.current = Boolean(overview);

  const loadData = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setLoading(true);
    try {
      const opts = { signal: controller.signal };
      const tz = getLocalTimeZoneQuery();
      const [nextOverview, nextHosts, nextSessions] = await Promise.all([
        api.usageOverview({ range, hostId: hostId || undefined, provider: provider || undefined, model: model || undefined, ...tz }, opts),
        api.usageHosts({ range, ...tz }, opts),
        api.usageSessions({ range, hostId: hostId || undefined, provider: provider || undefined, model: model || undefined, q: search || undefined, sort, sortDir, limit: PAGE_LIMIT, offset, ...tz }, opts),
      ]);
      if (controller.signal.aborted || seq !== requestSeqRef.current) return;
      setOverview(normalizeUsageOverview(nextOverview));
      setHostsData(normalizeUsageHosts(nextHosts));
      setSessionsData(normalizeUsageSessions(nextSessions));
      setError('');
      setSoftWarning('');
    } catch (cause) {
      if (controller.signal.aborted || isAbortError(cause) || seq !== requestSeqRef.current) {
        return;
      }
      const detail = errorMessage(cause, tRef.current('usage.error.load'));
      if (hasOverviewRef.current) {
        setSoftWarning(tRef.current('usage.error.refreshKeepData', { detail }));
      } else {
        setError(detail);
        setErrorKind(classifyUsageError(cause));
      }
    } finally {
      if (!controller.signal.aborted && seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [hostId, model, offset, provider, range, search, sort, sortDir]);

  useEffect(() => {
    if (!autoLoad) return;
    void loadData();
    return () => {
      abortRef.current?.abort();
    };
  }, [autoLoad, loadData]);

  const handleReload = useCallback(() => { void loadData(); }, [loadData]);
  useUsageDirtyAutoSync(autoLoad, overview?.syncMeta, handleReload, setAutoSyncing);

  useEffect(() => {
    if (!autoLoad || !overview?.syncMeta) return;
    const isFirstOpen = !firstOpenSyncDoneRef.current;
    const dirty = hasDirtyUsageHint();
    const needsSync = dirty || shouldAutoSyncUsage(overview.syncMeta, Date.now(), { firstOpen: isFirstOpen });
    if (!needsSync && !overview.syncMeta.pricingStale) return;
    firstOpenSyncDoneRef.current = true;
    let active = true;
    setAutoSyncing(true);
    void maybeAutoSyncUsage(
      overview.syncMeta,
      () => { if (active) void loadData(); },
      { firstOpen: isFirstOpen, bypassCooldown: dirty },
    ).finally(() => { if (active) setAutoSyncing(false); });
    return () => { active = false; };
  }, [autoLoad, loadData, overview?.syncMeta]);

  const handleSync = useCallback(async () => {
    setSyncing(true);
    setError('');
    setSoftWarning('');
    try {
      const result = await api.usageSync(hostId ? { hostIds: [hostId], force: true } : { force: true });
      setSyncResult(result);
      emitUsageSynced();
      await loadData();
    } catch (cause) {
      const detail = errorMessage(cause, tRef.current('usage.error.sync'));
      if (hasOverviewRef.current) {
        setSoftWarning(detail);
      } else {
        setError(detail);
        setErrorKind(classifyUsageError(cause));
      }
    } finally {
      setSyncing(false);
    }
  }, [hostId, loadData]);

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

  const unpricedModels = useMemo(() => {
    const set = new Set<string>();
    for (const item of overview?.byModel ?? []) {
      if (item.costSource === 'unpriced' && item.model && item.model !== 'unknown') {
        set.add(item.model);
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [overview?.byModel]);

  const hasFilters = Boolean(hostId || provider || model);
  const clearFilters = () => {
    setHostId('');
    setProvider('');
    setModel('');
    setOffset(0);
  };

  const rangeLabel = (r: UsageRange): string =>
    t(r === 'today' ? 'usage.range.today' : r === '7d' ? 'usage.range.7d' : r === '30d' ? 'usage.range.30d' : 'usage.range.all');

  const hostRows = hostsData?.hosts ?? [];
  const activeHostsCount = hostRows.filter((row) => row.sessionsCount > 0).length;
  const totalHostsCount = Math.max(overview?.syncMeta.hostsTotal ?? 0, hostRows.length, configuredHosts.length);
  const lastSyncedText = overview?.syncMeta.lastSyncedAt
    ? t('usage.sync.lastAt', { time: formatRelative(overview.syncMeta.lastSyncedAt) || '—' })
    : t('usage.sync.never');

  return (
    <div className="usage-shell" data-testid="usage-analytics-view">
      <div className="usage-toolbar" data-testid="usage-toolbar">
        <div className="usage-toolbar__row">
          <div className="usage-segmented" role="group" aria-label={t('usage.range.label')}>
            {RANGES.map((item) => (
              <button
                key={item}
                type="button"
                className={`usage-segmented__btn${range === item ? ' is-active' : ''}`}
                data-usage-range={item}
                aria-pressed={range === item}
                onClick={() => { setRange(item); setOffset(0); }}
              >
                {rangeLabel(item)}
              </button>
            ))}
          </div>

          <div className="usage-toolbar__filters">
            <select className="usage-select" aria-label={t('usage.filter.host')} value={hostId} onChange={(e) => { setHostId(e.target.value); setOffset(0); }}>
              <option value="">{t('usage.filter.hostAll')}</option>
              {hostOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
            <select className="usage-select" aria-label={t('usage.filter.provider')} value={provider} onChange={(e) => { setProvider(e.target.value as UsageProviderId | ''); setOffset(0); }}>
              <option value="">{t('usage.filter.providerAll')}</option>
              {USAGE_PROVIDERS.map((item) => <option key={item} value={item}>{providerDisplayName(item)}</option>)}
            </select>
            <select className="usage-select" aria-label={t('usage.filter.model')} value={model} onChange={(e) => { setModel(e.target.value); setOffset(0); }}>
              <option value="">{t('usage.filter.modelAll')}</option>
              {modelOptions.map((item) => <option key={item} value={item}>{item}</option>)}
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
              {syncing ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
              <span>{syncing ? t('usage.action.syncing') : t('usage.action.sync')}</span>
            </button>

            <button
              type="button"
              className={`button button--small button--ghost${settingsOpen ? ' is-active' : ''}`}
              data-testid="usage-settings-toggle"
              aria-expanded={settingsOpen}
              onClick={() => { setQuickAction(null); setSettingsOpen((current) => !current); }}
            >
              <Settings2 size={12} aria-hidden="true" />
              <span>{t('usage.action.settings')}</span>
              <ChevronDown size={12} aria-hidden="true" className={`usage-settings-chevron${settingsOpen ? ' is-open' : ''}`} />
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
          {overview?.syncMeta.stale && !autoSyncing ? (
            <span className="canvas-chip canvas-chip--warn">{t('usage.sync.stale')}</span>
          ) : null}
          {autoSyncing ? (
            <span className="usage-inline-refresh" data-testid="usage-auto-syncing">
              <Spinner size={10} />
              <span>{t('usage.sync.autoSyncing')}</span>
            </span>
          ) : loading && overview ? (
            <span className="usage-inline-refresh">
              <Spinner size={10} />
              <span>{t('usage.refreshing')}</span>
            </span>
          ) : null}
        </div>
      </div>

      {error ? (
        <UsageErrorState kind={errorKind} detail={error} onRetry={handleReload} />
      ) : null}

      {softWarning ? (
        <div className="usage-banner usage-banner--warn" role="status">
          <div className="usage-banner__title">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{softWarning}</span>
          </div>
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

      {syncResult && (syncResult.warnings ?? []).length > 0 ? (
        <div className="usage-banner usage-banner--warn" data-testid="usage-sync-warnings">
          <div className="usage-banner__title">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{t('usage.sync.warningsTitle', { count: (syncResult.warnings ?? []).length })}</span>
          </div>
          <ul className="usage-warnings-list">
            {(syncResult.warnings ?? []).map((warning) => (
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
          hosts={configuredHosts}
          unpricedModels={unpricedModels}
          quickAction={quickAction}
          autoLoad={autoLoad}
          onClose={() => { setQuickAction(null); setSettingsOpen(false); }}
          onSaved={() => {
            if (autoLoad) void loadData();
          }}
        />
      ) : null}

      <AgentSpeedPanel initialSpeed={initialSpeed} autoLoad={autoLoad} />

      {loading && !overview ? (
        <div className="canvas-card usage-loading-card">
          <Spinner size={16} />
          <span>{t('usage.loading')}</span>
        </div>
      ) : overview ? (
        <>
          <QuotaRemainingBar
            quotas={overview.quotas}
            subscriptionWindows={overview.subscriptionWindows}
            budgets={overview.budgets}
            timezone={overview.timezone}
            activeAgyEmail={activeAgyEmail}
            onManageAccounts={
              onOpenSettings
                ? () => { setPendingSettingsGroup('provider-accounts'); onOpenSettings(); }
                : undefined
            }
            onOpenSettings={() => setSettingsOpen(true)}
            onConfigureBudget={(scope) => setBudgetModalScope(scope)}
          />

          <UsageChartsSection
            overview={overview}
            activeHostsCount={activeHostsCount}
            totalHostsCount={totalHostsCount}
            onQuickPriceModel={(targetModel, mode) => { setQuickAction({ mode, model: targetModel, nonce: Date.now() }); setSettingsOpen(true); }}
            onOpenPricingSettings={() => { setQuickAction(null); setSettingsOpen(true); }}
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
            sortDir={sortDir}
            onSortChange={(nextSort, nextDir) => {
              setSort(nextSort);
              setSortDir(nextDir);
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
      {budgetModalScope ? (
        <UsageBudgetModal
          initialScope={budgetModalScope}
          initialData={initialSettings}
          autoLoad={autoLoad}
          onClose={() => setBudgetModalScope(null)}
          onSaved={() => {
            if (autoLoad) void loadData();
          }}
          onOpenFullSettings={() => setSettingsOpen(true)}
        />
      ) : null}
    </div>
  );
}
