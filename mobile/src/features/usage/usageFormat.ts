import type { AppCopy } from '../../i18n/copy';
import type { MobileUsageBudget } from './types';

export function formatUsageTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) {
    return '--';
  }
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value >= 100_000_000 ? 1 : 2)}M`;
  }
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(value));
}

export function formatUsageUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) {
    return '--';
  }
  if (value === 0) return '$0.00';
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 1) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(2)}`;
}

export function formatUsagePercent(
  value: number | null | undefined,
  fractionDigits = 0,
): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) {
    return '--';
  }
  return `${value.toFixed(fractionDigits)}%`;
}

export function formatUsageWindow(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) {
    return '--';
  }
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${Math.round(minutes)}m`;
}

export function formatUsageReset(
  resetsAt: number | null | undefined,
  now: number,
): string {
  if (resetsAt === null || resetsAt === undefined || !Number.isFinite(resetsAt)) {
    return '--';
  }
  const delta = resetsAt - now;
  if (delta <= 0) return '0m';
  const totalMinutes = Math.ceil(delta / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  return remainingHours > 0 ? `${days}d ${remainingHours}h` : `${days}d`;
}

export function formatUsageTimestamp(epochMs: number | null | undefined): string {
  if (epochMs === null || epochMs === undefined || !Number.isFinite(epochMs)) return '--';
  const date = new Date(epochMs);
  if (!Number.isFinite(date.getTime())) return '--';
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hour = String(date.getUTCHours()).padStart(2, '0');
  const minute = String(date.getUTCMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hour}:${minute} UTC`;
}

export function formatUsageBudgetBillingMode(
  billingMode: MobileUsageBudget['billingMode'],
  copy: Pick<AppCopy, 'usage'>,
): string {
  if (billingMode === 'subscription') return copy.usage.budgetBillingModeSubscription;
  if (billingMode === 'api') return copy.usage.budgetBillingModeApi;
  return copy.usage.budgetBillingModeMixed;
}
