import * as React from 'react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { Code2 } from 'lucide-react';
import { useT } from '../../i18n/store';
import { shouldSendComposerMessage, type SendKeyMode } from '../../lib/shortcuts';
import {
  applyCodeBlockFormat,
  applyInlineFormat,
  applyMarkdownNewline,
  applyTabIndent,
  type MarkdownEditResult,
  type MarkdownEditState,
} from '../../lib/composerMarkdownEdit';

export const EDIT_USER_MESSAGE_EVENT = 'sovrel:edit-user-message';

export interface EditUserMessageDetail {
  text: string;
  itemId?: string;
}

export function dispatchEditUserMessage(detail: EditUserMessageDetail): void {
  if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
  window.dispatchEvent(new CustomEvent<EditUserMessageDetail>(EDIT_USER_MESSAGE_EVENT, { detail }));
}

export interface UseComposerMarkdownEditingOptions {
  text: string;
  disabled: boolean;
  sendKeyMode: SendKeyMode;
  blockPopovers: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  persistText: (next: string) => void;
  onTextMutated?: () => void;
}

export function useComposerMarkdownEditing({
  text,
  disabled,
  sendKeyMode,
  blockPopovers,
  textareaRef,
  persistText,
  onTextMutated,
}: UseComposerMarkdownEditingOptions) {
  const pendingSelectionRef = useRef<{ start: number; end: number; focus?: boolean } | null>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const persistRef = useRef(persistText);
  persistRef.current = persistText;

  const applySelectionNow = useCallback(
    (sel: { start: number; end: number; focus?: boolean }) => {
      const el = textareaRef.current;
      if (!el) return;
      if (sel.focus) el.focus();
      try {
        el.setSelectionRange(sel.start, sel.end);
      } catch {
        /* ignore detached textarea */
      }
    },
    [textareaRef],
  );

  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    if (!pending) return;
    pendingSelectionRef.current = null;
    applySelectionNow(pending);
  }, [text, applySelectionNow]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onEditMessage = (event: Event) => {
      const detail = (event as CustomEvent<EditUserMessageDetail | undefined>).detail;
      if (!detail || typeof detail.text !== 'string') return;
      const next = detail.text;
      const sel = { start: next.length, end: next.length, focus: true };
      onTextMutated?.();
      if (next === textRef.current) {
        applySelectionNow(sel);
        return;
      }
      pendingSelectionRef.current = sel;
      persistRef.current(next);
    };
    window.addEventListener(EDIT_USER_MESSAGE_EVENT, onEditMessage);
    return () => window.removeEventListener(EDIT_USER_MESSAGE_EVENT, onEditMessage);
  }, [applySelectionNow, onTextMutated]);

  const applyResult = useCallback(
    (result: MarkdownEditResult, focus = false) => {
      onTextMutated?.();
      const sel = { start: result.selectionStart, end: result.selectionEnd, focus };
      if (result.text === textRef.current) {
        applySelectionNow(sel);
        return;
      }
      pendingSelectionRef.current = sel;
      persistRef.current(result.text);
    },
    [applySelectionNow, onTextMutated],
  );

  const readState = useCallback(
    (el?: HTMLTextAreaElement | null): MarkdownEditState => {
      const target = el ?? textareaRef.current;
      const value = textRef.current;
      return {
        text: value,
        selectionStart: target?.selectionStart ?? value.length,
        selectionEnd: target?.selectionEnd ?? value.length,
      };
    },
    [textareaRef],
  );

  const insertCodeBlock = useCallback(() => {
    if (disabled) return;
    applyResult(applyCodeBlockFormat(readState()), true);
  }, [applyResult, disabled, readState]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (disabled) return false;
      const state = readState(event.currentTarget);
      const lower = event.key.toLowerCase();
      const primary = event.ctrlKey || event.metaKey;

      if (primary && !event.altKey) {
        if (!event.shiftKey && lower === 'b') {
          event.preventDefault();
          event.stopPropagation();
          applyResult(applyInlineFormat(state, '**'));
          return true;
        }
        if (!event.shiftKey && lower === 'i') {
          event.preventDefault();
          event.stopPropagation();
          applyResult(applyInlineFormat(state, '*'));
          return true;
        }
        if (!event.shiftKey && lower === 'e') {
          event.preventDefault();
          event.stopPropagation();
          applyResult(applyInlineFormat(state, '`'));
          return true;
        }
        if (event.shiftKey && lower === 'c') {
          event.preventDefault();
          event.stopPropagation();
          applyResult(applyCodeBlockFormat(state));
          return true;
        }
      }

      if (blockPopovers) return false;

      if (event.key === 'Tab' && !primary && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        applyResult(applyTabIndent(state, event.shiftKey));
        return true;
      }

      const isNewlineKey =
        event.key === 'Enter' &&
        !event.nativeEvent.isComposing &&
        !primary &&
        !event.altKey &&
        !shouldSendComposerMessage(event, sendKeyMode) &&
        (sendKeyMode === 'ctrl-enter' || event.shiftKey);

      if (isNewlineKey) {
        const next = applyMarkdownNewline(state);
        if (next) {
          event.preventDefault();
          applyResult(next);
          return true;
        }
      }

      return false;
    },
    [applyResult, blockPopovers, disabled, readState, sendKeyMode],
  );

  return { handleKeyDown, insertCodeBlock };
}

export function ComposerCodeBlockButton({
  disabled = false,
  onClick,
}: {
  disabled?: boolean;
  onClick: () => void;
}) {
  const { t } = useT();
  const label = t('composer.markdown.insertCodeBlock');
  return (
    <button
      type="button"
      className="composer-chip composer-chip--markdown"
      aria-label={label}
      title={t('composer.markdown.insertCodeBlockTitle')}
      disabled={disabled}
      data-testid="composer-insert-codeblock"
      onClick={onClick}
    >
      <Code2 size={12} aria-hidden="true" />
      <span className="composer-chip-label">{'</>'}</span>
    </button>
  );
}
