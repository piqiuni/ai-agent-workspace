import { getLocale } from './store';
import type { Locale } from './types';

export function formatDate(
  timestamp: number,
  locale: Locale = getLocale(),
): string {
  return new Date(timestamp).toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
  });
}

export function formatRelativeTime(
  deltaMs: number,
  locale: Locale = getLocale(),
): string {
  const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const seconds = Math.round(deltaMs / 1000);
  if (Math.abs(seconds) < 15) return format.format(0, 'second');
  if (Math.abs(seconds) < 60) {
    if (locale === 'zh-CN') return seconds >= 0 ? `${seconds} 秒前` : `${Math.abs(seconds)} 秒后`;
    return format.format(-seconds, 'second');
  }
  const minutes = Math.round(deltaMs / 60_000);
  if (Math.abs(minutes) < 60) {
    if (locale === 'zh-CN') return minutes >= 0 ? `${minutes} 分钟前` : `${Math.abs(minutes)} 分钟后`;
    return format.format(-minutes, 'minute');
  }
  const hours = Math.round(deltaMs / 3_600_000);
  if (Math.abs(hours) < 24) {
    if (locale === 'zh-CN') return hours >= 0 ? `${hours} 小时前` : `${Math.abs(hours)} 小时后`;
    return format.format(-hours, 'hour');
  }
  const days = Math.round(deltaMs / 86_400_000);
  if (Math.abs(days) < 7) {
    if (locale === 'zh-CN') return days >= 0 ? `${days} 天前` : `${Math.abs(days)} 天后`;
    return format.format(-days, 'day');
  }
  return formatDate(new Date().getTime() - deltaMs, locale);
}

export function formatExpiry(
  remainingMs: number,
  locale: Locale = getLocale(),
): string {
  if (remainingMs <= 0) return locale === 'zh-CN' ? '已过期' : 'expired';
  const seconds = Math.ceil(remainingMs / 1000);
  if (seconds < 60) return locale === 'zh-CN' ? `${seconds} 秒后过期` : `expires in ${seconds}s`;
  return locale === 'zh-CN'
    ? `${Math.ceil(seconds / 60)} 分钟后过期`
    : `expires in ${Math.ceil(seconds / 60)}m`;
}
