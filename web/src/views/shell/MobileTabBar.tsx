import type { Ref } from 'react';
import {
  Inbox,
  MessageSquare,
  MoreHorizontal,
  Server,
  Workflow,
} from 'lucide-react';
import { useT } from '../../i18n/store';
import type { ActivityId } from './activityRegistry';

export const MOBILE_PRIMARY_DOMAINS: readonly ActivityId[] = Object.freeze([
  'sessions',
  'orchestrate',
  'nodes',
]);

export function isMobileMoreActive({
  activeActivity,
  inboxOpen = false,
  settingsOpen = false,
  moreOpen = false,
}: {
  activeActivity: ActivityId;
  inboxOpen?: boolean;
  settingsOpen?: boolean;
  moreOpen?: boolean;
}): boolean {
  if (moreOpen || settingsOpen) return true;
  if (inboxOpen) return false;
  return !MOBILE_PRIMARY_DOMAINS.includes(activeActivity);
}

export interface MobileTabBarProps {
  activeActivity: ActivityId;
  onSelectActivity: (id: ActivityId) => void;
  attentionCount: number;
  inboxLabel: string;
  inboxOpen?: boolean;
  settingsOpen?: boolean;
  moreOpen?: boolean;
  onOpenInbox: () => void;
  onOpenMore?: () => void;
  /** @deprecated Replaced by MobileMoreSheet; kept optional for compatibility. */
  onOpenSettings?: () => void;
  moreButtonRef?: Ref<HTMLButtonElement>;
}

/**
 * Mobile bottom navigation bar (< 768px). Keeps 5 equal-width keys: Sessions,
 * Orchestrate, Nodes, Approval inbox, and More (opening MobileMoreSheet for
 * Usage, Plugins & Collab, and Settings) with >= 44px touch targets and
 * safe-area bottom inset support.
 */
export function MobileTabBar({
  activeActivity,
  onSelectActivity,
  attentionCount,
  inboxLabel,
  inboxOpen = false,
  settingsOpen = false,
  moreOpen = false,
  onOpenInbox,
  onOpenMore,
  onOpenSettings,
  moreButtonRef,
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

  const moreActive = isMobileMoreActive({
    activeActivity,
    inboxOpen,
    settingsOpen,
    moreOpen,
  });

  const handleMoreClick = () => {
    if (onOpenMore) {
      onOpenMore();
      return;
    }
    onOpenSettings?.();
  };

  return (
    <nav className="mobile-tab-bar" aria-label={t('shell.mobileBar.label')}>
      {domains.map((item) => {
        const Glyph = item.icon;
        const active =
          !inboxOpen && !settingsOpen && !moreOpen && activeActivity === item.id;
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
        className={`mobile-tab-bar__item${inboxOpen && !moreOpen ? ' is-active' : ''}`}
        data-mobile-tab="inbox"
        aria-label={inboxLabel}
        aria-pressed={(inboxOpen && !moreOpen) || undefined}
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
        ref={moreButtonRef}
        type="button"
        className={`mobile-tab-bar__item${moreActive ? ' is-active' : ''}`}
        data-mobile-tab="more"
        aria-label={t('shell.mobileMore.open')}
        aria-haspopup="dialog"
        aria-expanded={moreOpen}
        aria-controls={moreOpen ? 'mobile-more-sheet' : undefined}
        title={t('shell.mobileMore.title')}
        onClick={handleMoreClick}
      >
        <MoreHorizontal size={18} aria-hidden="true" />
        <span className="mobile-tab-bar__label">{t('shell.mobileBar.moreShort')}</span>
      </button>
    </nav>
  );
}
