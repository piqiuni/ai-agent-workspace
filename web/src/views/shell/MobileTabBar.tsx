import { Inbox, MessageSquare, Server, Settings, Workflow } from 'lucide-react';
import { useT } from '../../i18n/store';
import type { ActivityId } from './activityRegistry';

export interface MobileTabBarProps {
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
 * Mobile bottom navigation bar (< 768px). Keeps Sessions, Orchestrate, Nodes,
 * Approval inbox, and Settings reachable with >= 44px touch targets and
 * safe-area bottom inset support.
 */
export function MobileTabBar({
  activeActivity,
  onSelectActivity,
  attentionCount,
  inboxLabel,
  inboxOpen = false,
  settingsOpen = false,
  onOpenInbox,
  onOpenSettings,
}: MobileTabBarProps) {
  const { t } = useT();

  const domains: Array<{
    id: ActivityId;
    icon: typeof MessageSquare;
    label: string;
    shortLabel: string;
  }> = [
    {
      id: 'sessions',
      icon: MessageSquare,
      label: t('shell.activity.sessions'),
      shortLabel: t('shell.activity.sessionsShort'),
    },
    {
      id: 'orchestrate',
      icon: Workflow,
      label: t('shell.activity.orchestrate'),
      shortLabel: t('shell.activity.orchestrateShort'),
    },
    {
      id: 'nodes',
      icon: Server,
      label: t('shell.activity.nodes'),
      shortLabel: t('shell.activity.nodesShort'),
    },
  ];

  return (
    <nav className="mobile-tab-bar" aria-label={t('shell.mobileBar.label')}>
      {domains.map((item) => {
        const Glyph = item.icon;
        const active = !inboxOpen && !settingsOpen && activeActivity === item.id;
        return (
          <button
            type="button"
            key={item.id}
            className={`mobile-tab-bar__item${active ? ' is-active' : ''}`}
            data-mobile-tab={item.id}
            aria-label={item.label}
            aria-current={active ? 'page' : undefined}
            title={item.label}
            onClick={() => onSelectActivity(item.id)}
          >
            <Glyph size={18} aria-hidden="true" />
            <span className="mobile-tab-bar__label">{item.shortLabel}</span>
          </button>
        );
      })}

      <button
        type="button"
        className={`mobile-tab-bar__item${inboxOpen ? ' is-active' : ''}`}
        data-mobile-tab="inbox"
        aria-label={inboxLabel}
        aria-pressed={inboxOpen || undefined}
        title={inboxLabel}
        onClick={onOpenInbox}
      >
        <span className="mobile-tab-bar__icon">
          <Inbox size={18} aria-hidden="true" />
          {attentionCount > 0 ? (
            <span className="mobile-tab-bar__badge" aria-hidden="true">
              {attentionCount > 99 ? '99+' : attentionCount}
            </span>
          ) : null}
        </span>
        <span className="mobile-tab-bar__label">{t('shell.mobileBar.inboxShort')}</span>
      </button>

      <button
        type="button"
        className={`mobile-tab-bar__item${settingsOpen ? ' is-active' : ''}`}
        data-mobile-tab="settings"
        aria-label={t('common.label.settings')}
        aria-pressed={settingsOpen || undefined}
        title={t('common.label.settings')}
        onClick={onOpenSettings}
      >
        <Settings size={18} aria-hidden="true" />
        <span className="mobile-tab-bar__label">{t('shell.mobileBar.settingsShort')}</span>
      </button>
    </nav>
  );
}
