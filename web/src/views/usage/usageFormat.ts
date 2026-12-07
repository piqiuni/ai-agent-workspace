import type {
  UsageBudgetStatus,
  UsageOverviewResponse,
  UsageProviderId,
  UsageQuotaItem,
  UsageQuotaWindowView,
  UsageSessionsSort,
  UsageSortDir,
} from '../../lib/api';

export const USAGE_PROVIDERS: readonly UsageProviderId[] = [
  'codex',
  'claude-code',
  'agy',
  'delegation',
];

export const USAGE_SERIES_COUNT = 12;

export function modelSeriesIndex(model: string): number {
  const key = model.trim().toLowerCase() || 'unknown';
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % USAGE_SERIES_COUNT;
}

export function providerBadgeClass(provider: UsageProviderId): string {
  return `canvas-chip usage-provider-badge usage-provider-badge--${provider}`;
}

export function formatRpm(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) {
    return '0';
  }
  if (value >= 100) return String(Math.round(value));
  if (value >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

const GENERIC_SESSION_TITLES = new Set([
  'codex session',
  'claude code session',
  'agy session',
  'untitled session',
]);

export function formatFriendlySessionTitle(
  row: {
    title: string;
    sessionId: string;
    workspaceLabel: string | null;
    lastActivityAt: number;
  },
  untitledLabel: string,
): { display: string; full: string } {
  const raw = row.title?.trim() ?? '';
  const isGeneric =
    !raw ||
    raw === row.sessionId ||
    GENERIC_SESSION_TITLES.has(raw.toLowerCase());
  if (!isGeneric) {
    return { display: raw, full: raw };
  }
  const d = new Date(row.lastActivityAt);
  const stamp = Number.isFinite(d.getTime())
    ? `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    : '';
  const prefix = row.workspaceLabel?.trim() || raw || untitledLabel;
  const display = stamp ? `${prefix} · ${stamp}` : prefix;
  return { display, full: raw && raw !== row.sessionId ? `${raw} (${display})` : display };
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function formatTokensCompact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(abs >= 100_000_000 ? 1 : 2)}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(value));
}

export function formatTokensFull(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '0';
  return Math.round(value).toLocaleString('en-US');
}

export function formatUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return '—';
  const abs = Math.abs(usd);
  if (abs === 0) return '$0.00';
  if (abs < 0.01) return `$${usd.toFixed(4)}`;
  if (abs < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatRatePercent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  const pct = clampPercent(rate * 100);
  return `${pct >= 10 ? pct.toFixed(1) : pct.toFixed(1)}%`;
}

export function formatWholePercent(percent: number | null | undefined): string {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return '—';
  return `${Math.round(clampPercent(percent))}`;
}

export function formatWindowLabel(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) {
    return '—';
  }
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${Math.round(minutes)}m`;
}

export function formatDurationMs(
  durationMs: number | null | undefined,
): string {
  if (
    durationMs === null ||
    durationMs === undefined ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    return '—';
  }
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds === 0) return durationMs > 0 ? '<1s' : '0s';
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${String(secs).padStart(2, '0')}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours < 24) {
    return `${hours}h ${String(mins).padStart(2, '0')}m`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function defaultSortDirForColumn(sort: UsageSessionsSort): UsageSortDir {
  if (sort === 'title' || sort === 'host' || sort === 'model') return 'asc';
  return 'desc';
}

export function formatResetCountdown(
  resetsAt: number | null | undefined,
  now = Date.now(),
): string {
  if (resetsAt === null || resetsAt === undefined || !Number.isFinite(resetsAt)) {
    return '';
  }
  const ms = resetsAt - now;
  if (ms <= 0) return '<1m';
  const totalMinutes = Math.ceil(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

const ZH_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
const EN_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function formatQuotaClockTime(
  epochMs: number | null | undefined,
  locale: 'zh-CN' | 'en-US',
  offsetMinutes?: number | null,
): string {
  if (epochMs === null || epochMs === undefined || !Number.isFinite(epochMs)) return '';
  const offset =
    typeof offsetMinutes === 'number' && Number.isFinite(offsetMinutes)
      ? offsetMinutes
      : -new Date(epochMs).getTimezoneOffset();
  const d = new Date(epochMs + offset * 60_000);
  const weekday = (locale === 'zh-CN' ? ZH_WEEKDAYS : EN_WEEKDAYS)[d.getUTCDay()] ?? '';
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${weekday} ${hh}:${mm}`;
}

export function formatQuotaCountdownLong(
  resetsAt: number | null | undefined,
  now: number,
  locale: 'zh-CN' | 'en-US',
): string {
  if (resetsAt === null || resetsAt === undefined || !Number.isFinite(resetsAt)) return '';
  const ms = resetsAt - now;
  if (ms <= 0) return '';
  const totalMinutes = Math.floor(ms / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const mins = Math.max(1, totalMinutes % 60);
  if (locale === 'zh-CN') {
    if (days > 0) return hours > 0 ? `${days}天${hours}小时` : `${days}天`;
    if (totalMinutes >= 60) {
      const remMins = totalMinutes % 60;
      return remMins > 0 ? `${hours}小时${remMins}分钟` : `${hours}小时`;
    }
    return `${Math.max(1, totalMinutes)}分钟`;
  }
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (totalMinutes >= 60) {
    const remMins = totalMinutes % 60;
    return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  }
  return `${Math.max(1, totalMinutes)}m`;
}

export function agyGroupShortTitle(quota: Pick<UsageQuotaItem, 'limitId' | 'limitName'>): string {
  const raw = quota.limitName?.trim() || '';
  if (raw.startsWith('Antigravity · ')) return raw.slice('Antigravity · '.length);
  if (raw) return raw;
  if (quota.limitId === 'agy-gemini') return 'Gemini';
  if (quota.limitId === 'agy-3p') return 'Claude and GPT';
  return 'Antigravity';
}

export function providerDisplayName(provider: UsageProviderId): string {
  switch (provider) {
    case 'codex':
      return 'Codex';
    case 'claude-code':
      return 'Claude Code';
    case 'agy':
      return 'AGY / ACP';
    case 'delegation':
      return 'Delegations';
  }
}

export function resolveQuotaRemainingPercent(
  win: UsageQuotaWindowView | null | undefined,
): number | null {
  if (!win) return null;
  if (typeof win.remainingPercent === 'number' && Number.isFinite(win.remainingPercent)) {
    return clampPercent(win.remainingPercent);
  }
  if (typeof win.usedPercent === 'number' && Number.isFinite(win.usedPercent)) {
    return clampPercent(100 - win.usedPercent);
  }
  return null;
}

export type AlertTone = 'ok' | 'warn' | 'danger' | 'neutral';

export function resolveQuotaTone(
  remainingPercent: number | null,
  spendControlReached?: boolean | null,
): AlertTone {
  if (spendControlReached) return 'danger';
  if (remainingPercent === null) return 'neutral';
  if (remainingPercent <= 5) return 'danger';
  if (remainingPercent <= 20) return 'warn';
  return 'ok';
}

export function resolveBudgetTone(status: UsageBudgetStatus['status']): AlertTone {
  switch (status) {
    case 'exceeded':
      return 'danger';
    case 'warn':
      return 'warn';
    case 'ok':
      return 'ok';
    default:
      return 'neutral';
  }
}

export function summarizeUsageAlertTone(
  overview: UsageOverviewResponse | null,
): 'ok' | 'warn' | 'danger' {
  if (!overview) return 'ok';
  let tone: 'ok' | 'warn' | 'danger' = 'ok';
  for (const budget of overview.budgets) {
    if (budget.status === 'exceeded') return 'danger';
    if (budget.status === 'warn') tone = 'warn';
  }
  for (const quota of overview.quotas) {
    if (quota.spendControlReached) return 'danger';
    for (const win of [quota.primary, quota.secondary]) {
      const rem = resolveQuotaRemainingPercent(win);
      if (rem !== null && rem <= 5) return 'danger';
      if (rem !== null && rem <= 20) tone = 'warn';
    }
  }
  return tone;
}
