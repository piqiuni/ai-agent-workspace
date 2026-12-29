import type { RecapViewPeriodKind } from '../../lib/api/recapRollups';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEEK_RE = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/;
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const YEAR_RE = /^(\d{4})$/;

function pad2(n: number): string {
  return String(Math.trunc(n)).padStart(2, '0');
}

export function addDaysUtc(dateKey: string, delta: number): string {
  const m = DATE_RE.exec(dateKey);
  if (!m) return dateKey;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + delta))
    .toISOString()
    .slice(0, 10);
}

export function isoWeekKeyForDate(dateKey: string): string {
  const m = DATE_RE.exec(dateKey);
  if (!m) return '2026-W01';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const isoDow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - isoDow);
  const isoYear = d.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${pad2(week)}`;
}

export function isoWeeksInYear(isoYear: number): number {
  const key = isoWeekKeyForDate(`${isoYear}-12-28`);
  return Number(key.slice(6));
}

export function mondayOfIsoWeek(weekKey: string): string | null {
  const m = WEEK_RE.exec(weekKey);
  if (!m) return null;
  const isoYear = Number(m[1]);
  const week = Number(m[2]);
  if (week > isoWeeksInYear(isoYear)) return null;
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4IsoDow = jan4.getUTCDay() || 7;
  return new Date(Date.UTC(isoYear, 0, 4 - (jan4IsoDow - 1) + (week - 1) * 7))
    .toISOString()
    .slice(0, 10);
}

export function isValidPeriodKeyForKind(kind: RecapViewPeriodKind, raw: string): boolean {
  const trimmed = raw.trim();
  if (kind === 'daily') {
    if (!DATE_RE.test(trimmed)) return false;
    const ms = Date.parse(`${trimmed}T00:00:00Z`);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === trimmed;
  }
  if (kind === 'weekly') return mondayOfIsoWeek(trimmed) !== null;
  if (kind === 'monthly') return MONTH_RE.test(trimmed);
  return YEAR_RE.test(trimmed) && Number(trimmed) >= 1900 && Number(trimmed) <= 9999;
}

export function todayDateKeyUtc(): string {
  const now = new Date();
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

export function periodKeyForDate(kind: RecapViewPeriodKind, dateKey: string): string {
  if (kind === 'daily') return dateKey;
  if (kind === 'weekly') return isoWeekKeyForDate(dateKey);
  if (kind === 'monthly') return dateKey.slice(0, 7);
  return dateKey.slice(0, 4);
}

export function shiftPeriodKey(kind: RecapViewPeriodKind, key: string, delta: number): string {
  if (kind === 'daily') return addDaysUtc(key, delta);
  if (kind === 'weekly') {
    const monday = mondayOfIsoWeek(key);
    return monday ? isoWeekKeyForDate(addDaysUtc(monday, delta * 7)) : key;
  }
  if (kind === 'monthly') {
    const m = MONTH_RE.exec(key);
    if (!m) return key;
    const total = Number(m[1]) * 12 + (Number(m[2]) - 1) + delta;
    const year = Math.floor(total / 12);
    const month = ((total % 12) + 12) % 12 + 1;
    return `${year}-${pad2(month)}`;
  }
  const y = YEAR_RE.exec(key);
  if (!y) return key;
  return String(Math.max(1900, Math.min(9999, Number(y[1]) + delta)));
}

export function recentPeriodKeys(
  kind: RecapViewPeriodKind,
  anchorKey: string,
  count?: number,
): string[] {
  const defaultCount = kind === 'daily' ? 14 : kind === 'weekly' ? 12 : kind === 'monthly' ? 12 : 5;
  const n = count ?? defaultCount;
  if (!isValidPeriodKeyForKind(kind, anchorKey)) return [anchorKey];
  const out: string[] = [];
  for (let i = 0; i < n; i += 1) {
    out.push(shiftPeriodKey(kind, anchorKey, -i));
  }
  return out;
}
