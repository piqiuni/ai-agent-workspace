import { ApiError, type QuickWindowSettings } from '../../../lib/api';
import type { QuickComposeShortcutStatus } from '../../../lib/desktop';

export const HOTKEY_PRESETS = [
  'Ctrl+Shift+Space',
  'Alt+Space',
  'Ctrl+Alt+Space',
  'Ctrl+Shift+K',
] as const;

export function errMsg(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function isValidGlobalHotkey(combo: string): boolean {
  const parts = combo
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return false;
  const modifiers = new Set(['ctrl', 'control', 'meta', 'super', 'cmd', 'command', 'win', 'alt', 'option', 'shift']);
  let modifierCount = 0;
  let triggerCount = 0;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (modifiers.has(lower)) {
      modifierCount += 1;
    } else {
      triggerCount += 1;
    }
  }
  return modifierCount > 0 && triggerCount === 1;
}

export function isWindowsCopilotShortcut(combo: string): boolean {
  const parts = combo
    .split('+')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length !== 3) return false;
  const hasSuper = parts.some((p) => p === 'win' || p === 'super' || p === 'meta' || p === 'cmd' || p === 'command');
  const hasShift = parts.includes('shift');
  const hasF23 = parts.includes('f23');
  return hasSuper && hasShift && hasF23;
}

export type ShortcutStatusKind =
  | 'registered'
  | 'conflict'
  | 'unavailable'
  | 'disabled'
  | 'unknown';

export function shortcutStatusKind(
  status: QuickComposeShortcutStatus | null,
): ShortcutStatusKind {
  if (!status) return 'unknown';
  const state = status.status;
  if (state === 'registered' || state === 'conflict' || state === 'unavailable' || state === 'disabled') {
    return state;
  }
  if (status.registered) return 'registered';
  if (status.error) return 'conflict';
  return 'unknown';
}

export function selectHotkeyDraft(
  settings: QuickWindowSettings,
  combo: string,
): QuickWindowSettings | null {
  if (!isValidGlobalHotkey(combo)) return null;
  return { ...settings, shortcut: combo, enabled: true };
}
