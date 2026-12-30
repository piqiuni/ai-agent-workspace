import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArchiveRestore,
  CheckSquare,
  ClipboardPaste,
  Code2,
  Columns2,
  Command,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Folder,
  FolderOpen,
  GitBranch,
  Image as ImageIcon,
  Link2,
  Mail,
  MailOpen,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Scissors,
  Settings,
  ShieldCheck,
  Sparkles,
  SquareTerminal,
  Tag,
  X,
} from 'lucide-react';
import { useT, type Translator } from '../i18n/store';
import {
  SOVREL_CONTEXT_MENU_EVENT,
  SOVREL_FILE_CONTEXT_ACTION_EVENT,
  SOVREL_OPEN_COMMAND_PALETTE_EVENT,
  SOVREL_REFRESH_VIEW_EVENT,
  buildFileContextMenuItems,
  clampContextMenuPosition,
  extractCodeBlockText,
  extractMessageText,
  findNextEnabledIndex,
  isItemEnabled,
  isPasswordInput,
  isTextEditableElement,
  matchContextMenuShortcut,
  normalizeContextMenuItems,
  readEditableSelection,
  replaceEditableTextSelection,
  shouldBypassDesktopContextMenu,
  type ContextMenuCustomEventDetail,
  type ContextMenuIconId,
  type ContextMenuItem,
  type FileContextActionDetail,
  type FileContextTarget,
} from '../lib/contextMenu';
import { desktopBridge, isAllowedExternalUrl } from '../lib/desktop';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../styles/components/32-context-menu.css');
}

export interface ContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  items: readonly ContextMenuItem[];
  onClose: () => void;
  ariaLabel?: string;
}

const ICON_COMPONENTS = {
  copy: Copy,
  scissors: Scissors,
  clipboard: ClipboardPaste,
  'check-square': CheckSquare,
  code: Code2,
  message: MessageSquare,
  link: Link2,
  'external-link': ExternalLink,
  command: Command,
  refresh: RefreshCw,
  x: X,
  columns: Columns2,
  folder: Folder,
  'folder-open': FolderOpen,
  pencil: Pencil,
  'mail-unread': Mail,
  'mail-open': MailOpen,
  tag: Tag,
  'git-branch': GitBranch,
  archive: Archive,
  'archive-restore': ArchiveRestore,
  eye: Eye,
  download: Download,
  image: ImageIcon,
  pin: Pin,
  'pin-off': PinOff,
  'shield-check': ShieldCheck,
  terminal: SquareTerminal,
  settings: Settings,
  sparkles: Sparkles,
} as const;

function MenuIcon({ icon }: { icon?: ContextMenuIconId }): JSX.Element | null {
  if (!icon || icon === 'none') return null;
  const Icon = ICON_COMPONENTS[icon];
  return (
    <span className="desktop-context-menu__icon" aria-hidden="true">
      <Icon size={13} />
    </span>
  );
}

export function ContextMenu({
  open,
  x,
  y,
  items,
  onClose,
  ariaLabel,
}: ContextMenuProps): JSX.Element | null {
  const { t } = useT();
  const normalized = normalizeContextMenuItems(items);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: x,
    top: y,
  });

  useEffect(() => {
    if (!open) return;
    setActiveIndex(findNextEnabledIndex(normalized, -1, 'first'));
  }, [open, x, y, items]);

  useLayoutEffect(() => {
    if (!open) return;
    const node = menuRef.current;
    const width = node?.offsetWidth || 210;
    const height = node?.offsetHeight || Math.max(44, normalized.length * 32 + 12);
    const viewportWidth =
      typeof window !== 'undefined' ? window.innerWidth : 1280;
    const viewportHeight =
      typeof window !== 'undefined' ? window.innerHeight : 720;
    setCoords(
      clampContextMenuPosition({
        x,
        y,
        menuWidth: width,
        menuHeight: height,
        viewportWidth,
        viewportHeight,
      }),
    );
  }, [open, x, y, normalized.length]);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.focus({ preventScroll: true });
    const onPointerDown = (event: Event) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && menuRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    const onDismiss = () => onClose();
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onDismiss);
    window.addEventListener('resize', onDismiss);
    window.addEventListener('scroll', onDismiss, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onDismiss);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener('scroll', onDismiss, true);
    };
  }, [open, onClose]);

  const triggerItem = useCallback(
    (item: ContextMenuItem) => {
      if (!isItemEnabled(item)) return;
      onClose();
      void Promise.resolve(item.onSelect()).catch(() => {});
    },
    [onClose],
  );

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((current) => findNextEnabledIndex(normalized, current, 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((current) => findNextEnabledIndex(normalized, current, -1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(findNextEnabledIndex(normalized, -1, 'first'));
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(findNextEnabledIndex(normalized, -1, 'last'));
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const target = normalized[activeIndex];
      if (target) triggerItem(target);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    } else {
      const matched = normalized.find(
        (item) =>
          item.kind !== 'separator' &&
          isItemEnabled(item) &&
          matchContextMenuShortcut(event, item.shortcut),
      );
      if (matched && matched.kind !== 'separator') {
        event.preventDefault();
        event.stopPropagation();
        triggerItem(matched);
      }
    }
  };

  if (!open || normalized.length === 0) return null;

  const menuNode = (
    <div
      ref={menuRef}
      className="desktop-context-menu"
      role="menu"
      tabIndex={-1}
      aria-label={ariaLabel ?? t('common.contextMenu.ariaLabel')}
      data-testid="desktop-context-menu"
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      onKeyDown={onMenuKeyDown}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {normalized.map((item, index) => {
        if (item.kind === 'separator') {
          return (
            <div
              key={item.id}
              className="desktop-context-menu__separator"
              role="separator"
            />
          );
        }
        const active = index === activeIndex && !item.disabled;
        const className = [
          'desktop-context-menu__item',
          active ? 'is-active' : '',
          item.danger ? 'desktop-context-menu__item--danger' : '',
        ]
          .filter(Boolean)
          .join(' ');
        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            className={className}
            disabled={item.disabled}
            aria-disabled={item.disabled || undefined}
            data-context-action={item.id}
            onMouseEnter={() => {
              if (!item.disabled) setActiveIndex(index);
            }}
            onClick={() => triggerItem(item)}
          >
            <MenuIcon icon={item.icon} />
            <span className="desktop-context-menu__label">{item.label}</span>
            {item.shortcut ? (
              <span className="desktop-context-menu__shortcut">{item.shortcut}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(menuNode, document.body);
  }
  return menuNode;
}

async function safeCopyText(text: string): Promise<void> {
  if (!text) return;
  try {
    await desktopBridge.copyText(text);
  } catch {
    /* clipboard unavailable */
  }
}

async function safeReadClipboardText(): Promise<string> {
  try {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
    if (!clipboard || typeof clipboard.readText !== 'function') return '';
    return await clipboard.readText();
  } catch {
    return '';
  }
}

function dispatchOpenCommandPalette(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(SOVREL_OPEN_COMMAND_PALETTE_EVENT));
}

function dispatchRefreshView(): void {
  if (typeof window === 'undefined') return;
  const event = new CustomEvent(SOVREL_REFRESH_VIEW_EVENT, { cancelable: true });
  const notCancelled = window.dispatchEvent(event);
  if (notCancelled) {
    window.location.reload();
  }
}

function dispatchFileContextAction(detail: FileContextActionDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<FileContextActionDetail>(SOVREL_FILE_CONTEXT_ACTION_EVENT, {
      detail,
    }),
  );
}

function normalizeFileMediaKind(value: string | null): FileContextTarget['mediaKind'] {
  if (value === 'image' || value === 'video' || value === 'audio' || value === 'file') {
    return value;
  }
  return null;
}

export function extractFileContextTarget(element: Element | null): FileContextTarget | null {
  const fileEl = element?.closest('[data-local-path], [data-media-url]') ?? null;
  if (!fileEl) return null;
  const path = fileEl.getAttribute('data-local-path')?.trim() || null;
  const mediaUrl = fileEl.getAttribute('data-media-url')?.trim() || null;
  if (!path && !mediaUrl) return null;
  const mediaToken = fileEl.getAttribute('data-media-token')?.trim() || null;
  const mediaKind = normalizeFileMediaKind(fileEl.getAttribute('data-media-kind'));
  const name =
    fileEl.getAttribute('data-media-name')?.trim() ||
    fileEl.getAttribute('title')?.trim() ||
    null;
  const hostId = fileEl.closest('[data-host-id]')?.getAttribute('data-host-id')?.trim() || null;
  const cwd =
    fileEl.closest('[data-session-cwd]')?.getAttribute('data-session-cwd')?.trim() || null;
  const workspaceId =
    fileEl.closest('[data-workspace-id]')?.getAttribute('data-workspace-id')?.trim() || null;
  return { path, mediaUrl, mediaToken, mediaKind, name, hostId, cwd, workspaceId };
}

function buildEditableItems(
  editable: HTMLInputElement | HTMLTextAreaElement | HTMLElement,
  t: Translator['t'],
): ContextMenuItem[] {
  const isNativeField =
    editable.tagName.toUpperCase() === 'INPUT' ||
    editable.tagName.toUpperCase() === 'TEXTAREA';
  const field = isNativeField
    ? (editable as HTMLInputElement | HTMLTextAreaElement)
    : null;
  const password = isPasswordInput(editable);
  const readOnly = Boolean(field?.readOnly || field?.disabled);
  const selectedText = field
    ? readEditableSelection(field)
    : String(window.getSelection?.()?.toString() ?? '');
  const hasSelection = selectedText.length > 0;

  return [
    {
      id: 'edit-copy',
      label: t('common.contextMenu.copy'),
      shortcut: 'Ctrl+C',
      icon: 'copy',
      disabled: password || !hasSelection,
      onSelect: async () => {
        if (!password && selectedText) await safeCopyText(selectedText);
      },
    },
    {
      id: 'edit-cut',
      label: t('common.contextMenu.cut'),
      shortcut: 'Ctrl+X',
      icon: 'scissors',
      disabled: password || readOnly || !hasSelection,
      onSelect: async () => {
        if (password || readOnly || !selectedText) return;
        await safeCopyText(selectedText);
        if (field) {
          replaceEditableTextSelection(field, '');
        } else {
          document.execCommand?.('delete');
        }
      },
    },
    {
      id: 'edit-paste',
      label: t('common.contextMenu.paste'),
      shortcut: 'Ctrl+V',
      icon: 'clipboard',
      disabled: readOnly,
      onSelect: async () => {
        if (readOnly) return;
        const text = await safeReadClipboardText();
        if (!text) return;
        if (field) {
          replaceEditableTextSelection(field, text);
        } else {
          editable.focus();
          document.execCommand?.('insertText', false, text);
        }
      },
    },
    { kind: 'separator', id: 'edit-sep' },
    {
      id: 'edit-select-all',
      label: t('common.contextMenu.selectAll'),
      shortcut: 'Ctrl+A',
      icon: 'check-square',
      onSelect: () => {
        editable.focus();
        if (field) {
          field.select();
        } else {
          const range = document.createRange();
          range.selectNodeContents(editable);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
      },
    },
  ];
}

function buildContextMenuItemsForEvent(
  event: MouseEvent,
  t: Translator['t'],
): ContextMenuItem[] {
  const rawTarget = event.target;
  const element =
    rawTarget instanceof Element
      ? rawTarget
      : rawTarget instanceof Node
        ? rawTarget.parentElement
        : null;

  const contextHost = element?.closest('[data-context-type], [data-context-menu]') ?? null;
  const contextType =
    contextHost?.getAttribute('data-context-type') ??
    contextHost?.getAttribute('data-context-menu') ??
    null;
  const contextId = contextHost?.getAttribute('data-context-id') ?? null;
  const contextLabel = contextHost?.getAttribute('data-context-label') ?? null;
  const contextPath = contextHost?.getAttribute('data-context-path') ?? null;

  const customState: { items: ContextMenuItem[] | null } = { items: null };
  const appendedItems: ContextMenuItem[] = [];
  const detail: ContextMenuCustomEventDetail = {
    x: event.clientX,
    y: event.clientY,
    target: rawTarget,
    contextType,
    contextId,
    contextLabel,
    contextPath,
    setItems: (next) => {
      customState.items = [...next];
    },
    appendItems: (extra) => {
      appendedItems.push(...extra);
    },
  };

  const dispatchTarget = element ?? window;
  dispatchTarget.dispatchEvent(
    new CustomEvent<ContextMenuCustomEventDetail>(SOVREL_CONTEXT_MENU_EVENT, {
      bubbles: true,
      cancelable: true,
      detail,
    }),
  );

  if (customState.items && customState.items.length > 0) {
    return normalizeContextMenuItems(
      appendedItems.length > 0
        ? [...customState.items, { kind: 'separator', id: 'custom-sep' }, ...appendedItems]
        : customState.items,
    );
  }

  const editableCandidate =
    element?.closest('input, textarea, [contenteditable="true"], [contenteditable=""]') ??
    element;
  if (editableCandidate && isTextEditableElement(editableCandidate)) {
    return normalizeContextMenuItems([...buildEditableItems(editableCandidate, t), ...appendedItems]);
  }

  const fileTarget = extractFileContextTarget(element);
  if (fileTarget) {
    const fileItems = buildFileContextMenuItems(
      fileTarget,
      {
        preview: t('common.contextMenu.previewInRightPane'),
        openDefault: t('common.contextMenu.openWithDefaultApp'),
        revealInFolder: t('common.contextMenu.revealInFolder'),
        copyPath: t('common.contextMenu.copyPath'),
        copyImage: t('common.contextMenu.copyImage'),
        downloadFile: t('common.contextMenu.downloadFile'),
      },
      dispatchFileContextAction,
    );
    if (fileItems.length > 0) {
      const transcriptItem = element?.closest('.transcript-item') ?? null;
      if (transcriptItem) {
        const messageText = extractMessageText(transcriptItem);
        fileItems.push(
          { kind: 'separator', id: 'file-msg-sep' },
          {
            id: 'message-copy',
            label: t('common.contextMenu.copyMessage'),
            icon: 'message',
            disabled: !messageText,
            onSelect: () => safeCopyText(messageText),
          },
        );
      }
      return normalizeContextMenuItems([...fileItems, ...appendedItems]);
    }
  }

  const selectionText = String(window.getSelection?.()?.toString() ?? '').trim();
  const items: ContextMenuItem[] = [];

  if (selectionText) {
    items.push({
      id: 'copy-selection',
      label: t('common.contextMenu.copySelection'),
      shortcut: 'Ctrl+C',
      icon: 'copy',
      onSelect: () => safeCopyText(selectionText),
    });
  }

  const linkEl = element?.closest('a[href]') as HTMLAnchorElement | null;
  if (linkEl) {
    const href = linkEl.href;
    if (isAllowedExternalUrl(href)) {
      items.push({
        id: 'link-open-external',
        label: t('common.contextMenu.openInBrowser'),
        icon: 'external-link',
        onSelect: () => desktopBridge.openExternal(href),
      });
    }
    if (href) {
      items.push({
        id: 'link-copy',
        label: t('common.contextMenu.copyLink'),
        icon: 'link',
        onSelect: () => safeCopyText(href),
      });
    }
  }

  const codeBlock = element?.closest('.md-fence, pre') ?? null;
  if (codeBlock) {
    const codeText = extractCodeBlockText(codeBlock);
    items.push({
      id: 'code-copy',
      label: t('common.contextMenu.copyCode'),
      icon: 'code',
      disabled: !codeText,
      onSelect: () => safeCopyText(codeText),
    });
  }

  const transcriptItem = element?.closest('.transcript-item') ?? null;
  if (transcriptItem) {
    const messageText = extractMessageText(transcriptItem);
    items.push({
      id: 'message-copy',
      label: t('common.contextMenu.copyMessage'),
      icon: 'message',
      disabled: !messageText,
      onSelect: () => safeCopyText(messageText),
    });
  }

  if (contextType && (contextLabel || contextPath)) {
    if (items.length > 0) items.push({ kind: 'separator', id: 'ctx-sep' });
    if (contextLabel) {
      items.push({
        id: 'context-copy-name',
        label: t('common.contextMenu.copyName'),
        icon: 'copy',
        onSelect: () => safeCopyText(contextLabel),
      });
    }
    if (contextPath) {
      items.push({
        id: 'context-copy-path',
        label: t('common.contextMenu.copyPath'),
        icon: 'folder',
        onSelect: () => safeCopyText(contextPath),
      });
    }
  }

  if (appendedItems.length > 0) {
    if (items.length > 0) items.push({ kind: 'separator', id: 'append-sep' });
    items.push(...appendedItems);
  }

  if (items.length > 0) {
    items.push({ kind: 'separator', id: 'global-sep' });
  }
  items.push(
    {
      id: 'open-command-palette',
      label: t('common.contextMenu.openCommandPalette'),
      shortcut: 'Ctrl+K',
      icon: 'command',
      onSelect: dispatchOpenCommandPalette,
    },
    {
      id: 'refresh-view',
      label: t('common.contextMenu.refreshView'),
      icon: 'refresh',
      onSelect: dispatchRefreshView,
    },
  );

  return normalizeContextMenuItems(items);
}

interface ActiveContextMenuState {
  open: boolean;
  x: number;
  y: number;
  items: ContextMenuItem[];
}

const CLOSED_MENU: ActiveContextMenuState = {
  open: false,
  x: 0,
  y: 0,
  items: [],
};

/**
 * Global desktop context-menu host mounted once at App root. Suppresses
 * WebView2 / browser default page menus (Back / Forward / View source) except
 * when holding Ctrl+Shift+RightClick for developer inspection.
 */
export function DesktopContextMenuHost(): JSX.Element {
  const { t } = useT();
  const [menu, setMenu] = useState<ActiveContextMenuState>(CLOSED_MENU);
  const translatorRef = useRef(t);
  translatorRef.current = t;

  const close = useCallback(() => {
    setMenu(CLOSED_MENU);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (shouldBypassDesktopContextMenu(event)) return;
      event.preventDefault();
      const items = buildContextMenuItemsForEvent(event, translatorRef.current);
      if (items.length === 0) {
        setMenu(CLOSED_MENU);
        return;
      }
      setMenu({
        open: true,
        x: event.clientX,
        y: event.clientY,
        items,
      });
    };
    window.addEventListener('contextmenu', onContextMenu);
    return () => {
      window.removeEventListener('contextmenu', onContextMenu);
    };
  }, []);

  return (
    <ContextMenu
      open={menu.open}
      x={menu.x}
      y={menu.y}
      items={menu.items}
      onClose={close}
    />
  );
}
