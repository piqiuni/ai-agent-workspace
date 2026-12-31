import type { UsageOverviewResponse } from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/uxOverhaulCatalogs';
import { formatTokensCompact } from './usageFormat';

export interface AgentSpeedTodayCardProps {
  overview: UsageOverviewResponse;
}

interface BreakdownRow {
  key: string;
  label: string;
  tokens: number;
  pct: number;
  costUsd: number;
}

function formatCostCompact(usd: number): string | null {
  if (!Number.isFinite(usd) || usd <= 0) return null;
  return `$${usd.toFixed(usd >= 10 ? 2 : 3)}`;
}

function buildModelRows(overview: UsageOverviewResponse, otherLabel: string): BreakdownRow[] {
  const total = Math.max(
    overview.totals.totalTokens,
    overview.byModel.reduce((sum, item) => sum + item.totalTokens, 0),
  );
  if (total <= 0 || overview.byModel.length === 0) return [];
  const sorted = [...overview.byModel].sort((a, b) => b.totalTokens - a.totalTokens);
  const top = sorted.slice(0, 5);
  const rest = sorted.slice(5);
  const restTokens = rest.reduce((sum, item) => sum + item.totalTokens, 0);
  const restCostUsd = rest.reduce((sum, item) => sum + (item.totalKnownCostUsd ?? 0), 0);
  const rows: BreakdownRow[] = top.map((item) => ({
    key: `${item.provider}:${item.model}`,
    label: item.model,
    tokens: item.totalTokens,
    pct: Math.round((item.totalTokens / total) * 100),
    costUsd: item.totalKnownCostUsd ?? 0,
  }));
  if (restTokens > 0) {
    rows.push({
      key: '__other__',
      label: otherLabel,
      tokens: restTokens,
      pct: Math.round((restTokens / total) * 100),
      costUsd: restCostUsd,
    });
  }
  return rows;
}

function buildHostRows(overview: UsageOverviewResponse): BreakdownRow[] {
  const list = overview.byHost ?? [];
  const total = Math.max(
    overview.totals.totalTokens,
    list.reduce((sum, item) => sum + item.totalTokens, 0),
  );
  if (total <= 0 || list.length === 0) return [];
  return [...list]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((item) => ({
      key: item.hostId,
      label: item.hostName,
      tokens: item.totalTokens,
      pct: Math.round((item.totalTokens / total) * 100),
      costUsd: item.totalKnownCostUsd ?? 0,
    }));
}

function BreakdownRowList({
  rows,
  emptyLabel,
  isHost = false,
}: {
  rows: readonly BreakdownRow[];
  emptyLabel: string;
  isHost?: boolean;
}) {
  if (rows.length === 0) {
    return <span className="agent-speed-today-empty">{emptyLabel}</span>;
  }
  return (
    <>
      {rows.map((row) => {
        const rowCost = formatCostCompact(row.costUsd);
        return (
          <div key={row.key} className="agent-speed-today-row">
            <div className="agent-speed-today-row__head">
              <span className="agent-speed-today-row__name" title={row.label}>{row.label}</span>
              <span className="agent-speed-today-row__val">
                <span>{`${formatTokensCompact(row.tokens)} · ${row.pct}%`}</span>
                {rowCost ? (
                  <>
                    <span aria-hidden="true"> · </span>
                    <span className="agent-speed-today-row__cost" data-testid="agent-speed-today-row-cost">
                      {rowCost}
                    </span>
                  </>
                ) : null}
              </span>
            </div>
            <div className="agent-speed-today-bar" aria-hidden="true">
              <div
                className={`agent-speed-today-bar__fill${isHost ? ' agent-speed-today-bar__fill--host' : ''}`}
                style={{ width: `${Math.min(100, Math.max(2, row.pct))}%` }}
              />
            </div>
          </div>
        );
      })}
    </>
  );
}

export function AgentSpeedTodayCard({ overview }: AgentSpeedTodayCardProps) {
  const { t } = useT();
  const totals = overview.totals;
  const cachePct =
    typeof totals.cacheHitRate === 'number' && Number.isFinite(totals.cacheHitRate)
      ? `${Math.round(totals.cacheHitRate * 100)}%`
      : null;
  const costLabel = formatCostCompact(totals.totalKnownCostUsd);

  const modelRows = buildModelRows(overview, t('usage.speed.todayOther'));
  const hostRows = buildHostRows(overview);

  return (
    <div className="agent-speed-today-card" data-testid="agent-speed-today-card">
      <div className="agent-speed-today-card__head">
        <span>{t('usage.speed.todayHeading')}</span>
        {costLabel ? <span>{costLabel}</span> : null}
      </div>
      <div className="agent-speed-today-grid">
        <div className="agent-speed-today-item">
          <span className="agent-speed-today-item__label">{t('usage.speed.todayTotal')}</span>
          <span className="agent-speed-today-item__val">{formatTokensCompact(totals.totalTokens)}</span>
        </div>
        <div className="agent-speed-today-item">
          <span className="agent-speed-today-item__label">{t('usage.speed.todayCache')}</span>
          <span className="agent-speed-today-item__val">{cachePct ?? '—'}</span>
        </div>
        <div className="agent-speed-today-item">
          <span className="agent-speed-today-item__label">{t('usage.speed.todayInput')}</span>
          <span className="agent-speed-today-item__val">{formatTokensCompact(totals.inputTokens)}</span>
        </div>
        <div className="agent-speed-today-item">
          <span className="agent-speed-today-item__label">{t('usage.speed.todayOutput')}</span>
          <span className="agent-speed-today-item__val">{formatTokensCompact(totals.outputTokens)}</span>
        </div>
      </div>

      {modelRows.length > 0 || hostRows.length > 0 ? (
        <div
          className="agent-speed-today-breakdowns agent-speed-today-breakdowns--stacked"
          data-testid="agent-speed-today-breakdowns"
        >
          <div className="agent-speed-today-col" data-testid="agent-speed-today-by-model">
            <div className="agent-speed-today-col__title">{t('usage.speed.todayByModel')}</div>
            <BreakdownRowList rows={modelRows} emptyLabel={t('usage.speed.todayEmpty')} />
          </div>
          <div className="agent-speed-today-col" data-testid="agent-speed-today-by-host">
            <div className="agent-speed-today-col__title">{t('usage.speed.todayByHost')}</div>
            <BreakdownRowList rows={hostRows} emptyLabel={t('usage.speed.todayEmpty')} isHost />
          </div>
        </div>
      ) : null}
    </div>
  );
}
