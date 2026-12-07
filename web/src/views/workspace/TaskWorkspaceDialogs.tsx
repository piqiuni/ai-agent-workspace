import { useEffect, useRef, useState } from 'react';
import { GitBranch, Plus, Tag, X } from 'lucide-react';
import type { TaskWorkspace } from '../../lib/api';
import { tagToneIndex } from '../../components/AgentProviderBadge';
import { IconButton, Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';

export interface CreateTaskWorkspaceTarget {
  hostId: string;
  projectCwd: string;
  projectName: string;
  defaultWorktree?: boolean;
}

export interface TaskWorkspaceDialogsProps {
  createTarget: CreateTaskWorkspaceTarget | null;
  renameTarget: TaskWorkspace | null;
  tagsTarget: TaskWorkspace | null;
  busy: boolean;
  error: string;
  onCloseCreate: () => void;
  onSubmitCreate: (input: {
    hostId: string;
    projectCwd: string;
    title: string;
    createWorktree: boolean;
    branchName: string;
  }) => void;
  onCloseRename: () => void;
  onSubmitRename: (workspace: TaskWorkspace, title: string) => void;
  onCloseTags: () => void;
  onSubmitTags: (workspace: TaskWorkspace, tags: string[]) => void;
}

function CreateTaskWorkspaceModal({
  target,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  target: CreateTaskWorkspaceTarget;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSubmit: TaskWorkspaceDialogsProps['onSubmitCreate'];
}) {
  const { t } = useT();
  const [title, setTitle] = useState('');
  const [createWorktree, setCreateWorktree] = useState(Boolean(target.defaultWorktree));
  const [branchName, setBranchName] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setTitle('');
    setCreateWorktree(Boolean(target.defaultWorktree));
    setBranchName('');
    inputRef.current?.focus();
  }, [target.hostId, target.projectCwd, target.defaultWorktree]);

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

  const canSubmit = Boolean(title.trim() || (createWorktree && branchName.trim())) && !busy;

  return (
    <div
      className="dialog-layer"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="dialog task-ws-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={
          createWorktree
            ? t('workspace.taskDialog.createWorktreeTitle')
            : t('workspace.taskDialog.createTitle')
        }
      >
        <header className="dialog-head">
          <h2>
            {createWorktree
              ? t('workspace.taskDialog.createWorktreeTitle')
              : t('workspace.taskDialog.createTitle')}
          </h2>
          <IconButton icon={X} label={t('common.action.close')} onClick={onClose} />
        </header>
        <form
          className="dialog-body"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmit) return;
            const resolvedTitle = title.trim() || branchName.trim();
            onSubmit({
              hostId: target.hostId,
              projectCwd: target.projectCwd,
              title: resolvedTitle,
              createWorktree,
              branchName: branchName.trim(),
            });
          }}
        >
          <p className="field-hint">
            {t('workspace.taskDialog.projectScope', { name: target.projectName })}
          </p>
          <label className="field">
            <span className="field-label">{t('workspace.taskDialog.titleLabel')}</span>
            <input
              ref={inputRef}
              type="text"
              maxLength={140}
              value={title}
              placeholder={t('workspace.taskDialog.titlePlaceholder')}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label className="task-ws-dialog__checkbox">
            <input
              type="checkbox"
              checked={createWorktree}
              onChange={(event) => setCreateWorktree(event.target.checked)}
            />
            <GitBranch size={13} aria-hidden="true" />
            <span>{t('workspace.taskDialog.worktreeToggle')}</span>
          </label>
          {createWorktree ? (
            <label className="field">
              <span className="field-label">{t('workspace.taskDialog.branchLabel')}</span>
              <input
                type="text"
                maxLength={120}
                value={branchName}
                placeholder={t('workspace.taskDialog.branchPlaceholder')}
                onChange={(event) => setBranchName(event.target.value)}
              />
            </label>
          ) : null}
          {error ? <div className="field-error">{error}</div> : null}
          <div className="dialog-foot">
            <button type="button" className="button button--small" disabled={busy} onClick={onClose}>
              {t('common.action.cancel')}
            </button>
            <button
              type="submit"
              className="button button--small button--accent"
              disabled={!canSubmit}
            >
              {busy ? <Spinner /> : null}
              {t('workspace.taskDialog.createAction')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function RenameTaskWorkspaceModal({
  target,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  target: TaskWorkspace;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (workspace: TaskWorkspace, title: string) => void;
}) {
  const { t } = useT();
  const [value, setValue] = useState(target.title);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setValue(target.title);
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [target.id, target.title]);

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
        aria-label={t('workspace.taskDialog.renameTitle')}
      >
        <header className="dialog-head">
          <h2>{t('workspace.taskDialog.renameTitle')}</h2>
          <IconButton icon={X} label={t('common.action.close')} onClick={onClose} />
        </header>
        <form
          className="dialog-body"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = value.trim();
            if (trimmed) onSubmit(target, trimmed);
          }}
        >
          <label className="field">
            <span className="field-label">{t('workspace.taskDialog.titleLabel')}</span>
            <input
              ref={inputRef}
              type="text"
              maxLength={140}
              value={value}
              placeholder={t('workspace.taskDialog.titlePlaceholder')}
              onChange={(event) => setValue(event.target.value)}
            />
          </label>
          {error ? <div className="field-error">{error}</div> : null}
          <div className="dialog-foot">
            <button type="button" className="button button--small" disabled={busy} onClick={onClose}>
              {t('common.action.cancel')}
            </button>
            <button
              type="submit"
              className="button button--small button--accent"
              disabled={busy || !value.trim()}
            >
              {t('common.action.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function ManageTaskWorkspaceTagsModal({
  target,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  target: TaskWorkspace;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (workspace: TaskWorkspace, tags: string[]) => void;
}) {
  const { t } = useT();
  const [tags, setTags] = useState<string[]>(() => target.tags ?? []);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setTags(target.tags ?? []);
    setDraft('');
    inputRef.current?.focus();
  }, [target.id, target.tags]);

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
    setTags((current) =>
      current.some((item) => item.toLowerCase() === trimmed.toLowerCase())
        ? current.filter((item) => item.toLowerCase() !== trimmed.toLowerCase())
        : current.length >= 20
          ? current
          : [...current, trimmed],
    );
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
        aria-label={t('workspace.taskDialog.tagsTitle')}
      >
        <header className="dialog-head">
          <h2>{t('workspace.taskDialog.tagsTitle')}</h2>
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
          {error ? <div className="field-error">{error}</div> : null}
          <div className="dialog-foot">
            <button type="button" className="button button--small" disabled={busy} onClick={onClose}>
              {t('common.action.cancel')}
            </button>
            <button
              type="button"
              className="button button--small button--accent"
              disabled={busy}
              onClick={() => onSubmit(target, tags)}
            >
              {t('common.action.save')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function TaskWorkspaceDialogs({
  createTarget,
  renameTarget,
  tagsTarget,
  busy,
  error,
  onCloseCreate,
  onSubmitCreate,
  onCloseRename,
  onSubmitRename,
  onCloseTags,
  onSubmitTags,
}: TaskWorkspaceDialogsProps) {
  return (
    <>
      {createTarget ? (
        <CreateTaskWorkspaceModal
          target={createTarget}
          busy={busy}
          error={error}
          onClose={onCloseCreate}
          onSubmit={onSubmitCreate}
        />
      ) : null}
      {renameTarget ? (
        <RenameTaskWorkspaceModal
          target={renameTarget}
          busy={busy}
          error={error}
          onClose={onCloseRename}
          onSubmit={onSubmitRename}
        />
      ) : null}
      {tagsTarget ? (
        <ManageTaskWorkspaceTagsModal
          target={tagsTarget}
          busy={busy}
          error={error}
          onClose={onCloseTags}
          onSubmit={onSubmitTags}
        />
      ) : null}
    </>
  );
}
