import { useEffect, useRef, type KeyboardEvent } from 'react';

export const DIALOG_TAB_STOP_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Keep Tab inside the modal; `-1` means there is nothing focusable. */
export function nextDialogTabStopIndex(
  activeIndex: number,
  count: number,
  backwards: boolean,
): number {
  if (count <= 0) return -1;
  if (activeIndex < 0) return backwards ? count - 1 : 0;
  return backwards ? (activeIndex - 1 + count) % count : (activeIndex + 1) % count;
}

export function restoreDialogFocus(target: HTMLElement | null): void {
  if (target?.isConnected) target.focus();
}

/**
 * Escape closes a modal and returns focus to the control that opened it. Tab
 * wraps inside the dialog so a keyboard user cannot fall into the page rail.
 */
export function useDialogFocus<T extends HTMLElement = HTMLElement>(
  onClose: () => void,
  initialSelector?: string,
) {
  const dialogRef = useRef<T | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog: HTMLElement | null = dialogRef.current;
    if (!dialog) return;
    const previous = document.activeElement;
    restoreFocusRef.current =
      previous instanceof HTMLElement && !dialog.contains(previous) ? previous : null;
    if (initialSelector) dialog.querySelector<HTMLElement>(initialSelector)?.focus();
  }, [initialSelector]);

  const close = () => {
    onClose();
    restoreDialogFocus(restoreFocusRef.current);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const dialog: HTMLElement | null = dialogRef.current;
    if (!dialog) return;
    const stops = Array.from(
      dialog.querySelectorAll<HTMLElement>(DIALOG_TAB_STOP_SELECTOR),
    );
    const activeIndex = stops.findIndex((stop) => stop === document.activeElement);
    const next = nextDialogTabStopIndex(activeIndex, stops.length, event.shiftKey);
    event.preventDefault();
    const target = next >= 0 ? stops[next] : null;
    target?.focus();
  };

  return { dialogRef, close, onKeyDown };
}
