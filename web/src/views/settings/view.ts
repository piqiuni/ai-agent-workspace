import type { SettingsPanelActions, SettingsPanelSnapshot } from './types';

export type SettingsPanelProps = {
  snapshot: SettingsPanelSnapshot;
  actions: SettingsPanelActions;
};

export const TELEMETRY_LABELS: Record<string, string> = {
  fresh: 'Fresh',
  stale: 'Stale',
  offline: 'Offline',
  unsupported: 'Unsupported',
  error: 'Error',
};

export function shortVersion(value: string | null): string {
  return value ? value.split(/\s+/)[0] ?? value : '';
}
