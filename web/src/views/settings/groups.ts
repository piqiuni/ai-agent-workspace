import type { MessageKey } from '../../i18n/types';

export type SettingsGroupId =
  | 'hosts'
  | 'provider-accounts'
  | 'projects'
  | 'git-worktrees'
  | 'storage'
  | 'mcp'
  | 'skills'
  | 'general'
  | 'notifications'
  | 'voice'
  | 'shortcuts'
  | 'quick-window'
  | 'account'
  | 'diagnostics'
  | 'devices'
  | 'security';

export interface SettingsGroupDefinition {
  id: SettingsGroupId;
  labelKey: MessageKey;
  descKey: MessageKey;
  /** Optional concise clarifying sublabel shown in the settings navigation sidebar. */
  sublabelKey?: MessageKey;
  meta: string;
  /** Stable section identifiers, one per section rendered in this group. */
  sections: readonly string[];
}

export const SETTINGS_GROUPS: readonly SettingsGroupDefinition[] = [
  {
    id: 'hosts',
    labelKey: 'settings.group.hosts',
    descKey: 'settings.groupDesc.hosts',
    meta: '4',
    sections: ['hosts', 'agents', 'provider-auth', 'web-services'],
  },
  {
    id: 'provider-accounts',
    labelKey: 'settings.group.providerAccounts',
    descKey: 'settings.groupDesc.providerAccounts',
    sublabelKey: 'settings.groupSublabel.providerAccounts',
    meta: '3',
    sections: ['provider-accounts'],
  },
  {
    id: 'projects',
    labelKey: 'settings.group.projects',
    descKey: 'settings.groupDesc.projects',
    meta: '3',
    sections: ['projects-workspaces'],
  },
  {
    id: 'git-worktrees',
    labelKey: 'settings.group.gitWorktrees',
    descKey: 'settings.groupDesc.gitWorktrees',
    meta: '2',
    sections: ['git-preferences', 'worktrees-manager'],
  },
  {
    id: 'storage',
    labelKey: 'settings.group.storage',
    descKey: 'settings.groupDesc.storage',
    meta: '1',
    sections: ['device-storage'],
  },
  {
    id: 'mcp',
    labelKey: 'settings.group.mcp',
    descKey: 'settings.groupDesc.mcp',
    meta: '1',
    sections: ['mcp-servers'],
  },
  {
    id: 'skills',
    labelKey: 'settings.group.skills',
    descKey: 'settings.groupDesc.skills',
    meta: '1',
    sections: ['skills-manager'],
  },
  {
    id: 'general',
    labelKey: 'settings.group.general',
    descKey: 'settings.groupDesc.general',
    meta: '1',
    sections: ['preferences'],
  },
  {
    id: 'notifications',
    labelKey: 'settings.group.notifications',
    descKey: 'settings.groupDesc.notifications',
    meta: '2',
    sections: ['notifications'],
  },
  {
    id: 'voice',
    labelKey: 'settings.group.voice',
    descKey: 'settings.groupDesc.voice',
    meta: '2',
    sections: ['voice-input', 'voice-duplex'],
  },
  {
    id: 'shortcuts',
    labelKey: 'settings.group.shortcuts',
    descKey: 'settings.groupDesc.shortcuts',
    meta: '3',
    sections: ['shortcuts'],
  },
  {
    id: 'quick-window',
    labelKey: 'settings.group.quickWindow',
    descKey: 'settings.groupDesc.quickWindow',
    meta: '3',
    sections: ['quick-window-hotkey', 'quick-window-behavior', 'quick-window-history'],
  },
  {
    id: 'account',
    labelKey: 'settings.group.account',
    descKey: 'settings.groupDesc.account',
    sublabelKey: 'settings.groupSublabel.account',
    meta: '3',
    sections: ['account-profile', 'github-auth', 'account-sessions'],
  },
  {
    id: 'diagnostics',
    labelKey: 'settings.group.diagnostics',
    descKey: 'settings.groupDesc.diagnostics',
    meta: '1',
    sections: ['diagnostics'],
  },
  {
    id: 'devices',
    labelKey: 'settings.group.devices',
    descKey: 'settings.groupDesc.devices',
    meta: '1',
    sections: ['device-pairing'],
  },
  {
    id: 'security',
    labelKey: 'settings.group.security',
    descKey: 'settings.groupDesc.security',
    meta: '5',
    sections: ['remote-entry', 'sovrel-relay-config', 'automation-policy', 'labs', 'users'],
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
