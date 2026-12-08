import {
  AppWindow,
  Blocks,
  FolderKanban,
  GitBranch,
  HardDrive,
  Keyboard,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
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
  'mcp-skills': Blocks,
  general: SlidersHorizontal,
  shortcuts: Keyboard,
  'quick-window': AppWindow,
  account: UserRound,
  diagnostics: Wrench,
  security: ShieldCheck,
};

export function SettingsGroupTabs({
  active,
  onSelect,
  scalePercent,
}: {
  active: SettingsGroupId;
  onSelect: (group: SettingsGroupId) => void;
  scalePercent?: number;
}) {
  const { t } = useT();
  return (
    <div className="settings-sidebar">
      <div className="settings-groups" role="tablist" aria-label={t('common.label.settingsGroups')}>
        {SETTINGS_GROUPS.map((group) => {
          const Icon = GROUP_ICONS[group.id];
          return (
            <button
              type="button"
              key={group.id}
              role="tab"
              id={`settings-group-${group.id}`}
              className={`settings-group${
                group.id === active ? ' settings-group--active' : ''
              }`}
              aria-label={t(group.labelKey)}
              aria-selected={group.id === active}
              aria-controls="settings-panel"
              onClick={() => onSelect(group.id)}
            >
              <Icon size={14} aria-hidden="true" />
              <span className="settings-group-label">{t(group.labelKey)}</span>
              <span className="settings-group-meta">{group.meta}</span>
            </button>
          );
        })}
      </div>

      <div className="settings-sidebar-footer" aria-hidden="true">
        {scalePercent !== undefined ? (
          <div className="settings-sidebar-scale">
            <span>{t('settings.page.scaleBadge', { percent: scalePercent })}</span>
          </div>
        ) : null}
        <div className="settings-sidebar-slot">
          <Sparkles size={12} aria-hidden="true" />
          <span>{t('settings.page.extensionSlots')}</span>
        </div>
      </div>
    </div>
  );
}
