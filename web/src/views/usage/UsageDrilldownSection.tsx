import {
  ArrowDown, ArrowUp, ArrowUpDown, ArrowUpRight, Search, Server, Table2, X,
} from 'lucide-react';
import type {
  UsageHostRow, UsageSessionRow, UsageSessionsSort, UsageSortDir,
} from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { useT } from '../../i18n/store';
import {
  defaultSortDirForColumn, formatDurationMs, formatFriendlySessionTitle,
  formatRatePercent, formatTokensCompact, formatTokensFull, formatUsd,
  modelSeriesIndex, providerBadgeClass, providerDisplayName,
} from './usageFormat';

export interface UsageDrilldownSectionProps {
  hosts: readonly UsageHostRow[];
  selectedHostId: string;
  onSelectHost: (hostId: string) => void;
  sessions: readonly UsageSessionRow[];
  sessionsTotal: number;
  search: string;
  onSearchChange: (value: string) => void;
  sort: UsageSessionsSort;
  sortDir: UsageSortDir;
  onSortChange: (sort: UsageSessionsSort, sortDir: UsageSortDir) => void;
  offset: number;
  limit: number;
  onOffsetChange: (offset: number) => void;
  onOpenSession: (hostId: string, sessionId: string) => void;
}

function sessionCostBadge(
  row: UsageSessionRow,
  t: ReturnType<typeof useT>['t'],
): { label: string; className: string } {
  if (row.costSource === 'native') {
    return {
      label: t('usage.costSource.native'),
      className: 'canvas-chip canvas-chip--ok',
    };
  }
  if (row.costSource === 'estimated') {
    const isBaseline = row.model === 'codex-legacy';
    return {
      label: isBaseline
        ? t('usage.costSource.estimatedBaseline')
        : row.billingMode === 'subscription'
          ? t('usage.costSource.estimatedSub')
          : t('usage.costSource.estimated'),
      className:
        isBaseline || row.billingMode === 'subscription'
          ? 'canvas-chip'
          : 'canvas-chip canvas-chip--accent',
    };
  }
  return {
    label: t('usage.costSource.unpriced'),
    className: 'canvas-chip canvas-chip--warn',
  };
}

interface SortHeaderSpec {
  key: UsageSessionsSort;
  labelKey:
    | 'usage.sessions.colSession'
    | 'usage.sessions.colHostProvider'
    | 'usage.sessions.colModel'
    | 'usage.sessions.colTurns'
    | 'usage.sessions.colDuration'
    | 'usage.sessions.colTokens'
    | 'usage.sessions.colCacheHit'
    | 'usage.sessions.colCost'
    | 'usage.sessions.colUpdated';
  numeric?: boolean;
}

const SESSION_SORT_COLUMNS: readonly SortHeaderSpec[] = [
  { key: 'title', labelKey: 'usage.sessions.colSession' },
  { key: 'host', labelKey: 'usage.sessions.colHostProvider' },
  { key: 'model', labelKey: 'usage.sessions.colModel' },
  { key: 'turns', labelKey: 'usage.sessions.colTurns', numeric: true },
  { key: 'duration', labelKey: 'usage.sessions.colDuration', numeric: true },
  { key: 'tokens', labelKey: 'usage.sessions.colTokens', numeric: true },
  { key: 'cacheHit', labelKey: 'usage.sessions.colCacheHit', numeric: true },
  { key: 'cost', labelKey: 'usage.sessions.colCost', numeric: true },
  { key: 'recent', labelKey: 'usage.sessions.colUpdated' },
];

function resolveRowDurationMs(row: UsageSessionRow): number | null {
  if (typeof row.durationMs === 'number' && Number.isFinite(row.durationMs)) {
    return Math.max(0, row.durationMs);
  }
  if (row.startedAt !== null && Number.isFinite(row.startedAt)) {
    return Math.max(0, row.lastActivityAt - row.startedAt);
  }
  return null;
}

export function UsageDrilldownSection({
  hosts,
  selectedHostId,
  onSelectHost,
  sessions,
  sessionsTotal,
  search,
  onSearchChange,
  sort,
  sortDir,
  onSortChange,
  offset,
  limit,
  onOffsetChange,
  onOpenSession,
}: UsageDrilldownSectionProps) {
  const { t } = useT();
  const activeHost = hosts.find((h) => h.hostId === selectedHostId) ?? null;
  const pageStart = sessionsTotal === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(sessionsTotal, offset + sessions.length);
  const hasPrev = offset > 0;
  const hasNext = offset + limit < sessionsTotal;

  const handleColumnSort = (column: UsageSessionsSort) => {
    if (sort === column) {
      onSortChange(column, sortDir === 'asc' ? 'desc' : 'asc');
      return;
    }
    onSortChange(column, defaultSortDirForColumn(column));
  };

  return (
    <div className="usage-drilldown-stack">
      <section
        className="canvas-card"
        aria-label={t('usage.hosts.title')}
        data-testid="usage-hosts-table"
      >
        <header className="canvas-card__head">
          <div className="canvas-card__title-group">
            <Server size={14} aria-hidden="true" />
            <h2 className="canvas-card__title">{t('usage.hosts.title')}</h2>
          </div>
          <div className="canvas-card__actions">
            {activeHost ? (
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={() => onSelectHost('')}
              >
                <X size={12} aria-hidden="true" />
                <span>
                  {t('usage.hosts.activeFilter', { host: activeHost.hostName })}
                </span>
              </button>
            ) : null}
            <span className="canvas-chip">
              {t('usage.hosts.count', { count: hosts.length })}
            </span>
          </div>
        </header>

        {hosts.length === 0 ? (
          <p className="canvas-note">{t('usage.hosts.empty')}</p>
        ) : (
          <div className="usage-table-scroll">
            <table className="usage-table">
              <thead>
                <tr>
                  <th>{t('usage.hosts.colHost')}</th>
                  <th>{t('usage.hosts.colProviders')}</th>
                  <th className="usage-table__num">{t('usage.hosts.colSessions')}</th>
                  <th className="usage-table__num">{t('usage.hosts.colTokens')}</th>
                  <th className="usage-table__num">{t('usage.hosts.colCacheHit')}</th>
                  <th className="usage-table__num">{t('usage.hosts.colCost')}</th>
                  <th>{t('usage.hosts.colLastActive')}</th>
                </tr>
              </thead>
              <tbody>
                {hosts.map((host) => {
                  const selected = host.hostId === selectedHostId;
                  return (
                    <tr
                      key={host.hostId}
                      className={`usage-table__row usage-table__row--clickable${selected ? ' is-selected' : ''}`}
                      data-usage-host-row={host.hostId}
                      aria-selected={selected || undefined}
                      onClick={() =>
                        onSelectHost(selected ? '' : host.hostId)
                      }
                    >
                      <td>
                        <div className="usage-cell-primary">
                          <button
                            type="button"
                            className="usage-row-link"
                            onClick={(event) => {
                              event.stopPropagation();
                              onSelectHost(selected ? '' : host.hostId);
                            }}
                          >
                            {host.hostName}
                          </button>
                          <div className="usage-cell-tags">
                            <span className="canvas-chip">{host.hostKind}</span>
                            {!host.enabled ? (
                              <span className="canvas-chip canvas-chip--warn">
                                {t('usage.hosts.disabled')}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="usage-cell-tags">
                          {host.providers.map((provider) => (
                            <span className={providerBadgeClass(provider)} key={provider}>
                              {providerDisplayName(provider)}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="usage-table__num">
                        {formatTokensFull(host.sessionsCount)} /{' '}
                        {formatTokensFull(host.turnCount)}
                      </td>
                      <td
                        className="usage-table__num"
                        title={formatTokensFull(host.totalTokens)}
                      >
                        {formatTokensCompact(host.totalTokens)}
                      </td>
                      <td className="usage-table__num">
                        {formatRatePercent(host.cacheHitRate)}
                      </td>
                      <td className="usage-table__num">
                        {formatUsd(host.totalKnownCostUsd)}
                      </td>
                      <td className="usage-table__muted">
                        {formatRelative(host.lastActivityAt) || '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section
        className="canvas-card"
        aria-label={t('usage.sessions.title')}
        data-testid="usage-sessions-table"
      >
        <header className="canvas-card__head">
          <div className="canvas-card__title-group">
            <Table2 size={14} aria-hidden="true" />
            <h2 className="canvas-card__title">{t('usage.sessions.title')}</h2>
          </div>
          <div className="canvas-card__actions">
            <span className="canvas-chip">
              {t('usage.sessions.count', { total: sessionsTotal })}
            </span>
          </div>
        </header>

        <div className="usage-sessions-bar">
          <label className="usage-search-box">
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              value={search}
              aria-label={t('usage.sessions.searchLabel')}
              placeholder={t('usage.sessions.searchPlaceholder')}
              onChange={(event) => onSearchChange(event.target.value)}
            />
          </label>

          <select
            className="usage-select"
            aria-label={t('usage.sessions.sortLabel')}
            value={sort}
            onChange={(event) => {
              const nextSort = event.target.value as UsageSessionsSort;
              onSortChange(nextSort, defaultSortDirForColumn(nextSort));
            }}
          >
            <option value="recent">{t('usage.sessions.sortRecent')}</option>
            <option value="cost">{t('usage.sessions.sortCost')}</option>
            <option value="tokens">{t('usage.sessions.sortTokens')}</option>
            <option value="cacheHit">{t('usage.sessions.sortCacheHit')}</option>
            <option value="turns">{t('usage.sessions.sortTurns')}</option>
            <option value="duration">{t('usage.sessions.sortDuration')}</option>
            <option value="model">{t('usage.sessions.sortModel')}</option>
            <option value="host">{t('usage.sessions.sortHost')}</option>
            <option value="title">{t('usage.sessions.sortTitle')}</option>
          </select>

            <button
              type="button"
              className="button button--small button--ghost"
              data-testid="usage-sort-dir-toggle"
              aria-label={sortDir === 'asc' ? t('usage.sessions.sortDirAsc') : t('usage.sessions.sortDirDesc')}
              onClick={() => onSortChange(sort, sortDir === 'asc' ? 'desc' : 'asc')}
            >
              {sortDir === 'asc' ? <ArrowUp size={12} aria-hidden="true" /> : <ArrowDown size={12} aria-hidden="true" />}
              <span>{sortDir === 'asc' ? t('usage.sessions.sortDirAsc') : t('usage.sessions.sortDirDesc')}</span>
            </button>
        </div>

        {sessions.length === 0 ? (
          <p className="canvas-note">{t('usage.sessions.empty')}</p>
        ) : (
          <div
            className="usage-table-scroll usage-sessions-scroll"
            data-testid="usage-sessions-scroll"
          >
            <table className="usage-table usage-table--sessions">
              <thead>
                <tr>
                  {SESSION_SORT_COLUMNS.map((col) => {
                  const active = sort === col.key;
                  const label = t(col.labelKey);
                  const ariaSort = active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
                  return (
                    <th
                      key={col.key}
                      className={col.numeric ? 'usage-table__num' : undefined}
                      aria-sort={ariaSort}
                    >
                      <button
                        type="button"
                        className={`usage-sort-btn${col.numeric ? ' usage-sort-btn--num' : ''}${active ? ' is-active' : ''}`}
                        data-usage-sort-col={col.key}
                        title={t('usage.sessions.sortColumnHint', { column: label })}
                        onClick={() => handleColumnSort(col.key)}
                      >
                        <span>{label}</span>
                        {active
                          ? sortDir === 'asc'
                            ? <ArrowUp size={11} aria-hidden="true" />
                            : <ArrowDown size={11} aria-hidden="true" />
                          : <ArrowUpDown size={11} aria-hidden="true" className="usage-sort-btn__idle" />}
                      </button>
                    </th>
                  );
                  })}
                  <th>{t('usage.sessions.colAction')}</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((row) => {
                  const badge = sessionCostBadge(row, t);
                  const canOpen = row.provider !== 'delegation';
                  const durationMs = resolveRowDurationMs(row);
                  const titleInfo = formatFriendlySessionTitle(row, t('usage.sessions.untitled'));
                  const allModels =
                    row.models && row.models.length > 0
                      ? row.models
                      : [row.model || 'unknown'];
                  const primaryModel = allModels[0]!;
                  const extraModelsCount = Math.max(0, allModels.length - 1);
                  const primaryColorIdx = modelSeriesIndex(primaryModel);
                  return (
                    <tr
                      key={`${row.hostId}:${row.provider}:${row.sessionId}`}
                      className="usage-table__row"
                      data-usage-session-row={row.sessionId}
                    >
                      <td>
                        <div className="usage-cell-primary">
                          <span className="usage-session-title" title={titleInfo.full}>
                            {titleInfo.display}
                          </span>
                          {row.workspaceLabel ? (
                            <span className="usage-cell-sub">{row.workspaceLabel}</span>
                          ) : null}
                        </div>
                      </td>
                      <td>
                        <div className="usage-cell-primary">
                          <span className="usage-host-name">{row.hostName}</span>
                          <span className={providerBadgeClass(row.provider)}>
                            {providerDisplayName(row.provider)}
                          </span>
                        </div>
                      </td>
                      <td>
                        <div
                          className="usage-model-badges"
                          title={allModels.join(', ')}
                          data-usage-models-count={allModels.length}
                        >
                          <span className="usage-model-pill">
                            <i className={`usage-legend-dot usage-series-bg--${primaryColorIdx}`} />
                            <code className="usage-model-code">{primaryModel}</code>
                          </span>
                          {extraModelsCount > 0 ? (
                            <span className="canvas-chip usage-model-more">
                              {`+${extraModelsCount}`}
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td className="usage-table__num">
                        {formatTokensFull(row.turnCount)}
                      </td>
                      <td className="usage-table__num" data-usage-duration={row.sessionId}>
                        {formatDurationMs(durationMs)}
                      </td>
                      <td className="usage-table__num">
                        <div className="usage-cell-primary usage-cell-primary--right">
                          <span title={formatTokensFull(row.totalTokens)}>
                            {formatTokensCompact(row.totalTokens)}
                          </span>
                          <span className="usage-cell-sub">
                            {t('usage.sessions.tokenBreakdown', {
                              input: formatTokensCompact(row.inputTokens),
                              cached: formatTokensCompact(row.cachedInputTokens),
                              output: formatTokensCompact(row.outputTokens),
                            })}
                          </span>
                        </div>
                      </td>
                      <td className="usage-table__num">
                        {formatRatePercent(row.cacheHitRate)}
                      </td>
                      <td className="usage-table__num">
                        <div className="usage-cell-primary usage-cell-primary--right">
                          <span>
                            {row.displayCostUsd !== null
                              ? formatUsd(row.displayCostUsd)
                              : '—'}
                          </span>
                          <span className={badge.className}>{badge.label}</span>
                        </div>
                      </td>
                      <td className="usage-table__muted">
                        {formatRelative(row.lastActivityAt) || '—'}
                      </td>
                      <td>
                        {canOpen ? (
                          <button
                            type="button"
                            className="button button--small button--ghost"
                            data-open-usage-session={row.sessionId}
                            onClick={() =>
                              onOpenSession(row.hostId, row.sessionId)
                            }
                          >
                            <ArrowUpRight size={12} aria-hidden="true" />
                            <span>{t('usage.action.openSession')}</span>
                          </button>
                        ) : (
                          <span className="usage-table__muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {sessionsTotal > limit ? (
          <footer className="usage-pagination">
            <span className="canvas-note">
              {t('usage.sessions.pageInfo', {
                start: pageStart,
                end: pageEnd,
                total: sessionsTotal,
              })}
            </span>
            <div className="usage-pagination__actions">
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={!hasPrev}
                onClick={() => onOffsetChange(Math.max(0, offset - limit))}
              >
                {t('usage.sessions.prev')}
              </button>
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={!hasNext}
                onClick={() => onOffsetChange(offset + limit)}
              >
                {t('usage.sessions.next')}
              </button>
            </div>
          </footer>
        ) : null}
      </section>
    </div>
  );
}
