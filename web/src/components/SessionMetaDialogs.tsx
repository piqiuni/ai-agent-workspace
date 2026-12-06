import { useEffect, useRef, useState } from 'react';
import { Plus, Tag, X } from 'lucide-react';
import type { SessionSummary } from '../lib/api';
import { tagToneIndex } from './AgentProviderBadge';
import { IconButton } from './ui';
import { useT } from '../i18n/store';

export interface SessionMetaTarget {
  hostId: string;
  session: SessionSummary;
}

export interface SessionMetaToast {
  id: number;
  message: string;
  undoLabel?: string;
  onUndo?: () => void;
}

export interface SessionMetaDialogsProps {
  renameTarget: SessionMetaTarget | null;
  tagsTarget: SessionMetaTarget | null;
  busy: boolean;
  toast: SessionMetaToast | null;
  onCloseRename: () => void;
  onSubmitRename: (
    hostId: string,
    session: SessionSummary,
    customTitle: string | null,
  ) => void;
  onCloseTags: () => void;
  onSubmitTags: (
    hostId: string,
    session: SessionSummary,
    tags: string[],
  ) => void;
  onDismissToast: () => void;
}

function RenameSessionDialog({
  target,
  busy,
  onClose,
  onSubmit,
}: {
  target: SessionMetaTarget;
  busy: boolean;
  onClose: () => void;
  onSubmit: (
    hostId: string,
    session: SessionSummary,
    customTitle: string | null,
  ) => void;
}) {
  const { t } = useT();
  const [value, setValue] = useState(
    target.session.customTitle ?? target.session.title ?? '',
  );
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setValue(target.session.customTitle ?? target.session.title ?? '');
  }, [target.hostId, target.session.id, target.session.customTitle, target.session.title]);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [target.session.id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleSave = () => {
    const trimmed = value.trim();
    onSubmit(target.hostId, target.session, trimmed || null);
  };

  return (
    <div
      className="dialog-layer"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="dialog session-meta-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('console.sessionMeta.renameTitle')}
      >
        <header className="dialog-head">
          <h2>{t('console.sessionMeta.renameTitle')}</h2>
          <IconButton icon={X} label={t('common.action.close')} onClick={onClose} />
        </header>
        <form
          className="dialog-body"
          onSubmit={(event) => {
            event.preventDefault();
            handleSave();
          }}
        >
          <label className="field">
            <span className="field-label">{t('console.sessionMeta.renameLabel')}</span>
            <input
              ref={inputRef}
              type="text"
              maxLength={160}
              value={value}
              placeholder={t('console.sessionMeta.renamePlaceholder')}
              onChange={(event) => setValue(event.target.value)}
            />
          </label>
          <div className="dialog-foot">
            {target.session.customTitle ? (
              <button
                type="button"
                className="button button--small"
                disabled={busy}
                onClick={() => onSubmit(target.hostId, target.session, null)}
              >
                {t('console.sessionMeta.renameReset')}
              </button>
            ) : null}
            <button
              type="button"
              className="button button--small"
              disabled={busy}
              onClick={onClose}
            >
              {t('common.action.cancel')}
            </button>
            <button
              type="submit"
              className="button button--small button--accent"
              disabled={busy}
            >
              {t('common.action.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function ManageTagsDialog({
  target,
  busy,
  onClose,
  onSubmit,
}: {
  target: SessionMetaTarget;
  busy: boolean;
  onClose: () => void;
  onSubmit: (
    hostId: string,
    session: SessionSummary,
    tags: string[],
  ) => void;
}) {
  const { t } = useT();
  const [tags, setTags] = useState<string[]>(() => target.session.tags ?? []);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setTags(target.session.tags ?? []);
    setDraft('');
  }, [target.hostId, target.session.id, target.session.tags]);

  useEffect(() => {
    inputRef.current?.focus();
  }, [target.session.id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const presets = [
    t('console.sessionMeta.tagImportant'),
    t('console.sessionMeta.tagBug'),
    t('console.sessionMeta.tagFollowUp'),
    t('console.sessionMeta.tagInProgress'),
    t('console.sessionMeta.tagReference'),
  ];

  const hasTag = (candidate: string) =>
    tags.some((item) => item.toLowerCase() === candidate.toLowerCase());

  const toggleTag = (candidate: string) => {
    const trimmed = candidate.trim();
    if (!trimmed) return;
    setTags((current) => {
      if (current.some((item) => item.toLowerCase() === trimmed.toLowerCase())) {
        return current.filter((item) => item.toLowerCase() !== trimmed.toLowerCase());
      }
      if (current.length >= 20) return current;
      return [...current, trimmed];
    });
  };

  const addDraftTag = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (!hasTag(trimmed) && tags.length < 20) {
      setTags((current) => [...current, trimmed]);
    }
    setDraft('');
    inputRef.current?.focus();
  };

  return (
    <div
      className="dialog-layer"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="dialog session-meta-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('console.sessionMeta.tagsTitle')}
      >
        <header className="dialog-head">
          <h2>{t('console.sessionMeta.tagsTitle')}</h2>
          <IconButton icon={X} label={t('common.action.close')} onClick={onClose} />
        </header>
        <div className="dialog-body">
          <div className="session-tag-picker__section">
            <p className="session-tag-picker__section-label">
              {t('console.sessionMeta.tagsPresets')}
            </p>
            <div className="session-tag-picker__presets">
              {presets.map((preset) => {
                const selected = hasTag(preset);
                return (
                  <button
                    key={preset}
                    type="button"
                    className={`session-tag-picker__chip session-tag--tone-${tagToneIndex(preset)}${
                      selected ? ' is-selected' : ''
                    }`}
                    aria-pressed={selected}
                    onClick={() => toggleTag(preset)}
                  >
                    <Tag size={11} aria-hidden="true" />
                    <span>{preset}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="session-tag-picker__section">
            <p className="session-tag-picker__section-label">
              {t('console.sessionMeta.tagsSelected')}
            </p>
            {tags.length === 0 ? (
              <p className="field-hint">{t('console.sessionMeta.tagsEmpty')}</p>
            ) : (
              <div className="session-tag-picker__active">
                {tags.map((tag) => (
                  <span
                    key={tag}
                    className={`session-tag session-tag--tone-${tagToneIndex(tag)}`}
                  >
                    <span>{tag}</span>
                    <button
                      type="button"
                      className="session-tag-picker__remove"
                      aria-label={t('console.sessionMeta.removeTag', { tag })}
                      onClick={() => toggleTag(tag)}
                    >
                      <X size={10} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="session-tag-picker__section">
            <div className="session-tag-picker__input-row">
              <input
                ref={inputRef}
                type="text"
                maxLength={32}
                value={draft}
                placeholder={t('console.sessionMeta.tagsPlaceholder')}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    addDraftTag();
                  }
                }}
              />
              <button
                type="button"
                className="button button--small"
                disabled={!draft.trim()}
                onClick={addDraftTag}
              >
                <Plus size={12} aria-hidden="true" />
                {t('common.action.add')}
              </button>
            </div>
          </div>

          <div className="dialog-foot">
            <button
              type="button"
              className="button button--small"
              disabled={busy}
              onClick={onClose}
            >
              {t('common.action.cancel')}
            </button>
            <button
              type="button"
              className="button button--small button--accent"
              disabled={busy}
              onClick={() => onSubmit(target.hostId, target.session, tags)}
            >
              {t('common.action.save')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function SessionMetaDialogs({
  renameTarget,
  tagsTarget,
  busy,
  toast,
  onCloseRename,
  onSubmitRename,
  onCloseTags,
  onSubmitTags,
  onDismissToast,
}: SessionMetaDialogsProps) {
  const { t } = useT();

  return (
    <>
      {renameTarget ? (
        <RenameSessionDialog
          target={renameTarget}
          busy={busy}
          onClose={onCloseRename}
          onSubmit={onSubmitRename}
        />
      ) : null}

      {tagsTarget ? (
        <ManageTagsDialog
          target={tagsTarget}
          busy={busy}
          onClose={onCloseTags}
          onSubmit={onSubmitTags}
        />
      ) : null}

      {toast ? (
        <div
          className="session-meta-toast"
          role="status"
          aria-live="polite"
          data-testid="session-meta-toast"
        >
          <span>{toast.message}</span>
          {toast.onUndo ? (
            <button
              type="button"
              className="session-meta-toast__undo"
              onClick={() => {
                toast.onUndo?.();
                onDismissToast();
              }}
            >
              {toast.undoLabel ?? t('console.sessionMeta.undo')}
            </button>
          ) : null}
          <IconButton
            icon={X}
            iconSize={12}
            label={t('common.action.close')}
            onClick={onDismissToast}
          />
        </div>
      ) : null}
    </>
  );
}
