import { useEffect, useRef } from 'react';
import {
  AppWindow,
  Bell,
  BookOpen,
  FolderKanban,
  GitBranch,
  HardDrive,
  Keyboard,
  Mic,
  Palette,
  Server,
  ServerCog,
  ShieldCheck,
  Smartphone,
  UserRound,
  Users,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { SETTINGS_GROUPS, type SettingsGroupId } from './groups';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import '../../i18n/accountCatalogs';
import '../../i18n/quickWindowCatalogs';

const GROUP_ICONS: Record<SettingsGroupId, LucideIcon> = {
  hosts: Server,
  'provider-accounts': Users,
  projects: FolderKanban,
  'git-worktrees': GitBranch,
  storage: HardDrive,
  mcp: ServerCog,
  skills: BookOpen,
  general: Palette,
  notifications: Bell,
  voice: Mic,
  shortcuts: Keyboard,
  'quick-window': AppWindow,
  account: UserRound,
  diagnostics: Wrench,
  devices: Smartphone,
  security: ShieldCheck,
};

const GROUP_DIVIDERS = new Set<SettingsGroupId>(['general', 'account']);

export function SettingsGroupTabs({
  active,
  onSelect,
  scalePercent,
  versionLabel,
}: {
  active: SettingsGroupId;
  onSelect: (group: SettingsGroupId) => void;
  scalePercent?: number;
  versionLabel?: string | null;
}) {
  const { t } = useT();
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
    });
  }, [active, scalePercent]);
  return (
    <div className="settings-sidebar">
      <div ref={list} className="settings-groups" role="tablist" aria-label={t('common.label.settingsGroups')}>
        {SETTINGS_GROUPS.map((group, index) => {
          const Icon = GROUP_ICONS[group.id];
          const hasDivider = GROUP_DIVIDERS.has(group.id);
          return (
            <button
              type="button"
              key={group.id}
              role="tab"
              id={`settings-group-${group.id}`}
              data-group-divider={hasDivider ? 'true' : undefined}
              className={`settings-group${
                group.id === active ? ' settings-group--active' : ''
              }${hasDivider ? ' settings-group--section-start' : ''}`}
              aria-label={t(group.labelKey)}
              title={group.sublabelKey ? t(group.sublabelKey) : t(group.labelKey)}
              aria-selected={group.id === active}
              aria-controls="settings-panel"
              onKeyDown={(event) => {
                const count = SETTINGS_GROUPS.length;
                let next: number;
                switch (event.key) {
                  case 'Home': next = 0; break;
                  case 'End': next = count - 1; break;
                  case 'ArrowLeft':
                  case 'ArrowUp': next = (index + count - 1) % count; break;
                  case 'ArrowRight':
                  case 'ArrowDown': next = (index + 1) % count; break;
                  default: return;
                }
                event.preventDefault();
                list.current?.querySelectorAll('button')[next]?.focus();
                onSelect(SETTINGS_GROUPS[next]!.id);
              }}
              onClick={() => onSelect(group.id)}
            >
              <Icon size={16} aria-hidden="true" />
              <span className="settings-group-text">
                <span className="settings-group-label">{t(group.labelKey)}</span>
              </span>
            </button>
          );
        })}
      </div>

      <div className="settings-sidebar-footer" data-testid="settings-sidebar-footer">
        {versionLabel ? (
          <div className="settings-sidebar-version" data-testid="settings-sidebar-version">
            <span>{t('settings.sidebar.versionLabel', { version: versionLabel })}</span>
          </div>
        ) : null}
        {scalePercent !== undefined ? (
          <div className="settings-sidebar-scale">
            <span>{t('settings.page.scaleBadge', { percent: scalePercent })}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
