import { desktopBridge, type KeyValueStore } from './desktop';
import type { MessageKey } from '../i18n/types';
import type { ShortcutKeyInput, ShortcutPreset } from './shortcuts';

export type ShortcutCategoryId = 'navigation' | 'conversation' | 'workspace';

export type CustomShortcutId =
  | 'command-palette'
  | 'switch-domains'
  | 'open-settings'
  | 'toggle-rail'
  | 'new-session'
  | 'copy-link'
  | 'rename'
  | 'toggle-unread'
  | 'manage-tags'
  | 'fork'
  | 'btw-side-chat'
  | 'toggle-archive'
  | 'interrupt-turn'
  | 'switch-tab'
  | 'close-tab'
  | 'toggle-split'
  | 'toggle-terminal'
  | 'toggle-git-panel';

export interface ShortcutDefinition {
  id: CustomShortcutId;
  category: ShortcutCategoryId;
  labelKey: MessageKey;
  descKey: MessageKey;
  defaultCombo: string;
  /** Optional alternate default when Standard preset is active. */
  standardDefaultCombo?: string;
  /** Range shortcuts like Alt+1..6 are displayed clearly without single-key rebinding. */
  customizable: boolean;
}

export type CustomShortcutMap = Partial<Record<CustomShortcutId, string>>;

export const CUSTOM_SHORTCUTS_STORAGE_KEY = 'codex.prefs.customShortcuts.v1';
export const CUSTOM_SHORTCUTS_CHANGE_EVENT = 'codex:customshortcutschange';

export const SHORTCUT_CATEGORIES: readonly {
  id: ShortcutCategoryId;
  labelKey: MessageKey;
}[] = [
  { id: 'navigation', labelKey: 'settings.shortcuts.groupNavigation' },
  { id: 'conversation', labelKey: 'settings.shortcuts.groupConversation' },
  { id: 'workspace', labelKey: 'settings.shortcuts.groupWorkspace' },
];

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  // Global navigation
  {
    id: 'command-palette',
    category: 'navigation',
    labelKey: 'settings.shortcuts.item.commandPalette',
    descKey: 'settings.shortcuts.desc.commandPalette',
    defaultCombo: 'Ctrl+K',
    customizable: true,
  },
  {
    id: 'switch-domains',
    category: 'navigation',
    labelKey: 'settings.shortcuts.item.switchDomains',
    descKey: 'settings.shortcuts.desc.switchDomains',
    defaultCombo: 'Alt+1..6',
    customizable: false,
  },
  {
    id: 'open-settings',
    category: 'navigation',
    labelKey: 'settings.shortcuts.item.openSettings',
    descKey: 'settings.shortcuts.desc.openSettings',
    defaultCombo: 'Ctrl+,',
    customizable: true,
  },
  {
    id: 'toggle-rail',
    category: 'navigation',
    labelKey: 'settings.shortcuts.item.toggleRail',
    descKey: 'settings.shortcuts.desc.toggleRail',
    defaultCombo: 'Ctrl+B',
    customizable: true,
  },
  // Conversation actions
  {
    id: 'new-session',
    category: 'conversation',
    labelKey: 'settings.shortcuts.item.newSession',
    descKey: 'settings.shortcuts.desc.newSession',
    defaultCombo: 'Ctrl+N',
    standardDefaultCombo: 'Ctrl+Shift+N',
    customizable: true,
  },
  {
    id: 'copy-link',
    category: 'conversation',
    labelKey: 'settings.shortcuts.item.copyLink',
    descKey: 'settings.shortcuts.desc.copyLink',
    defaultCombo: 'Ctrl+Shift+L',
    customizable: true,
  },
  {
    id: 'rename',
    category: 'conversation',
    labelKey: 'settings.shortcuts.item.rename',
    descKey: 'settings.shortcuts.desc.rename',
    defaultCombo: 'F2',
    customizable: true,
  },
  {
    id: 'toggle-unread',
    category: 'conversation',
    labelKey: 'settings.shortcuts.item.toggleUnread',
    descKey: 'settings.shortcuts.desc.toggleUnread',
    defaultCombo: 'U',
    customizable: true,
  },
  {
    id: 'manage-tags',
    category: 'conversation',
    labelKey: 'settings.shortcuts.item.manageTags',
    descKey: 'settings.shortcuts.desc.manageTags',
    defaultCombo: 'T',
    customizable: true,
  },
  {
    id: 'fork',
    category: 'conversation',
    labelKey: 'settings.shortcuts.item.fork',
    descKey: 'settings.shortcuts.desc.fork',
    defaultCombo: 'Ctrl+Shift+B',
    customizable: true,
  },
  {
    id: 'btw-side-chat',
    category: 'conversation',
    labelKey: 'dialog.btw.shortcutLabel',
    descKey: 'dialog.btw.shortcutDesc',
    defaultCombo: 'Alt+B',
    customizable: true,
  },
  {
    id: 'toggle-archive',
    category: 'conversation',
    labelKey: 'settings.shortcuts.item.toggleArchive',
    descKey: 'settings.shortcuts.desc.toggleArchive',
    defaultCombo: 'Delete',
    customizable: true,
  },
  {
    id: 'interrupt-turn',
    category: 'conversation',
    labelKey: 'settings.shortcuts.item.interruptTurn',
    descKey: 'settings.shortcuts.desc.interruptTurn',
    defaultCombo: 'Escape',
    customizable: true,
  },
  // Workspace & split view
  {
    id: 'switch-tab',
    category: 'workspace',
    labelKey: 'settings.shortcuts.item.switchTab',
    descKey: 'settings.shortcuts.desc.switchTab',
    defaultCombo: 'Ctrl+Tab',
    customizable: true,
  },
  {
    id: 'close-tab',
    category: 'workspace',
    labelKey: 'settings.shortcuts.item.closeTab',
    descKey: 'settings.shortcuts.desc.closeTab',
    defaultCombo: 'Ctrl+W',
    customizable: true,
  },
  {
    id: 'toggle-split',
    category: 'workspace',
    labelKey: 'settings.shortcuts.item.toggleSplit',
    descKey: 'settings.shortcuts.desc.toggleSplit',
    defaultCombo: 'Ctrl+\\',
    customizable: true,
  },
  {
    id: 'toggle-terminal',
    category: 'workspace',
    labelKey: 'settings.shortcuts.item.toggleTerminal',
    descKey: 'settings.shortcuts.desc.toggleTerminal',
    defaultCombo: 'Ctrl+`',
    customizable: true,
  },
  {
    id: 'toggle-git-panel',
    category: 'workspace',
    labelKey: 'settings.shortcuts.item.toggleGitPanel',
    descKey: 'settings.shortcuts.desc.toggleGitPanel',
    defaultCombo: 'Ctrl+Shift+G',
    customizable: true,
  },
];

const SHORTCUT_BY_ID = new Map<CustomShortcutId, ShortcutDefinition>(
  SHORTCUT_DEFINITIONS.map((def) => [def.id, def]),
);

const MODIFIER_ONLY_KEYS = new Set([
  'control',
  'ctrl',
  'shift',
  'alt',
  'meta',
  'os',
  'altgraph',
]);

const SPECIAL_KEY_MAP: Record<string, string> = {
  esc: 'Escape',
  escape: 'Escape',
  del: 'Delete',
  delete: 'Delete',
  backspace: 'Backspace',
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  ' ': 'Space',
  space: 'Space',
  spacebar: 'Space',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  insert: 'Insert',
};

const CODE_TO_CANONICAL_KEY: Record<string, string> = {
  Backquote: '`',
  Backslash: '\\',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Semicolon: ';',
  Quote: "'",
  Space: 'Space',
  Enter: 'Enter',
  Escape: 'Escape',
  Tab: 'Tab',
  Delete: 'Delete',
  Backspace: 'Backspace',
};

export interface ParsedKeyCombo {
  primary: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

function canonicalKeyToken(rawKey: string, code?: string): string | null {
  const trimmed = rawKey.trim();
  const lower = trimmed.toLowerCase();
  if (MODIFIER_ONLY_KEYS.has(lower)) return null;

  if (code) {
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^F(?:2[0-4]|1[0-9]|[1-9])$/.test(code)) return code;
    if (CODE_TO_CANONICAL_KEY[code]) return CODE_TO_CANONICAL_KEY[code]!;
  }

  if (!trimmed) return null;
  if (SPECIAL_KEY_MAP[lower]) return SPECIAL_KEY_MAP[lower]!;
  if (/^f(?:2[0-4]|1[0-9]|[1-9])$/i.test(trimmed)) return trimmed.toUpperCase();
  if (trimmed.length === 1) return trimmed.toUpperCase();
  return trimmed;
}

export function normalizeKeyCombo(combo: string): string {
  const raw = combo.trim();
  if (!raw) return '';
  if (raw.includes('..')) return raw;

  const parts = raw
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);

  let primary = false;
  let alt = false;
  let shift = false;
  let keyToken: string | null = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'ctrl' || lower === 'control' || lower === 'cmd' || lower === 'meta' || part === '⌘') {
      primary = true;
    } else if (lower === 'alt' || lower === 'option' || part === '⌥') {
      alt = true;
    } else if (lower === 'shift' || part === '⇧') {
      shift = true;
    } else {
      keyToken = canonicalKeyToken(part);
    }
  }

  if (!keyToken) return '';
  const ordered: string[] = [];
  if (primary) ordered.push('Ctrl');
  if (alt) ordered.push('Alt');
  if (shift) ordered.push('Shift');
  ordered.push(keyToken);
  return ordered.join('+');
}

export function parseKeyCombo(combo: string): ParsedKeyCombo | null {
  const normalized = normalizeKeyCombo(combo);
  if (!normalized || normalized.includes('..')) return null;
  const parts = normalized.split('+');
  const key = parts.pop();
  if (!key) return null;
  return {
    primary: parts.includes('Ctrl'),
    alt: parts.includes('Alt'),
    shift: parts.includes('Shift'),
    key,
  };
}

/** Extract a normalized combo from a DOM/synthetic keydown event. Returns null for modifier-only keys. */
export function comboFromKeyboardEvent(event: ShortcutKeyInput): string | null {
  if (
    event.isComposing === true ||
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229 ||
    event.key === 'Process' ||
    event.key === 'Dead'
  ) {
    return null;
  }

  const keyToken = canonicalKeyToken(event.key ?? '', event.code);
  if (!keyToken) return null;

  const ordered: string[] = [];
  if (event.ctrlKey || event.metaKey) ordered.push('Ctrl');
  if (event.altKey) ordered.push('Alt');
  if (event.shiftKey) ordered.push('Shift');
  ordered.push(keyToken);
  return ordered.join('+');
}

/**
 * Extract an OS-level global hotkey combo preserving the Windows/Super modifier
 * separately from Ctrl so chords like `Win+Shift+F23` (Copilot key) record accurately.
 */
export function globalHotkeyFromKeyboardEvent(event: ShortcutKeyInput): string | null {
  if (
    event.isComposing === true ||
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229 ||
    event.key === 'Process' ||
    event.key === 'Dead'
  ) {
    return null;
  }

  const keyToken = canonicalKeyToken(event.key ?? '', event.code);
  if (!keyToken) return null;

  const ordered: string[] = [];
  if (event.ctrlKey) ordered.push('Ctrl');
  if (event.altKey) ordered.push('Alt');
  if (event.metaKey) ordered.push('Win');
  if (event.shiftKey) ordered.push('Shift');
  ordered.push(keyToken);
  return ordered.join('+');
}

export function matchesKeyCombo(event: ShortcutKeyInput, combo: string): boolean {
  const parsed = parseKeyCombo(combo);
  if (!parsed) return false;
  const primary = Boolean(event.ctrlKey || event.metaKey);
  const alt = Boolean(event.altKey);
  const shift = Boolean(event.shiftKey);
  if (primary !== parsed.primary || alt !== parsed.alt || shift !== parsed.shift) {
    return false;
  }
  const actualKey = canonicalKeyToken(event.key ?? '', event.code);
  return actualKey === parsed.key;
}

export function formatComboForDisplay(combo: string, isMac = false): string {
  if (!isMac) return combo;
  return combo.replace(/\bCtrl\b/g, '⌘').replace(/\bAlt\b/g, '⌥');
}

export function getShortcutDefinition(id: CustomShortcutId): ShortcutDefinition | undefined {
  return SHORTCUT_BY_ID.get(id);
}

export function getDefaultShortcutCombo(
  id: CustomShortcutId,
  preset: ShortcutPreset = 'codex',
): string {
  const def = SHORTCUT_BY_ID.get(id);
  if (!def) return '';
  if (preset === 'standard' && def.standardDefaultCombo) {
    return def.standardDefaultCombo;
  }
  return def.defaultCombo;
}

export function normalizeCustomShortcuts(raw: unknown): CustomShortcutMap {
  if (!raw || typeof raw !== 'object') return {};
  const result: CustomShortcutMap = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const def = SHORTCUT_BY_ID.get(id as CustomShortcutId);
    if (!def || !def.customizable || typeof value !== 'string') continue;
    const normalized = normalizeKeyCombo(value);
    if (normalized) {
      result[def.id] = normalized;
    }
  }
  return result;
}

export function loadCustomShortcuts(
  storage: KeyValueStore = desktopBridge.storage,
): CustomShortcutMap {
  try {
    const raw = storage.getItem(CUSTOM_SHORTCUTS_STORAGE_KEY);
    if (!raw) return {};
    return normalizeCustomShortcuts(JSON.parse(raw));
  } catch {
    return {};
  }
}

function notifyCustomShortcuts(map: CustomShortcutMap): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<CustomShortcutMap>(CUSTOM_SHORTCUTS_CHANGE_EVENT, { detail: map }),
  );
}

export function saveCustomShortcuts(
  map: CustomShortcutMap,
  storage: KeyValueStore = desktopBridge.storage,
): CustomShortcutMap {
  const normalized = normalizeCustomShortcuts(map);
  try {
    if (Object.keys(normalized).length === 0) {
      storage.removeItem(CUSTOM_SHORTCUTS_STORAGE_KEY);
    } else {
      storage.setItem(CUSTOM_SHORTCUTS_STORAGE_KEY, JSON.stringify(normalized));
    }
  } catch {
    /* private mode / quota */
  }
  notifyCustomShortcuts(normalized);
  return normalized;
}

export function getEffectiveShortcutCombo(
  id: CustomShortcutId,
  overrides: CustomShortcutMap = loadCustomShortcuts(),
  preset: ShortcutPreset = 'codex',
): string {
  const custom = overrides[id];
  if (custom) return custom;
  return getDefaultShortcutCombo(id, preset);
}

export function isShortcutCustomized(
  id: CustomShortcutId,
  overrides: CustomShortcutMap,
  preset: ShortcutPreset = 'codex',
): boolean {
  const custom = overrides[id];
  if (!custom) return false;
  return custom !== getDefaultShortcutCombo(id, preset);
}

export function findShortcutConflict(
  targetId: CustomShortcutId,
  candidateCombo: string,
  overrides: CustomShortcutMap,
  preset: ShortcutPreset = 'codex',
): ShortcutDefinition | null {
  const normalized = normalizeKeyCombo(candidateCombo);
  if (!normalized) return null;
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === targetId || !def.customizable) continue;
    const effective = getEffectiveShortcutCombo(def.id, overrides, preset);
    if (effective === normalized) return def;
  }
  return null;
}

export function setCustomShortcut(
  id: CustomShortcutId,
  combo: string,
  storage: KeyValueStore = desktopBridge.storage,
  preset: ShortcutPreset = 'codex',
): CustomShortcutMap {
  const def = SHORTCUT_BY_ID.get(id);
  const current = loadCustomShortcuts(storage);
  if (!def || !def.customizable) return current;
  const normalized = normalizeKeyCombo(combo);
  if (!normalized) return current;
  const next: CustomShortcutMap = { ...current };
  if (normalized === getDefaultShortcutCombo(id, preset)) {
    delete next[id];
  } else {
    next[id] = normalized;
  }
  return saveCustomShortcuts(next, storage);
}

export function resetCustomShortcut(
  id: CustomShortcutId,
  storage: KeyValueStore = desktopBridge.storage,
): CustomShortcutMap {
  const current = loadCustomShortcuts(storage);
  if (!(id in current)) return current;
  const next: CustomShortcutMap = { ...current };
  delete next[id];
  return saveCustomShortcuts(next, storage);
}

export function resetAllCustomShortcuts(
  storage: KeyValueStore = desktopBridge.storage,
): CustomShortcutMap {
  return saveCustomShortcuts({}, storage);
}

export function subscribeCustomShortcuts(
  listener: (map: CustomShortcutMap) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<CustomShortcutMap>).detail;
    listener(detail ? normalizeCustomShortcuts(detail) : loadCustomShortcuts());
  };
  window.addEventListener(CUSTOM_SHORTCUTS_CHANGE_EVENT, handler);
  return () => window.removeEventListener(CUSTOM_SHORTCUTS_CHANGE_EVENT, handler);
}
