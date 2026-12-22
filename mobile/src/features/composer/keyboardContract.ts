export type ComposerKeyboardBehavior = 'padding' | 'height' | 'position' | undefined;
export type ComposerKeyboardDismissMode = 'none' | 'on-drag' | 'interactive';

export const COMPOSER_KEYBOARD_CONTRACT = Object.freeze({
  keyboardVerticalOffset: 8,
  safeAreaEdges: Object.freeze(['bottom'] as const),
  keyboardShouldPersistTaps: 'handled' as const,
  minTouchTarget: 44,
  compactViewportHeight: 420,
  compactTranscriptMinHeight: 48,
  composerMinHeight: 56,
  inputMinHeight: 44,
  inputMaxHeight: 132,
});

export function keyboardBehaviorFor(platform: string): ComposerKeyboardBehavior {
  if (platform === 'ios') return 'padding';
  if (platform === 'android') return 'height';
  return undefined;
}

export function keyboardDismissModeFor(platform: string): ComposerKeyboardDismissMode {
  if (platform === 'ios') return 'interactive';
  if (platform === 'android') return 'on-drag';
  return 'none';
}

export interface ComposerGeometryInput {
  readonly viewportHeight: number;
  readonly keyboardHeight: number;
  readonly composerHeight: number;
  readonly keyboardVerticalOffset?: number;
}

export interface ComposerGeometry {
  readonly keyboardTop: number;
  readonly availableHeight: number;
  readonly composerBottom: number;
  readonly composerTop: number;
  readonly transcriptHeight: number;
  readonly clearsKeyboard: boolean;
  readonly occluded: boolean;
  readonly compact: boolean;
  readonly scrollable: boolean;
}

function nonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function resolveComposerGeometry(input: ComposerGeometryInput): ComposerGeometry {
  const viewportHeight = nonNegative(input.viewportHeight);
  const keyboardHeight = Math.min(nonNegative(input.keyboardHeight), viewportHeight);
  const composerHeight = nonNegative(input.composerHeight);
  const offset =
    keyboardHeight > 0
      ? nonNegative(input.keyboardVerticalOffset ?? COMPOSER_KEYBOARD_CONTRACT.keyboardVerticalOffset)
      : 0;
  const keyboardTop = viewportHeight - keyboardHeight;
  const availableHeight = Math.max(0, viewportHeight - keyboardHeight - offset);
  const fitsDirectly = composerHeight <= availableHeight;
  const compactBudget = Math.max(
    0,
    availableHeight - COMPOSER_KEYBOARD_CONTRACT.compactTranscriptMinHeight,
  );
  const compact =
    !fitsDirectly && compactBudget >= COMPOSER_KEYBOARD_CONTRACT.composerMinHeight;
  const effectiveComposerHeight = compact ? compactBudget : composerHeight;
  const composerTop = fitsDirectly || compact
    ? Math.max(0, availableHeight - effectiveComposerHeight)
    : 0;
  const occluded = !fitsDirectly && !compact;
  const composerBottom = availableHeight;
  return Object.freeze({
    keyboardTop,
    availableHeight,
    composerBottom,
    composerTop,
    transcriptHeight: composerTop,
    clearsKeyboard: !occluded && composerBottom <= keyboardTop,
    occluded,
    compact,
    scrollable: compact,
  });
}
