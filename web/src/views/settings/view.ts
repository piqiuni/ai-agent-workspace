import { isSettingsGroupId, type SettingsGroupId } from './groups';
import type { SettingsPanelActions, SettingsPanelSnapshot } from './types';

export type SettingsPanelProps = {
  snapshot: SettingsPanelSnapshot;
  actions: SettingsPanelActions;
};

let pendingSettingsGroup: SettingsGroupId | null = null;
let pendingSettingsSection: string | null = null;

export function setPendingSettingsGroup(group: SettingsGroupId | null): void {
  pendingSettingsGroup = group && isSettingsGroupId(group) ? group : null;
}

export function setPendingSettingsTarget(
  group: SettingsGroupId | null,
  section?: string | null,
): void {
  setPendingSettingsGroup(group);
  pendingSettingsSection = section?.trim() || null;
}

export function consumePendingSettingsGroup(): SettingsGroupId | null {
  const next = pendingSettingsGroup;
  pendingSettingsGroup = null;
  return next;
}

export function consumePendingSettingsSection(): string | null {
  const next = pendingSettingsSection;
  pendingSettingsSection = null;
  return next;
}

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
