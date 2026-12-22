export interface RunsTimeCopy {
  readonly justNow: string;
  readonly minutesAgo: string;
  readonly hoursAgo: string;
  readonly daysAgo: string;
}

export function formatTemplate(
  template: string,
  values: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match,
  );
}

export function providerDisplayLabel(
  provider: 'codex' | 'claude-code' | 'agy' | 'direct' | null,
): string | null {
  if (!provider) return null;
  if (provider === 'claude-code') return 'Claude';
  if (provider === 'codex') return 'Codex';
  if (provider === 'agy') return 'AGY';
  return 'Direct';
}

export function formatRelativeTimestamp(
  timestamp: number,
  now: number,
  labels: RunsTimeCopy,
): string {
  const elapsed = Math.max(0, now - timestamp);
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return labels.justNow;
  if (minutes < 60) return formatTemplate(labels.minutesAgo, { value: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return formatTemplate(labels.hoursAgo, { value: hours });
  return formatTemplate(labels.daysAgo, { value: Math.floor(hours / 24) });
}
