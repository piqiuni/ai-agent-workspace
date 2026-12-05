import type { MessageKey } from '../../i18n/types';

export type SettingsGroupId =
  | 'hosts'
  | 'projects'
  | 'mcp-skills'
  | 'general'
  | 'account'
  | 'diagnostics'
  | 'security';

export interface SettingsGroupDefinition {
  id: SettingsGroupId;
  labelKey: MessageKey;
  meta: string;
  /** Stable section identifiers, one per section rendered in this group. */
  sections: readonly string[];
}

export const SETTINGS_GROUPS: readonly SettingsGroupDefinition[] = [
  {
    id: 'hosts',
    labelKey: 'settings.group.hosts',
    meta: '4',
    sections: ['hosts', 'agents', 'provider-auth', 'web-services'],
  },
  {
    id: 'projects',
    labelKey: 'settings.group.projects',
    meta: '1',
    sections: ['projects-workspaces'],
  },
  {
    id: 'mcp-skills',
    labelKey: 'settings.group.mcpSkills',
    meta: '2',
    sections: ['mcp-servers', 'skills-manager'],
  },
  {
    id: 'general',
    labelKey: 'settings.group.general',
    meta: '2',
    sections: ['preferences', 'account'],
  },
  {
    id: 'account',
    labelKey: 'settings.group.account',
    meta: '3',
    sections: ['account-profile', 'github-auth', 'account-sessions'],
  },
  {
    id: 'diagnostics',
    labelKey: 'settings.group.diagnostics',
    meta: '1',
    sections: ['diagnostics'],
  },
  {
    id: 'security',
    labelKey: 'settings.group.security',
    meta: '4',
    sections: ['device-pairing', 'remote-entry', 'labs', 'users'],
  },
];

export const DEFAULT_SETTINGS_GROUP: SettingsGroupId = 'hosts';

export const SETTINGS_SECTION_IDS: readonly string[] = SETTINGS_GROUPS.flatMap(
  (group) => group.sections,
);

export function isSettingsGroupId(value: string | undefined): value is SettingsGroupId {
  return SETTINGS_GROUPS.some((group) => group.id === value);
}

export function settingsGroupDefinition(id: SettingsGroupId): SettingsGroupDefinition {
  return SETTINGS_GROUPS.find((group) => group.id === id) ?? SETTINGS_GROUPS[0]!;
}
