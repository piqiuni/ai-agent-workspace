import * as React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookmarkPlus,
  Eraser,
  History,
  Pencil,
  Pin,
  PinOff,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useT, type Translator } from '../../i18n/store';
import '../../i18n/uxOverhaulCatalogs';
import {
  MAX_INPUT_CHARS,
  MAX_INPUT_TITLE_CHARS,
  emptyInputReuseState,
  visibleRecentInputs,
  visibleSavedInputs,
  type InputReuseEntry,
  type InputReuseError,
  type InputReuseMutation,
  type InputReuseState,
} from '../../lib/inputReuse/model';
import {
  clearRecentInputHistory,
  editNamedInputTemplate,
  loadInputReuseState,
  removeInputForUser,
  saveNamedInputTemplate,
  setInputReuseHistory,
  toggleNamedInputPin,
} from '../../lib/inputReuse/store';
import { IconButton } from '../ui';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/54-input-reuse.css');
}

export interface InputReuseTriggerProps {
  open: boolean;
  disabled?: boolean;
  onToggle: () => void;
}

export function InputReuseTrigger({
  open,
  disabled = false,
  onToggle,
}: InputReuseTriggerProps) {
  const { t } = useT();
  return (
    <button
      type="button"
      className={`composer-chip composer-chip--input-reuse${open ? ' is-active' : ''}`}
      aria-label={t('composer.inputReuse.ariaOpen')}
      title={t('composer.inputReuse.ariaOpen')}
      aria-expanded={open}
      aria-controls="composer-input-reuse-popover"
      data-testid="composer-input-reuse-trigger"
      disabled={disabled}
      onClick={onToggle}
    >
      <History size={12} aria-hidden="true" />
      <span className="composer-chip-label">{t('composer.inputReuse.button')}</span>
    </button>
  );
}

interface EditorState {
  id?: string;
  text: string;
  title: string;
}

export interface InputReusePopoverProps {
  userId: string | null;
  currentText: string;
  open: boolean;
  onClose: () => void;
  onInsertDraft: (text: string) => void;
}

function defaultTitle(text: string): string {
  const first = text.split(/\r?\n/, 1)[0] ?? '';
  return first.trim().slice(0, 72);
}

function errorMessage(code: InputReuseError, t: Translator['t']): string {
  const key =
    code === 'template_limit'
      ? 'composer.inputReuse.errorTemplateLimit'
      : code === 'byte_limit'
        ? 'composer.inputReuse.errorByteLimit'
        : code === 'duplicate_text'
          ? 'composer.inputReuse.errorDuplicate'
          : code === 'storage_failure'
            ? 'composer.inputReuse.errorStorage'
          : code === 'title_required'
            ? 'composer.inputReuse.errorTitle'
            : code === 'invalid_text'
              ? 'composer.inputReuse.errorText'
              : code === 'not_found'
                ? 'composer.inputReuse.errorMissing'
                : 'composer.inputReuse.errorStorage';
  return t(key);
}

export function InputReusePopover({
  userId,
  currentText,
  open,
  onClose,
  onInsertDraft,
}: InputReusePopoverProps) {
  const { t } = useT();
  const searchRef = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef(true);
  const [state, setState] = useState<InputReuseState>(() =>
    emptyInputReuseState(userId ?? ''),
  );
  const [tab, setTab] = useState<'recent' | 'saved'>('recent');
  const [query, setQuery] = useState('');
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [error, setError] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);

  const recent = useMemo(() => visibleRecentInputs(state, query), [query, state]);
  const saved = useMemo(() => visibleSavedInputs(state, query), [query, state]);
  const visible = tab === 'recent' ? recent : saved;

  const load = () => {
    const next = loadInputReuseState(userId ?? '');
    setState(next);
  };

  useEffect(() => {
    if (!open) {
      if (restoreFocus.current) previousFocus.current?.focus();
      previousFocus.current = null;
      return;
    }
    restoreFocus.current = true;
    previousFocus.current = document.activeElement as HTMLElement | null;
    load();
    setQuery('');
    setTab('recent');
    setEditor(null);
    setError('');
    setConfirmClear(false);
    searchRef.current?.focus();
  }, [open]);

  if (!open) return null;

  const insert = (entry: InputReuseEntry) => {
    restoreFocus.current = false;
    onInsertDraft(entry.text);
    onClose();
  };

  const beginSave = (text: string) => {
    const normalized = text.trim() ? text : '';
    if (!normalized) return;
    setError('');
    setEditor({ text: normalized, title: defaultTitle(normalized) });
  };

  const beginEdit = (entry: InputReuseEntry) => {
    setError('');
    setEditor({ id: entry.id, text: entry.text, title: entry.title });
  };

  const submitEditor = () => {
    if (!editor || !userId) return;
    const title = editor.title.trim();
    const result = editor.id
      ? editNamedInputTemplate(userId, editor.id, editor.text, title)
      : saveNamedInputTemplate(userId, editor.text, title);
    if (!result.ok) {
      setError(errorMessage(result.code ?? 'invalid_text', t));
      return;
    }
    setState(result.state);
    setEditor(null);
    setError('');
    setTab('saved');
  };

  const applyMutation = (result: InputReuseMutation): boolean => {
    if (!result.ok) {
      setError(errorMessage(result.code ?? 'storage_failure', t));
      return false;
    }
    setError('');
    setState(result.state);
    return true;
  };

  const togglePin = (entry: InputReuseEntry) => {
    if (!userId) return;
    applyMutation(toggleNamedInputPin(userId, entry.id));
  };

  const remove = (entry: InputReuseEntry) => {
    if (!userId) return;
    applyMutation(removeInputForUser(userId, entry.id));
  };

  const clearHistory = () => {
    if (!userId) return;
    if (applyMutation(clearRecentInputHistory(userId))) setConfirmClear(false);
  };

  const toggleHistory = () => {
    if (!userId) return;
    applyMutation(setInputReuseHistory(userId, !state.historyEnabled));
  };

  return (
    <div
      className="composer-picker plugin-templates-popover input-reuse-popover"
      id="composer-input-reuse-popover"
      role="dialog"
      aria-label={t('composer.inputReuse.title')}
      data-testid="composer-input-reuse-popover"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
          return;
        }
        if (event.key === 'Enter' && event.target === searchRef.current && visible[0]) {
          event.preventDefault();
          insert(visible[0]);
        }
      }}
    >
      <div className="composer-picker-head">
        <History size={12} aria-hidden="true" />
        <span>{t('composer.inputReuse.title')}</span>
        <span className="composer-picker-head-actions">
          <IconButton icon={X} label={t('composer.inputReuse.close')} onClick={onClose} />
        </span>
      </div>

      <div className="input-reuse-controls">
        <label className="composer-picker-search input-reuse-search">
          <Search size={12} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            aria-label={t('composer.inputReuse.searchLabel')}
            placeholder={t('composer.inputReuse.searchPlaceholder')}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>

        <div className="input-reuse-tabs" role="group" aria-label={t('composer.inputReuse.tabsLabel')}>
          <button
            type="button"
            className={`input-reuse-tab${tab === 'recent' ? ' is-active' : ''}`}
            aria-pressed={tab === 'recent'}
            onClick={() => setTab('recent')}
          >
            {t('composer.inputReuse.tabRecentCount', { count: recent.length })}
          </button>
          <button
            type="button"
            className={`input-reuse-tab${tab === 'saved' ? ' is-active' : ''}`}
            aria-pressed={tab === 'saved'}
            onClick={() => setTab('saved')}
          >
            {t('composer.inputReuse.tabSavedCount', { count: saved.length })}
          </button>
        </div>
      </div>

      {!userId ? (
        <div className="composer-picker-empty">{t('composer.inputReuse.unknownUser')}</div>
      ) : null}

      {error ? <div className="field-error" role="alert">{error}</div> : null}

      {editor ? (
        <form
          className="input-reuse-editor"
          onSubmit={(event) => {
            event.preventDefault();
            submitEditor();
          }}
        >
          <label className="field">
            <span>{t('composer.inputReuse.titleLabel')}</span>
            <input
              value={editor.title}
              maxLength={MAX_INPUT_TITLE_CHARS}
              placeholder={t('composer.inputReuse.titlePlaceholder')}
              onChange={(event) => setEditor({ ...editor, title: event.target.value })}
            />
          </label>
          <label className="field">
            <span>{t('composer.inputReuse.textLabel')}</span>
            <textarea
              rows={5}
              value={editor.text}
              maxLength={MAX_INPUT_CHARS}
              onChange={(event) => setEditor({ ...editor, text: event.target.value })}
            />
          </label>
          <div className="input-reuse-editor__actions">
            <button type="button" className="button button--small" onClick={() => setEditor(null)}>
              {t('common.action.cancel')}
            </button>
            <button
              type="submit"
              className="button button--small button--accent"
              disabled={!editor.title.trim() || !editor.text.trim()}
            >
              {t('common.action.save')}
            </button>
          </div>
        </form>
      ) : (
        <div className="plugin-templates-list">
          {visible.length === 0 ? (
            <div className="composer-picker-empty">
              {tab === 'recent'
                ? state.historyEnabled
                  ? t('composer.inputReuse.emptyRecent')
                  : t('composer.inputReuse.historyOff')
                : t('composer.inputReuse.emptySaved')}
            </div>
          ) : (
            visible.map((entry) => (
              <div className="input-reuse-row" key={entry.id}>
                <button
                  type="button"
                  className="composer-picker-item input-reuse-row__main"
                  aria-label={t('composer.inputReuse.insertAria', {
                    title: entry.title || defaultTitle(entry.text),
                  })}
                  data-input-reuse-id={entry.id}
                  onClick={() => insert(entry)}
                >
                  <span className="input-reuse-row__head">
                    {entry.pinned ? <Pin size={11} aria-hidden="true" /> : null}
                    <strong>{entry.title || defaultTitle(entry.text)}</strong>
                  </span>
                  <span className="input-reuse-row__preview">{entry.text.slice(0, 180)}</span>
                </button>
                <div className="input-reuse-row__actions">
                  {entry.favorite ? (
                    <>
                      <IconButton
                        icon={entry.pinned ? PinOff : Pin}
                        label={entry.pinned
                          ? t('composer.inputReuse.unpinAria')
                          : t('composer.inputReuse.pinAria')}
                        onClick={() => togglePin(entry)}
                      />
                      <IconButton
                        icon={Pencil}
                        label={t('composer.inputReuse.editAria')}
                        onClick={() => beginEdit(entry)}
                      />
                    </>
                  ) : (
                    <IconButton
                      icon={BookmarkPlus}
                      label={t('composer.inputReuse.saveRecentAria')}
                      onClick={() => beginSave(entry.text)}
                    />
                  )}
                  <IconButton
                    icon={Trash2}
                    label={t('composer.inputReuse.deleteAria')}
                    onClick={() => remove(entry)}
                  />
                </div>
              </div>
            ))
          )}
        </div>
      )}

      <div className="input-reuse-foot" title={t('composer.inputReuse.draftOnlyHint')}>
        <label className="input-reuse-history__toggle" title={t('composer.inputReuse.historyHint')}>
          <input
            type="checkbox"
            checked={state.historyEnabled}
            disabled={!userId}
            onChange={toggleHistory}
          />
          <span>{t('composer.inputReuse.historyToggle')}</span>
        </label>
        <div className="input-reuse-foot__actions">
          <button
            type="button"
            className="button button--small"
            disabled={!userId || !currentText.trim()}
            onClick={() => beginSave(currentText)}
          >
            <BookmarkPlus size={12} aria-hidden="true" />
            {t('composer.inputReuse.saveCurrent')}
          </button>
          {tab === 'recent' && recent.length > 0 ? (
            <button
              type="button"
              className={`button button--small${confirmClear ? ' button--danger' : ''}`}
              onClick={() => {
                if (!confirmClear) setConfirmClear(true);
                else clearHistory();
              }}
            >
              <Eraser size={12} aria-hidden="true" />
              {confirmClear
                ? t('composer.inputReuse.confirmClear')
                : t('composer.inputReuse.clearRecent')}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
