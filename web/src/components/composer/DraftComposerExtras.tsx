import * as React from 'react';
import { useMemo, useRef, useState, type RefObject } from 'react';
import { AtSign, ImagePlus } from 'lucide-react';
import { ApiError, type MediaRef, type ProviderId } from '../../lib/api';
import {
  insertPromptTemplateIntoDraft,
  usePluginEcosystem,
  type ContributedPromptTemplate,
} from '../../lib/pluginContributions';
import { useT } from '../../i18n/store';
import { IconButton, Spinner } from '../ui';
import {
  ComposerAttachmentsList,
  ComposerPickers,
  uploadComposerAttachments,
  useComposerPickers,
  type ComposerPickersState,
} from './ComposerPickers';
import { PromptTemplatesPopover, PromptTemplatesTrigger } from './PromptTemplatesPopover';

export interface UseDraftComposerExtrasOptions {
  hostId: string | null;
  provider: ProviderId;
  cwd?: string | null;
  workspaceId?: string | null;
  text: string;
  setText: (next: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onError: (message: string) => void;
  extraTemplates?: readonly ContributedPromptTemplate[];
}

export interface DraftComposerExtrasState {
  attachments: MediaRef[];
  uploading: boolean;
  mentionOpen: boolean;
  mentionPath: string;
  templatesOpen: boolean;
  templates: ContributedPromptTemplate[];
  pickers: ComposerPickersState;
  fileInputRef: RefObject<HTMLInputElement | null>;
  setMentionPath: (next: string) => void;
  attachFiles: (files: FileList | null) => Promise<void>;
  removeAttachment: (index: number) => void;
  clearAttachments: () => void;
  toggleMention: () => void;
  closeMention: () => void;
  insertFileMention: (rawPath: string) => void;
  toggleTemplates: () => void;
  closeTemplates: () => void;
  insertTemplate: (prompt: string) => void;
  closePopovers: () => void;
}

export function buildInsertMentionText(
  current: string,
  rawPath: string,
  caret?: number | null,
): string {
  const cleaned = rawPath.trim().replace(/^@+/, '');
  if (!cleaned) return current;
  const token = `@${cleaned} `;
  if (typeof caret === 'number' && caret >= 0 && caret <= current.length) {
    const before = current.slice(0, caret);
    const after = current.slice(caret);
    const prefix = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
    return `${before}${prefix}${token}${after}`;
  }
  if (!current.trim()) return token;
  const separator = /\s$/.test(current) ? '' : ' ';
  return `${current}${separator}${token}`;
}

export function useDraftComposerExtras({
  hostId,
  provider,
  cwd,
  workspaceId,
  text,
  setText,
  textareaRef,
  onError,
  extraTemplates,
}: UseDraftComposerExtrasOptions): DraftComposerExtrasState {
  const { t } = useT();
  const ecosystem = usePluginEcosystem();
  const [attachments, setAttachments] = useState<MediaRef[]>([]);
  const [uploading, setUploading] = useState(false);
  const [mentionPath, setMentionPath] = useState('');
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pickers = useComposerPickers({
    hostId,
    sessionId: null,
    isAgy: provider === 'agy',
    provider,
    cwd: cwd ?? null,
    workspaceId: workspaceId ?? null,
    disableSlash: false,
    capability: null,
    text,
    persistText: setText,
    onCloseMenus: () => setTemplatesOpen(false),
    t,
  });

  const templates = useMemo<ContributedPromptTemplate[]>(() => {
    const pluginList = extraTemplates ?? ecosystem.contributions.promptTemplates;
    const builtinSource = t('composer.draftExtras.builtinSource');
    const builtins: ContributedPromptTemplate[] = [
      {
        pluginId: 'builtin',
        pluginName: builtinSource,
        id: 'builtin-code-review',
        title: t('composer.draftExtras.builtinReviewTitle'),
        category: 'review',
        prompt: t('composer.draftExtras.builtinReviewPrompt'),
        targetProvider: 'any',
      },
      {
        pluginId: 'builtin',
        pluginName: builtinSource,
        id: 'builtin-bug-diagnosis',
        title: t('composer.draftExtras.builtinBugTitle'),
        category: 'debug',
        prompt: t('composer.draftExtras.builtinBugPrompt'),
        targetProvider: 'any',
      },
      {
        pluginId: 'builtin',
        pluginName: builtinSource,
        id: 'builtin-plan',
        title: t('composer.draftExtras.builtinPlanTitle'),
        category: 'plan',
        prompt: t('composer.draftExtras.builtinPlanPrompt'),
        targetProvider: 'any',
      },
    ];
    return [...pluginList, ...builtins];
  }, [ecosystem.contributions.promptTemplates, extraTemplates, t]);

  const insertFileMention = (rawPath: string) => {
    const caret = textareaRef.current?.selectionStart ?? null;
    const next = buildInsertMentionText(text, rawPath, caret);
    if (next !== text) setText(next);
    setMentionPath('');
    pickers.closePickers();
    textareaRef.current?.focus();
  };

  const attachFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const list = Array.from(files);
    const imageFiles = list.filter((file) => file.type.startsWith('image/'));
    const otherFiles = list.filter((file) => !file.type.startsWith('image/'));

    if (otherFiles.length > 0) {
      let draftText = text;
      for (const file of otherFiles) {
        draftText = buildInsertMentionText(draftText, file.name);
      }
      setText(draftText);
    }

    if (imageFiles.length > 0 && hostId) {
      setUploading(true);
      onError('');
      try {
        const dt = typeof DataTransfer !== 'undefined' ? new DataTransfer() : null;
        if (dt) {
          for (const img of imageFiles) dt.items.add(img);
        }
        const uploadList = dt ? dt.files : (imageFiles as unknown as FileList);
        const uploaded = await uploadComposerAttachments(hostId, uploadList, t);
        setAttachments((current) => [...current, ...uploaded]);
      } catch (cause) {
        const message =
          cause instanceof ApiError || cause instanceof Error
            ? cause.message
            : t('composer.error.attachmentUnavailable');
        onError(message);
      } finally {
        setUploading(false);
      }
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const insertTemplate = (prompt: string) => {
    setText(insertPromptTemplateIntoDraft(text, prompt));
    setTemplatesOpen(false);
    textareaRef.current?.focus();
  };

  return {
    attachments,
    uploading,
    mentionOpen: pickers.mentionOpen,
    mentionPath,
    templatesOpen,
    templates,
    pickers,
    fileInputRef,
    setMentionPath,
    attachFiles,
    removeAttachment: (index) =>
      setAttachments((current) => current.filter((_, i) => i !== index)),
    clearAttachments: () => {
      setAttachments([]);
      pickers.resetPickers();
    },
    toggleMention: () => {
      setTemplatesOpen(false);
      pickers.toggleMentionPicker();
    },
    closeMention: () => pickers.closePickers(),
    insertFileMention,
    toggleTemplates: () => {
      pickers.closePickers();
      setTemplatesOpen((open) => !open);
    },
    closeTemplates: () => setTemplatesOpen(false),
    insertTemplate,
    closePopovers: () => {
      pickers.closePickers();
      setTemplatesOpen(false);
    },
  };
}

export function DraftComposerPopovers({
  extras,
  provider,
  cwd,
}: {
  extras: DraftComposerExtrasState;
  provider: ProviderId;
  cwd?: string | null;
}) {
  return (
    <>
      <ComposerAttachmentsList
        attachments={extras.attachments}
        onRemove={extras.removeAttachment}
      />
      <ComposerPickers pickers={extras.pickers} cwd={cwd} />
      <PromptTemplatesPopover
        templates={extras.templates}
        provider={provider}
        open={extras.templatesOpen}
        onClose={extras.closeTemplates}
        onInsertDraft={extras.insertTemplate}
      />
    </>
  );
}

export function DraftComposerToolbar({
  extras,
  provider,
  disabled = false,
}: {
  extras: DraftComposerExtrasState;
  provider: ProviderId;
  disabled?: boolean;
}) {
  const { t } = useT();
  return (
    <div className="draft-composer-tools" data-testid="draft-composer-tools">
      <input
        ref={extras.fileInputRef}
        className="visually-hidden"
        type="file"
        accept="image/*,.txt,.md,.json,.ts,.tsx,.js,.jsx,.py,.rs,.go,.css,.html,.yml,.yaml,.toml"
        multiple
        onChange={(event) => void extras.attachFiles(event.target.files)}
      />
      <IconButton
        icon={ImagePlus}
        label={t('composer.draftExtras.attachMedia')}
        disabled={disabled || extras.uploading}
        data-testid="draft-attach-trigger"
        onClick={() => extras.fileInputRef.current?.click()}
      />
      {extras.uploading ? <Spinner size={12} /> : null}
      <IconButton
        icon={AtSign}
        label={t('composer.draftExtras.mentionFile')}
        disabled={disabled}
        aria-expanded={extras.mentionOpen}
        data-testid="draft-mention-trigger"
        onClick={extras.toggleMention}
      />
      <PromptTemplatesTrigger
        templates={extras.templates}
        provider={provider}
        disabled={disabled}
        open={extras.templatesOpen}
        onToggle={extras.toggleTemplates}
      />
    </div>
  );
}
