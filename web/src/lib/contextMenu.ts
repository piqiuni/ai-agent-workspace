export const SOVREL_CONTEXT_MENU_EVENT = 'sovrel:context-menu';
export const SOVREL_OPEN_COMMAND_PALETTE_EVENT = 'sovrel:open-command-palette';
export const SOVREL_REFRESH_VIEW_EVENT = 'sovrel:refresh-view';
export const SOVREL_FILE_CONTEXT_ACTION_EVENT = 'sovrel:file-context-action';

export type ContextMenuIconId =
  | 'copy'
  | 'scissors'
  | 'clipboard'
  | 'check-square'
  | 'code'
  | 'message'
  | 'link'
  | 'external-link'
  | 'command'
  | 'refresh'
  | 'x'
  | 'columns'
  | 'folder'
  | 'folder-open'
  | 'pencil'
  | 'mail-unread'
  | 'mail-open'
  | 'tag'
  | 'git-branch'
  | 'archive'
  | 'archive-restore'
  | 'eye'
  | 'download'
  | 'image'
  | 'pin'
  | 'pin-off'
  | 'shield-check'
  | 'terminal'
  | 'settings'
  | 'sparkles'
  | 'none';

export interface ContextMenuSeparator {
  kind: 'separator';
  id: string;
}

export interface ContextMenuAction {
  kind?: 'action';
  id: string;
  label: string;
  shortcut?: string;
  icon?: ContextMenuIconId;
  disabled?: boolean;
  danger?: boolean;
  onSelect: () => void | Promise<void>;
}

export type ContextMenuItem = ContextMenuAction | ContextMenuSeparator;

export interface ContextMenuCustomEventDetail {
  x: number;
  y: number;
  target: EventTarget | null;
  contextType: string | null;
  contextId: string | null;
  contextLabel: string | null;
  contextPath: string | null;
  setItems: (items: ContextMenuItem[]) => void;
  appendItems: (items: ContextMenuItem[]) => void;
}

export interface ContextMenuPositionInput {
  x: number;
  y: number;
  menuWidth: number;
  menuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
}

export interface ContextMenuPosition {
  left: number;
  top: number;
}

/**
 * Developers can hold Ctrl+Shift+RightClick to reach WebView2 / browser
 * DevTools ("Inspect"). Every normal right-click opens the desktop menu.
 */
export function shouldBypassDesktopContextMenu(event: {
  ctrlKey: boolean;
  shiftKey: boolean;
}): boolean {
  return Boolean(event.ctrlKey && event.shiftKey);
}

/**
 * Matches a keyboard event against a context-menu shortcut label such as
 * `Ctrl+N`, `Ctrl+Shift+C`, `F2`, `Delete`, or single-letter `T`/`P`/`V`.
 */
export function matchContextMenuShortcut(
  event: {
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
  },
  shortcut: string | undefined,
): boolean {
  if (!shortcut) return false;
  const parts = shortcut
    .split('+')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return false;

  const keyToken = parts[parts.length - 1]!;
  const mods = new Set(parts.slice(0, -1));
  const wantCtrl = mods.has('ctrl') || mods.has('control') || mods.has('cmd') || mods.has('meta');
  const wantShift = mods.has('shift');
  const wantAlt = mods.has('alt');

  const hasCtrl = Boolean(event.ctrlKey || event.metaKey);
  if (hasCtrl !== wantCtrl) return false;
  if (Boolean(event.shiftKey) !== wantShift) return false;
  if (Boolean(event.altKey) !== wantAlt) return false;

  const eventKey = event.key.toLowerCase();
  if (keyToken === 'del' || keyToken === 'delete') {
    return eventKey === 'delete';
  }
  return eventKey === keyToken;
}

/**
 * Clamps the popup coordinates so the menu stays completely inside the visible
 * viewport, flipping left/up when invoked near the right or bottom edges.
 */
export function clampContextMenuPosition({
  x,
  y,
  menuWidth,
  menuHeight,
  viewportWidth,
  viewportHeight,
  margin = 8,
}: ContextMenuPositionInput): ContextMenuPosition {
  const safeMargin = Math.max(0, margin);
  const maxLeft = Math.max(safeMargin, viewportWidth - menuWidth - safeMargin);
  const maxTop = Math.max(safeMargin, viewportHeight - menuHeight - safeMargin);

  let left = x;
  if (left + menuWidth + safeMargin > viewportWidth) {
    left = Math.min(maxLeft, Math.max(safeMargin, x - menuWidth));
  }
  left = Math.min(maxLeft, Math.max(safeMargin, left));

  let top = y;
  if (top + menuHeight + safeMargin > viewportHeight) {
    top = Math.min(maxTop, Math.max(safeMargin, y - menuHeight));
  }
  top = Math.min(maxTop, Math.max(safeMargin, top));

  return { left: Math.round(left), top: Math.round(top) };
}

export function isActionItem(item: ContextMenuItem): item is ContextMenuAction {
  return item.kind !== 'separator';
}

export function isItemEnabled(item: ContextMenuItem): item is ContextMenuAction {
  return isActionItem(item) && !item.disabled;
}

/**
 * Steps keyboard focus across enabled menu items while skipping separators and
 * disabled entries. Returns `-1` if no enabled item exists.
 */
export function findNextEnabledIndex(
  items: readonly ContextMenuItem[],
  currentIndex: number,
  direction: 1 | -1 | 'first' | 'last',
): number {
  const count = items.length;
  if (count === 0) return -1;

  if (direction === 'first') {
    for (let i = 0; i < count; i += 1) {
      if (isItemEnabled(items[i]!)) return i;
    }
    return -1;
  }

  if (direction === 'last') {
    for (let i = count - 1; i >= 0; i -= 1) {
      if (isItemEnabled(items[i]!)) return i;
    }
    return -1;
  }

  const start =
    currentIndex < 0 || currentIndex >= count
      ? direction === 1
        ? -1
        : count
      : currentIndex;
  for (let step = 1; step <= count; step += 1) {
    const candidate = (start + direction * step + count) % count;
    if (isItemEnabled(items[candidate]!)) return candidate;
  }
  return -1;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

export function isTextEditableElement(
  node: EventTarget | null | undefined,
): node is HTMLInputElement | HTMLTextAreaElement | HTMLElement {
  if (!node || typeof node !== 'object') return false;
  const el = node as {
    nodeType?: number;
    tagName?: string;
    type?: string;
    isContentEditable?: boolean;
  };
  if (el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const inputType = String(el.type ?? 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  return false;
}

export function isPasswordInput(node: EventTarget | null | undefined): boolean {
  if (!node || typeof node !== 'object') return false;
  const el = node as { tagName?: string; type?: string };
  return (
    (el.tagName ?? '').toUpperCase() === 'INPUT' &&
    String(el.type ?? '').toLowerCase() === 'password'
  );
}

/**
 * Replaces the selected range in a React-controlled `<input>` or `<textarea>`
 * and dispatches a bubbling `input` event so React state stays synchronized.
 */
export function replaceEditableTextSelection(
  element: HTMLInputElement | HTMLTextAreaElement,
  replacement: string,
): void {
  const value = element.value ?? '';
  const start = element.selectionStart ?? value.length;
  const end = element.selectionEnd ?? start;
  const nextValue = `${value.slice(0, start)}${replacement}${value.slice(end)}`;
  const prototype =
    element.tagName.toUpperCase() === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  if (setter) {
    setter.call(element, nextValue);
  } else {
    element.value = nextValue;
  }
  const nextCaret = start + replacement.length;
  try {
    element.focus();
    element.setSelectionRange(nextCaret, nextCaret);
  } catch {
    /* input type may not support setSelectionRange */
  }
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

export function readEditableSelection(
  element: HTMLInputElement | HTMLTextAreaElement,
): string {
  const value = element.value ?? '';
  const start = element.selectionStart ?? 0;
  const end = element.selectionEnd ?? start;
  if (end <= start) return '';
  return value.slice(start, end);
}

export function extractCodeBlockText(codeRoot: Element): string {
  const lines = codeRoot.querySelectorAll('.code-line');
  if (lines.length > 0) {
    return Array.from(lines)
      .map((line) => (line.textContent ?? '').replace(/·/g, ' ').replace(/→\t/g, '\t'))
      .join('\n')
      .replace(/\n+$/, '');
  }
  const code = codeRoot.querySelector('pre code') ?? codeRoot.querySelector('code') ?? codeRoot;
  return (code.textContent ?? '').replace(/\n+$/, '');
}

export function extractMessageText(messageRoot: Element): string {
  const userContent = messageRoot.querySelector('.user-content');
  if (userContent) return (userContent.textContent ?? '').trim();
  const agentRow = messageRoot.querySelector('.item-row--agent') ?? messageRoot;
  return (agentRow.textContent ?? '').trim();
}

export function normalizeContextMenuItems(
  items: readonly ContextMenuItem[],
): ContextMenuItem[] {
  const out: ContextMenuItem[] = [];
  for (const item of items) {
    if (item.kind === 'separator') {
      if (out.length === 0 || out[out.length - 1]?.kind === 'separator') continue;
      out.push(item);
      continue;
    }
    out.push(item);
  }
  while (out.length > 0 && out[out.length - 1]?.kind === 'separator') {
    out.pop();
  }
  return out;
}

export type FileContextActionKind =
  | 'preview'
  | 'open-default'
  | 'reveal'
  | 'copy-path'
  | 'copy-image'
  | 'download';

export interface FileContextTarget {
  path: string | null;
  mediaUrl: string | null;
  mediaToken: string | null;
  mediaKind: 'image' | 'video' | 'audio' | 'file' | null;
  name: string | null;
  hostId: string | null;
  cwd: string | null;
  workspaceId: string | null;
}

export interface FileContextActionDetail extends FileContextTarget {
  action: FileContextActionKind;
}

export interface FileContextMenuLabels {
  preview: string;
  openDefault: string;
  revealInFolder: string;
  copyPath: string;
  copyImage: string;
  downloadFile: string;
}

const IMAGE_CONTEXT_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)(?:[?#].*)?$/i;

export function isImageFilePath(value: string): boolean {
  return IMAGE_CONTEXT_EXT_RE.test(value.trim());
}

export function buildFileContextMenuItems(
  target: FileContextTarget,
  labels: FileContextMenuLabels,
  onAction: (detail: FileContextActionDetail) => void,
): ContextMenuItem[] {
  const hasPath = Boolean(target.path && target.path.trim());
  const hasMediaUrl = Boolean(target.mediaUrl && target.mediaUrl.trim());
  if (!hasPath && !hasMediaUrl) return [];

  const isImage =
    target.mediaKind === 'image' ||
    (target.path ? isImageFilePath(target.path) : false) ||
    (target.mediaUrl ? isImageFilePath(target.mediaUrl) : false);

  const emit = (action: FileContextActionKind) => () => {
    onAction({ ...target, action });
  };

  const items: ContextMenuItem[] = [
    {
      id: 'file-preview',
      label: labels.preview,
      icon: 'eye',
      onSelect: emit('preview'),
    },
    {
      id: 'file-open-default',
      label: labels.openDefault,
      icon: 'external-link',
      disabled: !hasPath,
      onSelect: emit('open-default'),
    },
    {
      id: 'file-reveal',
      label: labels.revealInFolder,
      icon: 'folder-open',
      disabled: !hasPath,
      onSelect: emit('reveal'),
    },
    { kind: 'separator', id: 'file-sep-1' },
    {
      id: 'file-copy-path',
      label: labels.copyPath,
      icon: 'copy',
      onSelect: emit('copy-path'),
    },
  ];

  if (isImage) {
    items.push({
      id: 'file-copy-image',
      label: labels.copyImage,
      icon: 'image',
      onSelect: emit('copy-image'),
    });
  }

  items.push({
    id: 'file-download',
    label: labels.downloadFile,
    icon: 'download',
    onSelect: emit('download'),
  });

  return items;
}
