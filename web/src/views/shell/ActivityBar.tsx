import { Inbox, Settings } from 'lucide-react';
import { useT } from '../../i18n/store';
import type { ActivityId, ActivityRegistration } from './activityRegistry';

export interface ActivityBarProps {
  activities: readonly ActivityRegistration[];
  activeActivity: ActivityId;
  onSelectActivity: (id: ActivityId) => void;
  attentionCount: number;
  inboxLabel: string;
  inboxOpen?: boolean;
  settingsOpen?: boolean;
  onOpenInbox: () => void;
  onOpenSettings: () => void;
}

/**
 * Desktop 48px leftmost Activity Bar (>= 768px). Hosts top-level registered
 * domains at the top and the two global footer controls (Approval inbox with
 * red badge + Settings) at the bottom.
 */
export function ActivityBar({
  activities,
  activeActivity,
  onSelectActivity,
  attentionCount,
  inboxLabel,
  inboxOpen = false,
  settingsOpen = false,
  onOpenInbox,
  onOpenSettings,
}: ActivityBarProps) {
  const { t } = useT();

  return (
    <aside
      className="activity-bar"
      aria-label={t('shell.activityBar.label')}
      data-tauri-drag-region=""
    >
      <nav
        className="activity-bar__nav"
        aria-label={t('shell.activityBar.domains')}
        data-tauri-drag-region="false"
      >
        {activities.map((item) => {
          const Glyph = item.icon;
          const active = item.id === activeActivity;
          const label = item.labelKey
            ? t(item.labelKey)
            : item.label ?? String(item.id);
          return (
            <button
              type="button"
              key={item.id}
              className={`activity-bar__item${active ? ' is-active' : ''}`}
              data-activity-id={item.id}
              data-tauri-drag-region="false"
              aria-label={label}
              aria-current={active ? 'page' : undefined}
              title={label}
              onClick={() => onSelectActivity(item.id)}
            >
              <Glyph size={18} aria-hidden="true" />
            </button>
          );
        })}
      </nav>

      <div className="activity-bar__spacer" data-tauri-drag-region="" />

      <div className="activity-bar__footer" data-tauri-drag-region="false">
        <button
          type="button"
          className={`activity-bar__item${inboxOpen ? ' is-active' : ''}`}
          data-activity-action="inbox"
          data-tauri-drag-region="false"
          aria-label={inboxLabel}
          aria-pressed={inboxOpen || undefined}
          title={inboxLabel}
          onClick={onOpenInbox}
        >
          <Inbox size={18} aria-hidden="true" />
          {attentionCount > 0 ? (
            <span className="activity-bar__badge" aria-hidden="true">
              {attentionCount > 99 ? '99+' : attentionCount}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          className={`activity-bar__item${settingsOpen ? ' is-active' : ''}`}
          data-activity-action="settings"
          data-tauri-drag-region="false"
          aria-label={t('common.label.settings')}
          aria-pressed={settingsOpen || undefined}
          title={t('common.label.settings')}
          onClick={onOpenSettings}
        >
          <Settings size={18} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}
