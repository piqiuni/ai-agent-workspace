import { useEffect, useRef } from 'react';
import { desktopBridge, type KeyValueStore } from './desktop';
import type { MessageKey } from '../i18n/types';
import {
  formatComboForDisplay,
  getEffectiveShortcutCombo,
  loadCustomShortcuts,
  matchesKeyCombo,
  parseKeyCombo,
  subscribeCustomShortcuts,
  type CustomShortcutId,
  type CustomShortcutMap,
} from './customShortcuts';

export type ShortcutPreset = 'codex' | 'standard';
export type SendKeyMode = 'enter' | 'ctrl-enter';

export interface ShortcutPrefs {
  preset: ShortcutPreset;
  sendKeyMode: SendKeyMode;
}

export const SHORTCUTS_STORAGE_KEY = 'codex.prefs.shortcuts.v1';
export const SHORTCUTS_CHANGE_EVENT = 'codex:shortcutschange';

export const DEFAULT_SHORTCUT_PREFS: ShortcutPrefs = {
  preset: 'codex',
  sendKeyMode: 'enter',
};

export interface ShortcutKeyInput {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
  target?: EventTarget | null;
}

export type GlobalShortcutAction =
  | { type: 'command-palette' }
  | { type: 'open-archived-palette' }
  | { type: 'new-session' }
  | { type: 'toggle-rail' }
  | { type: 'toggle-terminal' }
  | { type: 'toggle-split' }
  | { type: 'open-settings' }
  | { type: 'switch-domain'; index: number }
  | { type: 'interrupt-turn' };

export interface ResolveGlobalShortcutOptions {
  prefs?: ShortcutPrefs;
  customShortcuts?: CustomShortcutMap;
  modalOpen?: boolean;
  domainCount?: number;
  runningTurn?: boolean;
}

export interface ShortcutCheatEntry {
  id: string;
  keys: string;
  labelKey: MessageKey;
  category: 'navigation' | 'workspace' | 'composer';
}

export function isShortcutPreset(value: unknown): value is ShortcutPreset {
  return value === 'codex' || value === 'standard';
}

export function isSendKeyMode(value: unknown): value is SendKeyMode {
  return value === 'enter' || value === 'ctrl-enter';
}

export function normalizeShortcutPrefs(raw?: Partial<ShortcutPrefs> | null): ShortcutPrefs {
  const preset = isShortcutPreset(raw?.preset) ? raw.preset : DEFAULT_SHORTCUT_PREFS.preset;
  const fallbackSend: SendKeyMode = preset === 'standard' ? 'ctrl-enter' : 'enter';
  const sendKeyMode = isSendKeyMode(raw?.sendKeyMode) ? raw.sendKeyMode : fallbackSend;
  return { preset, sendKeyMode };
}

export function loadShortcutPrefs(storage: KeyValueStore = desktopBridge.storage): ShortcutPrefs {
  try {
    const raw = storage.getItem(SHORTCUTS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SHORTCUT_PREFS };
    return normalizeShortcutPrefs(JSON.parse(raw) as Partial<ShortcutPrefs>);
  } catch {
    return { ...DEFAULT_SHORTCUT_PREFS };
  }
}

function notifyShortcutPrefs(prefs: ShortcutPrefs): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<ShortcutPrefs>(SHORTCUTS_CHANGE_EVENT, { detail: prefs }));
}

export function saveShortcutPrefs(
  patch: Partial<ShortcutPrefs>,
  storage: KeyValueStore = desktopBridge.storage,
): ShortcutPrefs {
  const current = loadShortcutPrefs(storage);
  const next = normalizeShortcutPrefs({ ...current, ...patch });
  try {
    storage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* private mode / quota */
  }
  notifyShortcutPrefs(next);
  return next;
}

export function applyShortcutPreset(
  preset: ShortcutPreset,
  storage: KeyValueStore = desktopBridge.storage,
): ShortcutPrefs {
  const sendKeyMode: SendKeyMode = preset === 'codex' ? 'enter' : 'ctrl-enter';
  return saveShortcutPrefs({ preset, sendKeyMode }, storage);
}

export function setSendKeyMode(
  sendKeyMode: SendKeyMode,
  storage: KeyValueStore = desktopBridge.storage,
): ShortcutPrefs {
  return saveShortcutPrefs({ sendKeyMode }, storage);
}

export function subscribeShortcutPrefs(listener: (prefs: ShortcutPrefs) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<ShortcutPrefs>).detail;
    listener(detail ? normalizeShortcutPrefs(detail) : loadShortcutPrefs());
  };
  window.addEventListener(SHORTCUTS_CHANGE_EVENT, handler);
  return () => window.removeEventListener(SHORTCUTS_CHANGE_EVENT, handler);
}

/** Guard against Chinese/Japanese/Korean IME composition events. */
export function isImeComposing(event: ShortcutKeyInput): boolean {
  if (event.isComposing === true || event.nativeEvent?.isComposing === true) return true;
  if (event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return true;
  return event.key === 'Process' || event.key === 'Dead';
}

/** Never hijack password fields, OTP inputs, or explicitly marked sensitive inputs. */
export function isSensitiveInputTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    type?: string;
    autocomplete?: string;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT') {
    const inputType = (el.type ?? el.getAttribute?.('type') ?? '').toLowerCase();
    if (inputType === 'password') return true;
    const auto = (el.autocomplete ?? el.getAttribute?.('autocomplete') ?? '').toLowerCase();
    if (auto.includes('password') || auto.includes('one-time-code')) return true;
  }
  if (el.getAttribute?.('data-sensitive-input') === 'true') return true;
  if (typeof el.closest === 'function') {
    return Boolean(el.closest('[data-sensitive-input="true"]'));
  }
  return false;
}

export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    classList?: { contains?: (cls: string) => boolean };
    closest?: (selector: string) => unknown;
  };
  if (el.isContentEditable) return true;
  if (el.classList?.contains?.('xterm-helper-textarea')) return true;
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (typeof el.closest === 'function') {
    return Boolean(el.closest('[contenteditable="true"], [contenteditable=""], .xterm'));
  }
  return false;
}

export function hasBlockingModalOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '.dialog-layer, .settings-layer, .cmd-palette-layer, [role="dialog"][aria-modal="true"]',
    ),
  );
}

/** Decide whether a keydown inside Composer textarea should submit the message. */
export function shouldSendComposerMessage(
  event: ShortcutKeyInput,
  sendKeyMode: SendKeyMode,
): boolean {
  if (event.defaultPrevented || isImeComposing(event)) return false;
  if (event.key !== 'Enter' || event.altKey) return false;
  if (sendKeyMode === 'enter') {
    return !event.shiftKey;
  }
  return Boolean((event.ctrlKey || event.metaKey) && !event.shiftKey);
}

function digitSlotOf(event: ShortcutKeyInput, maxDomains: number): number | null {
  if (maxDomains <= 0) return null;
  let slot: number | null = null;
  if (/^[1-9]$/.test(event.key)) {
    slot = Number(event.key) - 1;
  } else if (event.code && /^Digit[1-9]$/.test(event.code)) {
    slot = Number(event.code.slice(5)) - 1;
  }
  if (slot === null || slot < 0 || slot >= Math.min(maxDomains, 9)) return null;
  return slot;
}

function matchesCustomOrDefault(
  event: ShortcutKeyInput,
  id: CustomShortcutId,
  custom: CustomShortcutMap,
  editable: boolean,
): boolean | null {
  const override = custom[id];
  if (!override) return null;
  const parsed = parseKeyCombo(override);
  if (!parsed) return false;
  // Never hijack plain keys (no Ctrl/Alt) while typing inside an editable element.
  if (editable && !parsed.primary && !parsed.alt && parsed.key !== 'Escape') return false;
  return matchesKeyCombo(event, override);
}

/** Resolve global Codex / standard keyboard shortcuts with strict IME & sensitive-input guards. */
export function resolveGlobalShortcut(
  event: ShortcutKeyInput,
  options: ResolveGlobalShortcutOptions = {},
): GlobalShortcutAction | null {
  if (event.defaultPrevented || event.repeat || isImeComposing(event)) return null;
  if (isSensitiveInputTarget(event.target)) return null;

  const prefs = options.prefs ?? DEFAULT_SHORTCUT_PREFS;
  const custom = options.customShortcuts ?? loadCustomShortcuts();
  const modalOpen = Boolean(options.modalOpen);
  const editable = isEditableTarget(event.target);
  const primary = Boolean(event.ctrlKey || event.metaKey);
  const key = event.key.toLowerCase();
  const domainCount = options.domainCount ?? 6;

  // Custom bindings take priority over default bindings so reassigned keys always win cleanly.
  if (matchesCustomOrDefault(event, 'command-palette', custom, editable) === true) {
    return { type: 'command-palette' };
  }
  if (
    !modalOpen &&
    options.runningTurn &&
    matchesCustomOrDefault(event, 'interrupt-turn', custom, editable) === true
  ) {
    return { type: 'interrupt-turn' };
  }
  if (!modalOpen) {
    if (matchesCustomOrDefault(event, 'open-settings', custom, editable) === true) {
      return { type: 'open-settings' };
    }
    if (matchesCustomOrDefault(event, 'toggle-rail', custom, editable) === true) {
      return { type: 'toggle-rail' };
    }
    if (matchesCustomOrDefault(event, 'toggle-terminal', custom, editable) === true) {
      return { type: 'toggle-terminal' };
    }
    if (matchesCustomOrDefault(event, 'toggle-split', custom, editable) === true) {
      return { type: 'toggle-split' };
    }
    if (matchesCustomOrDefault(event, 'new-session', custom, editable) === true) {
      return { type: 'new-session' };
    }
  }

  // Default bindings (skipped individually when the user customized that action).
  // Ctrl+K / Cmd+K opens/toggles Command Palette (unless another blocking dialog owns focus).
  if (!custom['command-palette']) {
    if (primary && !event.altKey && !event.shiftKey && key === 'k') {
      return { type: 'command-palette' };
    }

    // Ctrl+/ opens Command Palette / shortcut helper when not inside a modal or editable text field.
    if (
      primary &&
      !event.altKey &&
      !event.shiftKey &&
      !modalOpen &&
      !editable &&
      (event.key === '/' || event.code === 'Slash')
    ) {
      return { type: 'command-palette' };
    }
  }

  // Esc interrupts the running turn only when no modal/overlay is open.
  if (!custom['interrupt-turn']) {
    if (event.key === 'Escape' && !primary && !event.altKey && !event.shiftKey) {
      if (!modalOpen && options.runningTurn) {
        return { type: 'interrupt-turn' };
      }
      return null;
    }
  }

  if (modalOpen) return null;

  // Ctrl+Y / Cmd+Y opens Command Palette on the unified Archived tab outside editable inputs.
  if (primary && !event.altKey && !event.shiftKey && !editable && key === 'y') {
    return { type: 'open-archived-palette' };
  }

  // Ctrl+, opens Settings center.
  if (
    !custom['open-settings'] &&
    primary &&
    !event.altKey &&
    !event.shiftKey &&
    (event.key === ',' || event.code === 'Comma')
  ) {
    return { type: 'open-settings' };
  }

  // Ctrl+B toggles the left workspace rail.
  if (!custom['toggle-rail'] && primary && !event.altKey && !event.shiftKey && key === 'b') {
    return { type: 'toggle-rail' };
  }

  // Ctrl+` or Ctrl+J toggles/opens the terminal panel.
  if (
    !custom['toggle-terminal'] &&
    primary &&
    !event.altKey &&
    !event.shiftKey &&
    (event.key === '`' || event.code === 'Backquote' || key === 'j')
  ) {
    return { type: 'toggle-terminal' };
  }

  // Ctrl+\ toggles two-pane split stage.
  if (
    !custom['toggle-split'] &&
    primary &&
    !event.altKey &&
    !event.shiftKey &&
    (event.key === '\\' || event.code === 'Backslash')
  ) {
    return { type: 'toggle-split' };
  }

  // Ctrl+N (Codex preset, outside editable fields) or Ctrl+Shift+N creates a new session.
  if (!custom['new-session'] && primary && !event.altKey && key === 'n') {
    if (event.shiftKey) return { type: 'new-session' };
    if (prefs.preset === 'codex' && !editable) return { type: 'new-session' };
  }

  // Ctrl+1..5 (Codex preset) and Alt+1..5 switch the primary domains.
  if (!editable && !event.shiftKey) {
    if (event.altKey && !primary) {
      const slot = digitSlotOf(event, domainCount);
      if (slot !== null) return { type: 'switch-domain', index: slot };
    }
    if (prefs.preset === 'codex' && primary && !event.altKey) {
      const slot = digitSlotOf(event, domainCount);
      if (slot !== null) return { type: 'switch-domain', index: slot };
    }
  }

  return null;
}

export function isApplePlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
}

export function getShortcutCheatSheet(
  prefs: ShortcutPrefs,
  isMac = isApplePlatform(),
  custom: CustomShortcutMap = loadCustomShortcuts(),
): readonly ShortcutCheatEntry[] {
  const mod = isMac ? '⌘' : 'Ctrl';
  const fmt = (id: CustomShortcutId, fallback: string) =>
    custom[id] ? formatComboForDisplay(getEffectiveShortcutCombo(id, custom, prefs.preset), isMac) : fallback;
  const newSessionKeys = fmt(
    'new-session',
    prefs.preset === 'codex' ? `${mod}+N` : `${mod}+Shift+N`,
  );
  const domainKeys = prefs.preset === 'codex' ? `${mod}+1..6 / Alt+1..6` : 'Alt+1..6';
  const sendKeys =
    prefs.sendKeyMode === 'enter'
      ? 'Enter / Shift+Enter'
      : `${mod}+Enter / Enter`;

  return [
    {
      id: 'command-palette',
      keys: fmt('command-palette', `${mod}+K`),
      labelKey: 'settings.shortcuts.actionCommandPalette',
      category: 'navigation',
    },
    {
      id: 'new-session',
      keys: newSessionKeys,
      labelKey: 'settings.shortcuts.actionNewSession',
      category: 'workspace',
    },
    {
      id: 'toggle-rail',
      keys: fmt('toggle-rail', `${mod}+B`),
      labelKey: 'settings.shortcuts.actionToggleRail',
      category: 'workspace',
    },
    {
      id: 'toggle-terminal',
      keys: fmt('toggle-terminal', `${mod}+\` / ${mod}+J`),
      labelKey: 'settings.shortcuts.actionToggleTerminal',
      category: 'workspace',
    },
    {
      id: 'toggle-split',
      keys: fmt('toggle-split', `${mod}+\\`),
      labelKey: 'settings.shortcuts.actionToggleSplit',
      category: 'workspace',
    },
    {
      id: 'switch-domains',
      keys: domainKeys,
      labelKey: 'settings.shortcuts.actionSwitchDomains',
      category: 'navigation',
    },
    {
      id: 'open-settings',
      keys: fmt('open-settings', `${mod}+,`),
      labelKey: 'settings.shortcuts.actionOpenSettings',
      category: 'navigation',
    },
    {
      id: 'send-message',
      keys: sendKeys,
      labelKey: 'settings.shortcuts.actionSendMessage',
      category: 'composer',
    },
    {
      id: 'escape-interrupt',
      keys: fmt('interrupt-turn', 'Esc'),
      labelKey: 'settings.shortcuts.actionEscapeOrInterrupt',
      category: 'composer',
    },
  ];
}

export interface GlobalCodexShortcutHandlers {
  enabled?: boolean;
  modalOpen: boolean;
  domainCount: number;
  runningTurn: boolean;
  /** True when the sessions split-stage hook already handles Ctrl+\. */
  splitHandledInternally?: boolean;
  onToggleCommandPalette: () => void;
  onOpenArchivedPalette?: () => void;
  onNewSession: () => void;
  onToggleRail: () => void;
  onToggleTerminal: () => void;
  onToggleSplit: () => void;
  onOpenSettings: () => void;
  onSelectDomain: (index: number) => void;
  onInterruptTurn: () => void;
}

/** Global window keydown owner for Codex shortcuts. */
export function useGlobalCodexShortcuts(handlers: GlobalCodexShortcutHandlers): void {
  const ref = useRef(handlers);
  ref.current = handlers;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let prefs = loadShortcutPrefs();
    let customShortcuts = loadCustomShortcuts();
    const unsubPrefs = subscribeShortcutPrefs((next) => {
      prefs = next;
    });
    const unsubCustom = subscribeCustomShortcuts((next) => {
      customShortcuts = next;
    });

    const onKeyDown = (event: KeyboardEvent) => {
      const current = ref.current;
      if (current.enabled === false) return;
      const modalOpen = current.modalOpen || hasBlockingModalOverlay();
      const action = resolveGlobalShortcut(event, {
        prefs,
        customShortcuts,
        modalOpen,
        domainCount: current.domainCount,
        runningTurn: current.runningTurn,
      });
      if (!action) return;

      if (action.type === 'toggle-split' && current.splitHandledInternally) {
        return;
      }

      event.preventDefault();
      switch (action.type) {
        case 'command-palette':
          current.onToggleCommandPalette();
          break;
        case 'open-archived-palette':
          current.onOpenArchivedPalette?.();
          break;
        case 'new-session':
          current.onNewSession();
          break;
        case 'toggle-rail':
          current.onToggleRail();
          break;
        case 'toggle-terminal':
          current.onToggleTerminal();
          break;
        case 'toggle-split':
          current.onToggleSplit();
          break;
        case 'open-settings':
          current.onOpenSettings();
          break;
        case 'switch-domain':
          current.onSelectDomain(action.index);
          break;
        case 'interrupt-turn':
          current.onInterruptTurn();
          break;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      unsubPrefs();
      unsubCustom();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);
}
