import { Pin, Plus, Tag } from 'lucide-react';
import type { SessionSummary } from '../lib/api';
import { tagToneIndex } from './AgentProviderBadge';
import { useT } from '../i18n/store';
import '../i18n/uxOverhaulCatalogs';

/**
 * Places pinned sessions first while preserving relative recency/order
 * within pinned and unpinned groups.
 */
export function sortSessionsPinnedFirst<
  T extends { pinned?: boolean; updatedAt?: number | null },
>(list: readonly T[]): T[] {
  if (list.length <= 1) return [...list];
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const item of list) {
    if (item.pinned === true) pinned.push(item);
    else rest.push(item);
  }
  return pinned.length === 0 ? rest : [...pinned, ...rest];
}

export interface SessionPinBadgeProps {
  pinned?: boolean;
  compact?: boolean;
}

export function SessionPinBadge({ pinned, compact = false }: SessionPinBadgeProps) {
  const { t } = useT();
  if (pinned !== true) return null;
  return (
    <span
      className={`session-pin-badge${compact ? ' is-compact' : ''}`}
      data-testid="session-pin-badge"
      title={t('session.marks.pinned')}
      aria-label={t('session.marks.pinned')}
    >
      <Pin size={compact ? 10 : 11} aria-hidden="true" />
    </span>
  );
}

export interface SessionTagPillsProps {
  tags?: readonly string[];
  maxVisible?: number;
  compact?: boolean;
  className?: string;
}

export function SessionTagPills({
  tags,
  maxVisible = 2,
  compact = false,
  className = '',
}: SessionTagPillsProps) {
  if (!tags || tags.length === 0) return null;
  const visible = tags.slice(0, maxVisible);
  const hiddenCount = Math.max(0, tags.length - visible.length);
  return (
    <span
      className={`session-tags session-tags--vivid${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      aria-label={tags.join(', ')}
      title={tags.join(' · ')}
    >
      {visible.map((tag) => (
        <span
          key={tag}
          className={`session-tag session-tag--vivid session-tag--tone-${tagToneIndex(tag)}${compact ? ' is-compact' : ''}`}
          title={tag}
        >
          {tag}
        </span>
      ))}
      {hiddenCount > 0 ? (
        <span
          className={`session-tag session-tag--more${compact ? ' is-compact' : ''}`}
          title={tags.slice(maxVisible).join(', ')}
        >
          {`+${hiddenCount}`}
        </span>
      ) : null}
    </span>
  );
}

export interface SessionTopMetaStripProps {
  hostId: string;
  session: SessionSummary;
  onTogglePin?: (hostId: string, session: SessionSummary, nextPinned: boolean) => void;
  onManageTags?: (hostId: string, session: SessionSummary) => void;
}

/**
 * Slim high-contrast strip rendered at the top of an active conversation so
 * pinned state and colored session tags stay immediately visible and editable.
 */
export function SessionTopMetaStrip({
  hostId,
  session,
  onTogglePin,
  onManageTags,
}: SessionTopMetaStripProps) {
  const { t } = useT();
  const pinned = session.pinned === true;
  const tags = session.tags ?? [];
  if (!onTogglePin && !onManageTags && !pinned && tags.length === 0) return null;

  return (
    <div className="session-top-meta-strip" data-testid="session-top-meta-strip">
      {onTogglePin ? (
        <button
          type="button"
          className={`session-top-meta-btn${pinned ? ' is-pinned' : ''}`}
          data-testid="session-top-pin-btn"
          aria-pressed={pinned}
          title={pinned ? t('session.marks.unpin') : t('session.marks.pin')}
          onClick={() => onTogglePin(hostId, session, !pinned)}
        >
          <Pin size={12} aria-hidden="true" />
          <span>{pinned ? t('session.marks.pinned') : t('session.marks.pin')}</span>
        </button>
      ) : pinned ? (
        <SessionPinBadge pinned />
      ) : null}

      {tags.length > 0 ? (
        <div className="session-top-meta-strip__tags">
          <Tag size={11} aria-hidden="true" className="session-top-meta-strip__tag-icon" />
          <SessionTagPills tags={tags} maxVisible={6} />
        </div>
      ) : null}

      {onManageTags ? (
        <button
          type="button"
          className="session-top-meta-btn session-top-meta-btn--tags"
          data-testid="session-top-tags-btn"
          title={t('session.marks.manageTags')}
          onClick={() => onManageTags(hostId, session)}
        >
          <Plus size={11} aria-hidden="true" />
          <span>{tags.length > 0 ? t('session.marks.editTags') : t('session.marks.addTag')}</span>
        </button>
      ) : null}
    </div>
  );
}
