import {
  FolderKanban,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { SETTINGS_GROUPS, type SettingsGroupId } from './groups';

const GROUP_ICONS: Record<SettingsGroupId, LucideIcon> = {
  hosts: Server,
  projects: FolderKanban,
  general: SlidersHorizontal,
  diagnostics: Wrench,
  security: ShieldCheck,
};

export function SettingsGroupTabs({
  active,
  onSelect,
}: {
  active: SettingsGroupId;
  onSelect: (group: SettingsGroupId) => void;
}) {
  return (
    <div className="settings-groups" role="tablist" aria-label="Settings groups">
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
            aria-label={group.label}
            aria-selected={group.id === active}
            aria-controls="settings-panel"
            onClick={() => onSelect(group.id)}
          >
            <Icon size={13} aria-hidden="true" />
            <span className="settings-group-label">{group.label}</span>
            <span className="settings-group-meta">{group.meta}</span>
          </button>
        );
      })}
    </div>
  );
}
