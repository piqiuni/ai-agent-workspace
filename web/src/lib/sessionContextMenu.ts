import type { SessionSummary } from './api';
import type { ContextMenuItem } from './contextMenu';
import { archiveAncestors, archiveOriginUnresolved } from './sessionArchive';
import { buildSessionDeepLink } from './sessionDeepLinks';
import {
  hasBlockingModalOverlay,
  isEditableTarget,
  isImeComposing,
  type ShortcutKeyInput,
} from './shortcuts';
import {
  getEffectiveShortcutCombo,
  loadCustomShortcuts,
  matchesKeyCombo,
  parseKeyCombo,
  type CustomShortcutId,
  type CustomShortcutMap,
} from './customShortcuts';
import type { Translator } from '../i18n/store';

export const SOVREL_FORK_SESSION_EVENT = 'sovrel:fork-session';

export interface ForkSessionEventDetail {
  hostId?: string | null;
  session?: SessionSummary | null;
  mode?: 'standard' | 'worktree';
}

export interface SessionContextMenuHandlers {
  onOpenSession?: (hostId: string, session: SessionSummary) => void;
  onOpenSessionInSplit?: (hostId: string, session: SessionSummary) => void;
  onOpenSessionInNewWindow?: (hostId: string, session: SessionSummary) => void;
  onCopyDeepLink?: (hostId: string, session: SessionSummary) => void;
  onRenameSession?: (hostId: string, session: SessionSummary) => void;
  onAutoNameSession?: (hostId: string, session: SessionSummary) => void;
  onToggleUnread?: (
    hostId: string,
    session: SessionSummary,
    nextUnread: boolean,
  ) => void;
  onTogglePin?: (
    hostId: string,
    session: SessionSummary,
    nextPinned: boolean,
  ) => void;
  onManageTags?: (hostId: string, session: SessionSummary) => void;
  onForkSession?: (hostId: string, session: SessionSummary) => void;
  onToggleArchive?: (
    hostId: string,
    session: SessionSummary,
    archived: boolean,
  ) => void;
}

export type SessionKeyboardAction =
  | 'open'
  | 'split'
  | 'copy-link'
  | 'rename'
  | 'toggle-unread'
  | 'toggle-pin'
  | 'manage-tags'
  | 'fork'
  | 'toggle-archive';

export interface BuildSessionContextMenuOptions {
  hostId: string;
  session: SessionSummary;
  isUnread: boolean;
  handlers: SessionContextMenuHandlers;
  t: Translator['t'];
  includeOpen?: boolean;
  includeSplit?: boolean;
  includeNewWindow?: boolean;
}

export function buildSessionContextMenuItems({
  hostId,
  session,
  isUnread,
  handlers,
  t,
  includeOpen = true,
  includeSplit = true,
  includeNewWindow = true,
}: BuildSessionContextMenuOptions): ContextMenuItem[] {
  const deepLink = buildSessionDeepLink(session);
  const archived = session.archived === true;
  const inheritedArchive =
    archived &&
    (archiveAncestors(session).length > 0 || archiveOriginUnresolved(session));

  const items: ContextMenuItem[] = [];

  if (includeOpen && handlers.onOpenSession) {
    items.push({
      id: 'session-open',
      label: t('common.contextMenu.openSession'),
      shortcut: 'Enter',
      icon: 'folder-open',
      onSelect: () => handlers.onOpenSession?.(hostId, session),
    });
  }

  if (includeSplit && handlers.onOpenSessionInSplit) {
    items.push({
      id: 'session-open-split',
      label: t('common.contextMenu.openInSplit'),
      shortcut: 'Ctrl+Enter',
      icon: 'columns',
      onSelect: () => handlers.onOpenSessionInSplit?.(hostId, session),
    });
  }

  if (includeNewWindow && handlers.onOpenSessionInNewWindow) {
    items.push({
      id: 'session-open-new-window',
      label: t('common.contextMenu.openInNewWindow'),
      icon: 'external-link',
      onSelect: () => handlers.onOpenSessionInNewWindow?.(hostId, session),
    });
  }

  if (items.length > 0) {
    items.push({ kind: 'separator', id: 'session-open-sep' });
  }

  const custom = loadCustomShortcuts();

  if (handlers.onCopyDeepLink) {
    items.push({
      id: 'session-copy-link',
      label: t(deepLink.labelKey),
      shortcut: getEffectiveShortcutCombo('copy-link', custom),
      icon: 'link',
      onSelect: () => handlers.onCopyDeepLink?.(hostId, session),
    });
  }

  if (handlers.onRenameSession) {
    items.push({
      id: 'session-rename',
      label: t('common.contextMenu.renameSession'),
      shortcut: getEffectiveShortcutCombo('rename', custom),
      icon: 'pencil',
      onSelect: () => handlers.onRenameSession?.(hostId, session),
    });
  }

  if (handlers.onAutoNameSession) {
    items.push({
      id: 'session-auto-name',
      label: t('common.contextMenu.autoNameSession'),
      icon: 'sparkles',
      onSelect: () => handlers.onAutoNameSession?.(hostId, session),
    });
  }

  if (handlers.onToggleUnread) {
    items.push({
      id: 'session-toggle-unread',
      label: isUnread
        ? t('common.contextMenu.markRead')
        : t('common.contextMenu.markUnread'),
      shortcut: getEffectiveShortcutCombo('toggle-unread', custom),
      icon: isUnread ? 'mail-open' : 'mail-unread',
      onSelect: () => handlers.onToggleUnread?.(hostId, session, !isUnread),
    });
  }

  if (handlers.onTogglePin) {
    const pinned = session.pinned === true;
    items.push({
      id: 'session-toggle-pin',
      label: pinned ? t('session.marks.unpin') : t('session.marks.pin'),
      icon: pinned ? 'pin-off' : 'pin',
      onSelect: () => handlers.onTogglePin?.(hostId, session, !pinned),
    });
  }

  if (handlers.onManageTags) {
    items.push({
      id: 'session-manage-tags',
      label: t('common.contextMenu.manageTags'),
      shortcut: getEffectiveShortcutCombo('manage-tags', custom),
      icon: 'tag',
      onSelect: () => handlers.onManageTags?.(hostId, session),
    });
  }

  if (handlers.onForkSession || handlers.onToggleArchive) {
    items.push({ kind: 'separator', id: 'session-lifecycle-sep' });
  }

  if (handlers.onForkSession) {
    items.push({
      id: 'session-fork',
      label: t('common.contextMenu.forkSession'),
      shortcut: getEffectiveShortcutCombo('fork', custom),
      icon: 'git-branch',
      onSelect: () => handlers.onForkSession?.(hostId, session),
    });
  }

  if (handlers.onToggleArchive) {
    items.push({
      id: 'session-toggle-archive',
      label: archived
        ? t('common.contextMenu.unarchiveSession')
        : t('common.contextMenu.archiveSession'),
      shortcut: getEffectiveShortcutCombo('toggle-archive', custom),
      icon: archived ? 'archive-restore' : 'archive',
      danger: !archived,
      disabled: inheritedArchive,
      onSelect: () => handlers.onToggleArchive?.(hostId, session, !archived),
    });
  }

  return items;
}

const CUSTOMIZABLE_SESSION_ACTIONS: readonly {
  id: CustomShortcutId;
  action: SessionKeyboardAction;
}[] = [
  { id: 'copy-link', action: 'copy-link' },
  { id: 'rename', action: 'rename' },
  { id: 'toggle-unread', action: 'toggle-unread' },
  { id: 'manage-tags', action: 'manage-tags' },
  { id: 'fork', action: 'fork' },
  { id: 'toggle-archive', action: 'toggle-archive' },
];

export function resolveSessionKeyboardAction(
  event: ShortcutKeyInput,
  options: {
    allowSingleKey?: boolean;
    modalOpen?: boolean;
    customShortcuts?: CustomShortcutMap;
  } = {},
): SessionKeyboardAction | null {
  if (event.defaultPrevented || event.repeat || isImeComposing(event)) return null;
  if (options.modalOpen || hasBlockingModalOverlay()) return null;
  if (isEditableTarget(event.target)) return null;

  const primary = Boolean(event.ctrlKey || event.metaKey);
  const shift = Boolean(event.shiftKey);
  const alt = Boolean(event.altKey);
  const key = event.key.toLowerCase();
  const allowSingleKey = options.allowSingleKey !== false;
  const custom = options.customShortcuts ?? loadCustomShortcuts();

  // Check explicitly customized session shortcuts first.
  for (const entry of CUSTOMIZABLE_SESSION_ACTIONS) {
    const override = custom[entry.id];
    if (!override) continue;
    const parsed = parseKeyCombo(override);
    if (!parsed) continue;
    const isSingleKey = !parsed.primary && !parsed.alt && !parsed.shift && parsed.key.length === 1;
    if (isSingleKey && !allowSingleKey) continue;
    if (matchesKeyCombo(event, override)) return entry.action;
  }

  if (primary && !shift && !alt && event.key === 'Enter') {
    return 'split';
  }
  if (!custom['copy-link'] && primary && shift && !alt && (key === 'l' || event.code === 'KeyL')) {
    return 'copy-link';
  }
  if (!custom.fork && primary && shift && !alt && (key === 'b' || event.code === 'KeyB')) {
    return 'fork';
  }
  if (!custom.rename && !primary && !shift && !alt && event.key === 'F2') {
    return 'rename';
  }

  if (!allowSingleKey || primary || shift || alt) return null;

  if (event.key === 'Enter') return 'open';
  if (!custom['toggle-unread'] && (key === 'u' || event.code === 'KeyU')) return 'toggle-unread';
  if (!custom['manage-tags'] && (key === 't' || event.code === 'KeyT')) return 'manage-tags';
  if (!custom['toggle-archive'] && event.key === 'Delete') return 'toggle-archive';

  return null;
}

export function dispatchSessionKeyboardAction(
  action: SessionKeyboardAction,
  hostId: string,
  session: SessionSummary,
  isUnread: boolean,
  handlers: SessionContextMenuHandlers,
): boolean {
  switch (action) {
    case 'open':
      if (!handlers.onOpenSession) return false;
      handlers.onOpenSession(hostId, session);
      return true;
    case 'split':
      if (!handlers.onOpenSessionInSplit) return false;
      handlers.onOpenSessionInSplit(hostId, session);
      return true;
    case 'copy-link':
      if (!handlers.onCopyDeepLink) return false;
      handlers.onCopyDeepLink(hostId, session);
      return true;
    case 'rename':
      if (!handlers.onRenameSession) return false;
      handlers.onRenameSession(hostId, session);
      return true;
    case 'toggle-unread':
      if (!handlers.onToggleUnread) return false;
      handlers.onToggleUnread(hostId, session, !isUnread);
      return true;
    case 'toggle-pin':
      if (!handlers.onTogglePin) return false;
      handlers.onTogglePin(hostId, session, session.pinned !== true);
      return true;
    case 'manage-tags':
      if (!handlers.onManageTags) return false;
      handlers.onManageTags(hostId, session);
      return true;
    case 'fork':
      if (!handlers.onForkSession) return false;
      handlers.onForkSession(hostId, session);
      return true;
    case 'toggle-archive': {
      if (!handlers.onToggleArchive) return false;
      const archived = session.archived === true;
      const inherited =
        archived &&
        (archiveAncestors(session).length > 0 || archiveOriginUnresolved(session));
      if (inherited) return false;
      handlers.onToggleArchive(hostId, session, !archived);
      return true;
    }
  }
}
