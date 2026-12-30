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
}

function buildModelRows(overview: UsageOverviewResponse, otherLabel: string): BreakdownRow[] {
  const total = Math.max(
    overview.totals.totalTokens,
    overview.byModel.reduce((sum, item) => sum + item.totalTokens, 0),
  );
  if (total <= 0 || overview.byModel.length === 0) return [];
  const sorted = [...overview.byModel].sort((a, b) => b.totalTokens - a.totalTokens);
  const top = sorted.slice(0, 5);
  const restTokens = sorted.slice(5).reduce((sum, item) => sum + item.totalTokens, 0);
  const rows: BreakdownRow[] = top.map((item) => ({
    key: `${item.provider}:${item.model}`,
    label: item.model,
    tokens: item.totalTokens,
    pct: Math.round((item.totalTokens / total) * 100),
  }));
  if (restTokens > 0) {
    rows.push({
      key: '__other__',
      label: otherLabel,
      tokens: restTokens,
      pct: Math.round((restTokens / total) * 100),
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
    }));
}

export function AgentSpeedTodayCard({ overview }: AgentSpeedTodayCardProps) {
  const { t } = useT();
  const totals = overview.totals;
  const cachePct =
    typeof totals.cacheHitRate === 'number' && Number.isFinite(totals.cacheHitRate)
      ? `${Math.round(totals.cacheHitRate * 100)}%`
      : null;
  const costLabel =
    totals.totalKnownCostUsd > 0
      ? `$${totals.totalKnownCostUsd.toFixed(totals.totalKnownCostUsd >= 10 ? 2 : 3)}`
      : null;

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
        <div className="agent-speed-today-breakdowns" data-testid="agent-speed-today-breakdowns">
          <div className="agent-speed-today-col" data-testid="agent-speed-today-by-model">
            <div className="agent-speed-today-col__title">{t('usage.speed.todayByModel')}</div>
            {modelRows.length === 0 ? (
              <span className="agent-speed-today-empty">{t('usage.speed.todayEmpty')}</span>
            ) : (
              modelRows.map((row) => (
                <div key={row.key} className="agent-speed-today-row">
                  <div className="agent-speed-today-row__head">
                    <span className="agent-speed-today-row__name" title={row.label}>{row.label}</span>
                    <span className="agent-speed-today-row__val">{`${formatTokensCompact(row.tokens)} · ${row.pct}%`}</span>
                  </div>
                  <div className="agent-speed-today-bar" aria-hidden="true">
                    <div className="agent-speed-today-bar__fill" style={{ width: `${Math.min(100, Math.max(2, row.pct))}%` }} />
                  </div>
                </div>
              ))
            )}
          </div>
          <div className="agent-speed-today-col" data-testid="agent-speed-today-by-host">
            <div className="agent-speed-today-col__title">{t('usage.speed.todayByHost')}</div>
            {hostRows.length === 0 ? (
              <span className="agent-speed-today-empty">{t('usage.speed.todayEmpty')}</span>
            ) : (
              hostRows.map((row) => (
                <div key={row.key} className="agent-speed-today-row">
                  <div className="agent-speed-today-row__head">
                    <span className="agent-speed-today-row__name" title={row.label}>{row.label}</span>
                    <span className="agent-speed-today-row__val">{`${formatTokensCompact(row.tokens)} · ${row.pct}%`}</span>
                  </div>
                  <div className="agent-speed-today-bar" aria-hidden="true">
                    <div className="agent-speed-today-bar__fill agent-speed-today-bar__fill--host" style={{ width: `${Math.min(100, Math.max(2, row.pct))}%` }} />
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
