const formatters = new Map<string, Intl.DateTimeFormat>();
export function validZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 100) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
}
export function zoneOrUtc(value?: string): string { return validZone(value) ? value : 'UTC'; }
export function validDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const instant = Date.parse(`${value}T12:00:00Z`);
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === value;
}
export function calendarDay(value: string | null | undefined, zone = 'UTC'): string | null {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return validDay(value) ? value : null;
  // An instant must have an explicit offset; browser-local parsing would change project dates.
  if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  if (!validDay(value.slice(0, 10))) return null;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return null;
  const timeZone = zoneOrUtc(zone);
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    if (formatters.size >= 128) formatters.clear();
    formatters.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(instant);
  const get = (type: string) => parts.find(part => part.type === type)!.value;
  return `${get('year').padStart(4, '0')}-${get('month')}-${get('day')}`;
}
export function isOverdue(value: string | null | undefined, now: number, zone?: string): boolean {
  if (!value || !Number.isFinite(now)) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const day = calendarDay(value, zone), today = calendarDay(new Date(now).toISOString(), zone);
    return !!day && !!today && day < today;
  }
  return calendarDay(value, zone) !== null && Date.parse(value) < now;
}
export function addDays(day: string, amount: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}
export function windowDays(anchor: string, scale: 'week' | 'month'): string[] {
  const safe = validDay(anchor) ? anchor : '2026-01-01';
  let first = safe;
  if (scale === 'month') first = `${safe.slice(0, 7)}-01`;
  const weekDay = new Date(`${first}T12:00:00Z`).getUTCDay();
  first = addDays(first, -((weekDay + 6) % 7));
  return Array.from({ length: scale === 'week' ? 7 : 42 }, (_, i) => addDays(first, i));
}
export function moveWindow(anchor: string, scale: 'week' | 'month', direction: number): string {
  if (scale === 'week') return addDays(anchor, direction * 7);
  const date = new Date(`${anchor.slice(0, 7)}-01T12:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + direction);
  return date.toISOString().slice(0, 10);
}
