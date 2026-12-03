import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowRight,
  AtSign,
  Bot,
  ChevronUp,
  FileCode2,
  ImagePlus,
  Link2,
  Search,
  Shield,
  Send,
  CircleStop,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type FileHit,
  type MentionCitation,
  type MentionHit,
  type MediaRef,
  type ModelInfo,
  type HostProviderCapability,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { readComposerDraft, writeComposerDraft } from '../lib/composerDraft';
import { basename, formatBytes, shortId } from '../lib/format';
import { isNativeSlashCommandCandidate } from '../lib/inputSemantics';
import { mentionChipView, mentionProviderLabel, mentionSendError } from '../lib/mentions';
import {
  composerInterruptAllowed,
  composerMentionMode,
  composerSendBlockReason,
  composerSendAllowed,
  nativeTerminalHandoff,
  nativeSlashBlockReason,
} from '../lib/providerCapability';
import { IconButton, Spinner } from './ui';
import { ComposerInputHandoff } from './ComposerInputHandoff';
import { tNow, useT } from '../i18n/store';
import type { MessageKey } from '../i18n/types';

type Permission = 'default' | 'readonly' | 'workspace' | 'full';

const PERMISSION_ITEMS: Array<[Permission, MessageKey, MessageKey]> = [
  ['default', 'composer.permission.default', 'composer.permission.defaultHint'],
  ['readonly', 'composer.permission.readonly', 'composer.permission.readonlyHint'],
  ['workspace', 'composer.permission.workspace', 'composer.permission.workspaceHint'],
  ['full', 'composer.permission.full', 'composer.permission.fullHint'],
];

interface PendingMessage {
  id: string;
  text: string;
  attachments: MediaRef[];
  citationSnapshotIds?: string[];
  queued?: boolean;
}

interface CitationDraft {
  identityKey: string;
  hostName: string | null;
  citation: MentionCitation;
}

export function Composer({
  hostId,
  sessionId,
  running,
  activeTurnId,
  sessionModel,
  sessionEffort,
  cwd,
  provider,
  agyConversationId,
  onNativeTerminalHandoff,
}: {
  hostId: string | null;
  sessionId: string | null;
  running: boolean;
  activeTurnId: string | null;
  sessionModel?: string | null;
  sessionEffort?: string | null;
  cwd?: string | null;
  provider?: 'codex' | 'agy';
  agyConversationId?: string | null;
  onNativeTerminalHandoff?: (draft: string) => void;
}) {
  const { t } = useT();
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<MediaRef[]>([]);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [confirmInterrupt, setConfirmInterrupt] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [permission, setPermission] = useState<Permission>('default');
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelOverride, setModelOverride] = useState('');
  const [effortOverride, setEffortOverride] = useState('');
  const [menu, setMenu] = useState<'none' | 'permission' | 'model' | 'effort'>('none');
  const [picker, setPicker] = useState<
    { kind: 'files'; start: number; end: number; query: string } | null
  >(null);
  const [pickerIndex, setPickerIndex] = useState(0);
  const [fileHits, setFileHits] = useState<FileHit[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [providerCapability, setProviderCapability] = useState<HostProviderCapability | null>(null);
  const [citations, setCitations] = useState<CitationDraft[]>([]);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionHits, setMentionHits] = useState<MentionHit[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionError, setMentionError] = useState('');
  const [mentionBusyKey, setMentionBusyKey] = useState('');
  const mentionInputRef = useRef<HTMLInputElement>(null);

  const capability =
    providerCapability?.hostId === hostId && providerCapability.provider === provider
      ? providerCapability
      : null;
  const hasSession = !!hostId && !!sessionId;
  const disabled = !hasSession || !composerSendAllowed(capability);
  const canInterrupt = hasSession && composerInterruptAllowed(capability);
  const sendBlockReason = composerSendBlockReason(capability, t);
  const slashBlockReason = nativeSlashBlockReason(capability, t);
  const nativeHandoff = nativeTerminalHandoff(capability, text);
  const slashWarning =
    !nativeHandoff.visible &&
    slashBlockReason &&
    error !== slashBlockReason &&
    isNativeSlashCommandCandidate(text)
      ? slashBlockReason
      : '';
  const pendingKey = hostId && sessionId ? `codex.pending.${hostId}:${sessionId}` : '';

  useEffect(() => {
    if (!pendingKey) {
      setPending([]);
      return;
    }
    try {
      const raw = desktopBridge.storage.getItem(pendingKey);
      const parsed = raw ? JSON.parse(raw) : [];
      setPending(Array.isArray(parsed) ? (parsed as PendingMessage[]) : []);
    } catch {
      setPending([]);
    }
  }, [pendingKey]);

  // Restore a local draft when the selected session changes. Drafts belong to
  // one Host/session pair and never leave this device's storage.
  useEffect(() => {
    if (!hostId || !sessionId) return;
    const draft = readComposerDraft(desktopBridge.storage, hostId, sessionId);
    setText(draft?.text ?? '');
    setPicker(null);
  }, [hostId, sessionId]);

  const storePending = (next: PendingMessage[]) => {
    setPending(next);
    if (!pendingKey) return;
    try {
      if (next.length) desktopBridge.storage.setItem(pendingKey, JSON.stringify(next));
      else desktopBridge.storage.removeItem(pendingKey);
    } catch {
      /* storage is a convenience, not a requirement */
    }
  };

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    const height = Math.min(input.scrollHeight, 180);
    input.style.height = `${height}px`;
    input.style.overflowY = input.scrollHeight > 180 ? 'auto' : 'hidden';
  }, [text]);

  const isAgy = provider === 'agy' && Boolean(agyConversationId);
  const matchedModel =
    models.find((entry) => entry.id === modelOverride) ??
    models.find((entry) => entry.id === sessionModel || entry.displayName === sessionModel);
  const displayModel = modelOverride
    ? matchedModel?.displayName ?? modelOverride
    : sessionModel ?? matchedModel?.displayName ?? t('composer.display.model');
  const displayEffort = effortOverride || sessionEffort || '';
  const permissionLabel =
    permission === 'full'
      ? t('composer.permission.full')
      : permission === 'workspace'
        ? t('composer.permission.workspace')
        : permission === 'readonly'
          ? t('composer.permission.readonly')
          : t('composer.permission.default');
  const baseEfforts = matchedModel?.supportedReasoningEfforts?.length
    ? matchedModel.supportedReasoningEfforts
    : sessionModel
      ? ['low', 'medium', 'high', 'xhigh', 'max']
      : [];
  const effortOptions =
    sessionEffort && !baseEfforts.includes(sessionEffort)
      ? [sessionEffort, ...baseEfforts]
      : baseEfforts;

  useEffect(() => {
    if (!hostId || !provider) {
      setProviderCapability(null);
      return;
    }
    setProviderCapability(null);
    let active = true;
    void api
      .providerCapabilities(hostId)
      .then((result) => {
        if (!active) return;
        setProviderCapability(
          result.providers.find((entry) => entry.provider === provider) ?? null,
        );
      })
      .catch(() => {
        if (active) setProviderCapability(null);
      });
    return () => {
      active = false;
    };
  }, [hostId, provider]);

  useEffect(() => {
    if (!hostId || isAgy) return;
    void api
      .models(hostId)
      .then((result) => {
        setModels(result.models);
      })
      .catch(() => setModels([]));
  }, [hostId]);

  const resetDraft = () => {
    setText('');
    if (hostId && sessionId) {
      writeComposerDraft(desktopBridge.storage, hostId, sessionId, '');
    }
    setAttachments([]);
    setPicker(null);
    setCitations([]);
    setMentionOpen(false);
  };

  const persistText = (next: string) => {
    setText(next);
    if (hostId && sessionId) {
      writeComposerDraft(desktopBridge.storage, hostId, sessionId, next);
    }
  };

  const pickerItems = picker?.kind === 'files' ? fileHits : [];

  useEffect(() => {
    if (picker?.kind !== 'files' || !hostId || !sessionId) return;
    setFilesLoading(true);
    let active = true;
    void api
      .files(hostId, sessionId, picker.query)
      .then((result) => {
        if (active) setFileHits(result.files);
      })
      .catch(() => {
        if (active) setFileHits([]);
      })
      .finally(() => {
        if (active) setFilesLoading(false);
      });
    return () => {
      active = false;
    };
  }, [picker?.kind === 'files' ? picker.query ?? '' : '', hostId, sessionId]);

  useEffect(() => {
    if (!mentionOpen) return;
    let active = true;
    setMentionLoading(true);
    setMentionError('');
    const timer = window.setTimeout(() => {
      void api
        .mentionIndex({ search: mentionQuery, archived: 'all', limit: 40 })
        .then((result) => {
          if (active) setMentionHits(result.mentions);
        })
        .catch((cause) => {
          if (!active) return;
          setMentionHits([]);
          setMentionError(messageOf(cause, t('composer.error.searchConversations')));
        })
        .finally(() => {
          if (active) setMentionLoading(false);
        });
    }, mentionQuery.trim() ? 180 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [mentionOpen, mentionQuery]);

  const syncPicker = (value: string, caret: number) => {
    // The typed `@` file picker is a workbench convenience only. When the
    // Provider owns native mention syntax the draft is left untouched; the
    // separate conversation citation picker opens from its explicit chip.
    if (isAgy || composerMentionMode(capability) !== 'picker') {
      setPicker(null);
      return;
    }
    const before = value.slice(0, caret);
    const match = /(?:^|\s)@([^\s@/]*)$/.exec(before);
    if (!match) {
      setPicker(null);
      return;
    }
    const kind = 'files';
    const query = match[1] ?? '';
    const start = caret - query.length - 1;
    if (picker?.kind !== kind || (picker?.query ?? '') !== query || picker?.start !== start) {
      setPickerIndex(0);
      if (kind === 'files') setFileHits([]);
    }
    setMentionOpen(false);
    setPicker({ kind, start, end: caret, query });
  };

  const chooseFile = (hit: FileHit) => {
    if (!picker) return;
    const mention = `@${hit.path} `;
    persistText(text.slice(0, picker.start) + mention + text.slice(picker.end));
    setPicker(null);
  };

  const toggleMentionPicker = () => {
    setMenu('none');
    setMentionError('');
    if (mentionOpen) {
      setMentionOpen(false);
      return;
    }
    setMentionQuery('');
    setMentionOpen(true);
  };

  const addCitation = async (hit: MentionHit) => {
    if (mentionBusyKey) return;
    setMentionBusyKey(hit.identityKey);
    setMentionError('');
    try {
      const result = await api.resolveMention({
        provider: hit.provider,
        hostId: hit.hostId,
        nativeId: hit.nativeId,
        identityKey: hit.identityKey,
        turns: 3,
      });
      setCitations((current) =>
        current.some((entry) => entry.identityKey === result.citation.identityKey)
          ? current
          : [
              ...current,
              {
                identityKey: result.citation.identityKey,
                hostName: hit.hostName,
                citation: result.citation,
              },
            ],
      );
      setMentionOpen(false);
      setMentionQuery('');
    } catch (cause) {
      setMentionError(messageOf(cause, t('composer.error.resolveConversation')));
    } finally {
      setMentionBusyKey('');
    }
  };

  const removeCitation = (identityKey: string) => {
    setCitations((current) => current.filter((entry) => entry.identityKey !== identityKey));
  };

  const citationSendError = mentionSendError(citations.length, !isAgy, t);

  const deliver = async (message: PendingMessage, mode?: 'auto' | 'steer') => {
    if (!hostId || !sessionId) return;
    if (isAgy && agyConversationId) {
      await api.agySend(hostId, agyConversationId, message.text);
      return { ok: true, mode: 'start' };
    }
    return api.sendMessage(hostId, sessionId, {
      text: message.text,
      images: message.attachments.length > 0 ? message.attachments : undefined,
      mode,
      model: modelOverride || undefined,
      effort: effortOverride || undefined,
      permission: permission === 'default' ? undefined : permission,
      context:
        message.citationSnapshotIds && message.citationSnapshotIds.length > 0
          ? { citationSnapshotIds: message.citationSnapshotIds }
          : undefined,
    });
  };

  const queue = () => {
    if (!text.trim() || disabled) return;
    if (citationSendError) {
      setError(citationSendError);
      return;
    }
    if (slashBlockReason && isNativeSlashCommandCandidate(text)) {
      setError(slashBlockReason);
      return;
    }
    storePending([
      ...pending,
      {
        id: `pending-${Date.now()}-${pending.length}`,
        text,
        attachments,
        citationSnapshotIds: citations.map((entry) => entry.citation.snapshotId),
      },
    ]);
    resetDraft();
    setError('');
  };

  const send = async () => {
    if (disabled || !text.trim() || busy) return;
    if (citationSendError) {
      setError(citationSendError);
      return;
    }
    if (slashBlockReason && isNativeSlashCommandCandidate(text)) {
      setError(slashBlockReason);
      return;
    }
    if (running) {
      if (isAgy) return;
      if (attachments.length > 0) {
        const message = {
          id: `steer-${Date.now()}-${pending.length}`,
          text,
          attachments,
          citationSnapshotIds: citations.map((entry) => entry.citation.snapshotId),
        };
        storePending([...pending, message]);
        resetDraft();
        await steer(message);
        return;
      }
      queue();
      return;
    }

    setBusy(true);
    setError('');
    try {
      const message = {
        id: 'draft',
        text,
        attachments,
        citationSnapshotIds: citations.map((entry) => entry.citation.snapshotId),
      };
      const result = await deliver(message, 'auto');
      resetDraft();
      if (result?.mode === 'queue') {
        storePending([
          ...pending,
          { ...message, id: `queued-${Date.now()}-${pending.length}`, queued: true },
        ]);
      }
    } catch (cause) {
      setError(messageOf(cause, t('composer.error.send')));
    } finally {
      setBusy(false);
    }
  };

  const steer = async (message: PendingMessage) => {
    if (disabled || !hostId || !sessionId || busy) return;
    if (citationSendError) {
      setError(citationSendError);
      return;
    }
    if (slashBlockReason && isNativeSlashCommandCandidate(message.text)) {
      setError(slashBlockReason);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await deliver(message, 'steer');
      storePending(pending.filter((item) => item.id !== message.id));
    } catch (cause) {
      setError(messageOf(cause, t('composer.error.steer')));
    } finally {
      setBusy(false);
    }
  };

  const interrupt = async () => {
    if (!canInterrupt || !hostId || !sessionId || busy) return;
    setBusy(true);
    setError('');
    try {
      if (isAgy && agyConversationId) await api.agyInterrupt(hostId, agyConversationId);
      else await api.interrupt(hostId, sessionId, activeTurnId ?? undefined);
      setConfirmInterrupt(false);
    } catch (cause) {
      setError(messageOf(cause, t('composer.error.interrupt')));
    } finally {
      setBusy(false);
    }
  };

  const attach = async (files: FileList | null) => {
    if (!files || files.length === 0 || !hostId) return;
    setUploading(true);
    setError('');
    const next: MediaRef[] = [];
    try {
      for (const file of Array.from(files)) {
        try {
          const media = await api.uploadMedia(hostId, file);
          next.push(media);
        } catch (cause) {
          if (
            cause instanceof ApiError &&
            (cause.status === 404 || cause.status === 405)
          ) {
            if (file.size > 5 * 1024 * 1024) {
              throw new Error(t('composer.error.fileTooLarge', { name: file.name }));
            }
            next.push({
              kind: 'image',
              url: await fileToDataUrl(file),
              name: file.name,
              bytes: file.size,
              mime: file.type,
            });
          } else {
            throw cause;
          }
        }
      }
      setAttachments((current) => [...current, ...next]);
    } catch (cause) {
      setError(messageOf(cause, t('composer.error.attachmentUnavailable')));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (picker) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setPicker(null);
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setPickerIndex((current) =>
          pickerItems.length ? (current + 1) % pickerItems.length : 0,
        );
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setPickerIndex((current) =>
          pickerItems.length ? (current - 1 + pickerItems.length) % pickerItems.length : 0,
        );
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const choice = pickerItems[Math.min(pickerIndex, pickerItems.length - 1)];
        if (!choice) return;
        chooseFile(choice as FileHit);
        return;
      }
    }
    if (mentionOpen && event.key === 'Escape') {
      event.preventDefault();
      setMentionOpen(false);
      return;
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <div
      className="composer-zone"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        if (menu === 'none' && !mentionOpen && !picker) return;
        event.preventDefault();
        setMenu('none');
        setMentionOpen(false);
        setPicker(null);
      }}
    >
      {pending.length > 0 ? (
        <div className="pending-list">
          {pending.map((message) => (
            <div className="pending-row" key={message.id}>
              <span className="pending-mark" aria-hidden="true" />
              <span className="pending-text" title={message.text}>
                {message.text}
              </span>
              {message.attachments.length > 0 ? (
                <span className="pending-note">
                  {t('composer.pending.images', { count: message.attachments.length })}
                </span>
              ) : null}
              {message.queued ? (
                <span className="pending-note">{t('composer.pending.queued')}</span>
              ) : (
                <button
                  type="button"
                  className="button button--small button--ghost pending-steer"
                  disabled={busy || disabled}
                  onClick={() => void steer(message)}
                >
                  <ArrowRight size={12} aria-hidden="true" />
                  {t('composer.pending.steer')}
                </button>
              )}
              <IconButton
                icon={X}
                label={
                  message.queued
                    ? t('composer.pending.hide')
                    : t('composer.pending.dismiss')
                }
                onClick={() =>
                  storePending(pending.filter((item) => item.id !== message.id))
                }
              />
            </div>
          ))}
        </div>
      ) : null}

      {attachments.length > 0 ? (
        <div className="attachment-list">
          {attachments.map((attachment, index) => (
            <div className="attachment-row" key={`${attachment.url}-${index}`}>
              <ImagePlus size={12} aria-hidden="true" />
              <span>
                {attachment.name ??
                  basename(attachment.path ?? '') ??
                  t('composer.attachment.image')}
              </span>
              {attachment.bytes ? (
                <span className="muted">{formatBytes(attachment.bytes)}</span>
              ) : null}
              <IconButton
                icon={Trash2}
                label={t('composer.aria.removeAttachment')}
                onClick={() =>
                  setAttachments((current) => current.filter((_, itemIndex) => itemIndex !== index))
                }
              />
            </div>
          ))}
        </div>
      ) : null}

      {citations.length > 0 ? (
        <div className="citation-list">
          {citations.map((entry) => {
            const view = mentionChipView(entry.citation, entry.hostName, t);
            return (
              <div className="citation-row" key={entry.identityKey}>
                <Link2 size={13} aria-hidden="true" />
                <div className="citation-main">
                  <span className="citation-title" title={entry.citation.summary.title}>
                    {view.title}
                  </span>
                  <span className="citation-meta">
                    {view.source} · {view.snapshot}
                    {view.truncated ? ` · ${t('composer.citation.truncated')}` : ''}
                  </span>
                  {view.preview ? (
                    <span className="citation-preview">{view.preview}</span>
                  ) : null}
                </div>
                <IconButton
                  icon={X}
                  label={t('composer.aria.removeCitation')}
                  onClick={() => removeCitation(entry.identityKey)}
                />
              </div>
            );
          })}
        </div>
      ) : null}

      {confirmInterrupt ? (
        <div className="interrupt-confirm">
          <span>
            {t('composer.interrupt.confirm', {
              id: activeTurnId ? shortId(activeTurnId, 8) : t('composer.interrupt.current'),
            })}
          </span>
          <button type="button" className="button button--small" onClick={() => setConfirmInterrupt(false)}>
            {t('common.action.cancel')}
          </button>
          <button
            type="button"
            className="button button--small button--danger"
            disabled={busy || !canInterrupt}
            onClick={() => void interrupt()}
          >
            {t('composer.action.interrupt')}
          </button>
        </div>
      ) : null}

      {error ? <div className="composer-error">{error}</div> : null}

      {hasSession && sendBlockReason ? (
        <div className="composer-capability-warning">{sendBlockReason}</div>
      ) : null}

      {slashWarning ? <div className="composer-capability-warning">{slashWarning}</div> : null}

      {hasSession ? (
        <ComposerInputHandoff
          descriptor={capability}
          draft={text}
          providerLabel={provider === 'agy' ? 'AGY' : 'Codex'}
          onOpenTerminal={onNativeTerminalHandoff}
        />
      ) : null}

      {picker ? (
        <div className="composer-picker">
          <div className="composer-picker-head">
            {picker.kind === 'files' ? (
              <>
                <AtSign size={12} aria-hidden="true" />
                <span>{t('composer.picker.files')}</span>
                {filesLoading ? <Spinner size={10} /> : null}
              </>
            ) : null}
          </div>
          {pickerItems.length === 0 ? (
            <div className="composer-picker-empty">
              {picker.kind === 'files'
                ? filesLoading
                  ? t('composer.picker.searchingWorkspace')
                  : cwd
                    ? t('composer.picker.noMatchingFiles')
                    : t('composer.picker.noWorkspace')
                : t('composer.picker.noMatchingFiles')}
            </div>
          ) : (
            pickerItems.map((entry, index) =>
              picker.kind === 'files' ? (
                <button
                  type="button"
                  key={`${(entry as FileHit).root}-${(entry as FileHit).path}`}
                  className={`composer-picker-item${index === pickerIndex ? ' is-active' : ''}`}
                  onClick={() => chooseFile(entry as FileHit)}
                >
                  <FileCode2 size={12} aria-hidden="true" />
                  <span className="composer-picker-label">{(entry as FileHit).name}</span>
                  <span className="composer-picker-path">{(entry as FileHit).path}</span>
                </button>
              ) : null,
            )
          )}
        </div>
      ) : null}

      {mentionOpen ? (
        <div className="composer-picker composer-picker--mention" id="composer-mention-picker">
          <div className="composer-picker-head">
            <Link2 size={12} aria-hidden="true" />
            <span>{t('composer.picker.conversations')}</span>
            {mentionLoading ? <Spinner size={10} /> : null}
            <span className="composer-picker-head-actions">
              <IconButton
                icon={X}
                label={t('composer.aria.closePicker')}
                onClick={() => setMentionOpen(false)}
              />
            </span>
          </div>
          <div className="composer-picker-search">
            <Search size={12} aria-hidden="true" />
            <input
              ref={mentionInputRef}
              value={mentionQuery}
              placeholder={t('composer.picker.conversations')}
              aria-label={t('composer.aria.searchCitation')}
              onChange={(event) => setMentionQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setMentionOpen(false);
                  return;
                }
                if (event.key === 'Enter' && mentionHits[0]) {
                  event.preventDefault();
                  void addCitation(mentionHits[0]);
                }
              }}
            />
          </div>
          {mentionError ? (
            <div className="composer-picker-empty composer-picker-error">{mentionError}</div>
          ) : null}
          {mentionHits.length === 0 ? (
            <div className="composer-picker-empty">
              {mentionLoading
                ? t('composer.picker.searchingConversations')
                : mentionQuery.trim()
                  ? t('composer.picker.noMatchingConversations')
                  : t('composer.picker.noConversations')}
            </div>
          ) : (
            mentionHits.map((hit) => (
              <button
                type="button"
                key={hit.identityKey}
                className="composer-picker-item composer-picker-item--mention"
                disabled={Boolean(mentionBusyKey)}
                onClick={() => void addCitation(hit)}
              >
                <Link2 size={12} aria-hidden="true" />
                <span className="composer-picker-label composer-picker-label--mention">
                  {hit.title || t('composer.picker.untitled')}
                </span>
                <span className="composer-picker-path">
                  {mentionProviderLabel(hit.provider)} · {hit.hostName ?? hit.hostId}
                </span>
                {mentionBusyKey === hit.identityKey ? <Spinner size={10} /> : null}
              </button>
            ))
          )}
        </div>
      ) : null}

      <div className="composer">
        <input
          ref={fileInputRef}
          className="visually-hidden"
          type="file"
          accept="image/*"
          multiple
          onChange={(event) => void attach(event.target.files)}
        />
        <textarea
          ref={inputRef}
          className="composer-input"
          value={text}
          rows={1}
          placeholder={
            !hasSession
              ? t('composer.placeholder.noSession')
              : disabled
                ? sendBlockReason ?? t('composer.placeholder.unavailable')
                : isAgy
                  ? t('composer.placeholder.agy')
                  : t('composer.placeholder.codex')
          }
          disabled={disabled}
          aria-label={t('composer.aria.message')}
          onChange={(event) => {
            const value = event.target.value;
            if (error === slashBlockReason) setError('');
            persistText(value);
            syncPicker(value, event.target.selectionStart ?? value.length);
          }}
          onKeyDown={onKeyDown}
        />
        <div className="composer-tools">
          <span
            className="composer-chip composer-chip--provider"
            title={t('composer.title.provider')}
          >
            <Bot size={12} aria-hidden="true" />
            <span className="composer-chip-label">
              {provider === 'agy' ? 'AGY' : 'Codex'}
            </span>
          </span>
          {!isAgy ? (
            <>
              <IconButton
                icon={ImagePlus}
                label={t('composer.aria.attachImages')}
                disabled={disabled || uploading}
                onClick={() => fileInputRef.current?.click()}
              />
              {uploading ? <Spinner /> : null}
              <button
                type="button"
                className={`composer-chip composer-chip--permission${
                  permission === 'full' ? ' composer-chip--danger' : ''
                }`}
                title={t('composer.title.permissions')}
                aria-label={t('composer.aria.permissions', { value: permissionLabel })}
                aria-haspopup="menu"
                aria-expanded={menu === 'permission'}
                aria-controls="composer-menu-permission"
                disabled={disabled}
                onClick={() => setMenu(menu === 'permission' ? 'none' : 'permission')}
              >
                <Shield size={12} aria-hidden="true" />
                <span className="composer-chip-label">{permissionLabel}</span>
              </button>
              <button
                type="button"
                className="composer-chip composer-chip--model"
                title={t('composer.title.model')}
                aria-haspopup="menu"
                aria-expanded={menu === 'model'}
                aria-controls="composer-menu-model"
                disabled={disabled}
                onClick={() => setMenu(menu === 'model' ? 'none' : 'model')}
              >
                <span className="composer-chip-label">{displayModel.slice(0, 26)}</span>
                <ChevronUp size={12} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="composer-chip composer-chip--effort"
                title={t('composer.title.effort')}
                aria-haspopup="menu"
                aria-expanded={menu === 'effort'}
                aria-controls="composer-menu-effort"
                disabled={disabled}
                onClick={() => setMenu(menu === 'effort' ? 'none' : 'effort')}
              >
                <span className="composer-chip-effort-key">
                  {t('composer.display.effortKey')}
                </span>
                <span className="composer-chip-effort">
                  {displayEffort || t('composer.display.effortDefault')}
                </span>
                <ChevronUp size={12} aria-hidden="true" />
              </button>
            </>
          ) : null}
          <IconButton
            icon={Link2}
            label={t('composer.aria.reference')}
            aria-expanded={mentionOpen}
            aria-controls="composer-mention-picker"
            disabled={disabled}
            onClick={toggleMentionPicker}
          />
          <span className="composer-actions">
          {running ? (
            <>
            <IconButton
              icon={CircleStop}
              label={t('composer.aria.interrupt')}
              variant="danger"
              disabled={!canInterrupt || busy}
              onClick={() => setConfirmInterrupt(true)}
            />
            {isAgy ? (
              <IconButton
                icon={Send}
                label={t('composer.aria.waitTurn')}
                variant="accent"
                disabled
              />
            ) : (
              <IconButton
                icon={Send}
                label={t('composer.aria.queueMessage')}
                variant="accent"
                disabled={disabled || busy || !text.trim()}
                onClick={queue}
              />
            )}
            </>
          ) : (
            <IconButton
              icon={Send}
              label={t('composer.aria.sendMessage')}
              variant="accent"
              disabled={disabled || busy || !text.trim()}
              onClick={() => void send()}
            />
          )}
          </span>
        </div>
      </div>

      {menu === 'permission' ? (
        <div
          className="composer-menu composer-menu--permission"
          id="composer-menu-permission"
        >
          {PERMISSION_ITEMS.map(([value, label, hint]) => (
            <button
              type="button"
              className={`composer-menu-item${permission === value ? ' is-active' : ''}`}
              onClick={() => {
                setPermission(value);
                setMenu('none');
              }}
            >
              <span>{t(label)}</span>
              <span className="composer-menu-hint">{t(hint)}</span>
            </button>
          ))}
        </div>
      ) : null}

      {menu === 'model' ? (
        <div className="composer-menu composer-menu--model" id="composer-menu-model">
          {models.length === 0 ? (
            <div className="composer-menu-empty">{t('composer.menu.noModels')}</div>
          ) : (
            models.map((entry) => (
              <button
                type="button"
                className={`composer-menu-item${modelOverride === entry.id ? ' is-active' : ''}`}
                onClick={() => {
                  setModelOverride(entry.id);
                  setEffortOverride(entry.defaultReasoningEffort ?? '');
                  setMenu('none');
                }}
              >
                <span>{entry.displayName}</span>
                {entry.description ? (
                  <span className="composer-menu-hint">{entry.description.slice(0, 90)}</span>
                ) : null}
              </button>
            ))
          )}
          {modelOverride ? (
            <button
              type="button"
              className="composer-menu-item"
              onClick={() => {
                setModelOverride('');
                setEffortOverride('');
                setMenu('none');
              }}
            >
              <span>{t('composer.menu.useSessionModel')}</span>
              <span className="composer-menu-hint">
                {t('composer.menu.backToModel', {
                  name: sessionModel ?? t('composer.menu.appModel'),
                })}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

      {menu === 'effort' ? (
        <div className="composer-menu composer-menu--effort" id="composer-menu-effort">
          <div className="composer-menu-title">{t('composer.menu.effortTitle')}</div>
          {effortOptions.length === 0 ? (
            <div className="composer-menu-empty">{t('composer.menu.noEfforts')}</div>
          ) : (
            effortOptions.map((value) => (
              <button
                type="button"
                key={value}
                className={`composer-menu-item${
                  (effortOverride || sessionEffort) === value ? ' is-active' : ''
                }`}
                onClick={() => {
                  setEffortOverride(value);
                  setMenu('none');
                }}
              >
                <span>{value}</span>
                <span className="composer-menu-hint">
                  {(effortOverride || sessionEffort) === value
                    ? t('composer.menu.currentSetting')
                    : t('composer.menu.useNextTurn')}
                </span>
              </button>
            ))
          )}
          {effortOverride ? (
            <button
              type="button"
              className="composer-menu-item"
              onClick={() => {
                setEffortOverride('');
                setMenu('none');
              }}
            >
              <span>{t('composer.menu.followSession')}</span>
              <span className="composer-menu-hint">
                {t('composer.menu.useEffort', {
                  value: sessionEffort ?? t('composer.menu.appEffort'),
                })}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () =>
      reject(new Error(tNow('composer.error.readFile', { name: file.name })));
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error(tNow('composer.error.readFile', { name: file.name })));
    };
    reader.readAsDataURL(file);
  });
}
