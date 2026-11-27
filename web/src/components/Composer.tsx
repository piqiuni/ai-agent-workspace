import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowRight,
  AtSign,
  ChevronUp,
  Command,
  FileCode2,
  ImagePlus,
  Shield,
  Send,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { api, ApiError, type FileHit, type MediaRef, type ModelInfo } from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { basename, formatBytes, shortId } from '../lib/format';
import { IconButton, Spinner } from './ui';

interface PendingMessage {
  id: string;
  text: string;
  attachments: MediaRef[];
  queued?: boolean;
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
}) {
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<MediaRef[]>([]);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [confirmInterrupt, setConfirmInterrupt] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [permission, setPermission] = useState<'default' | 'readonly' | 'workspace' | 'full'>(
    'default',
  );
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelOverride, setModelOverride] = useState('');
  const [effortOverride, setEffortOverride] = useState('');
  const [menu, setMenu] = useState<'none' | 'permission' | 'model' | 'effort'>('none');
  const [picker, setPicker] = useState<
    { kind: 'files' | 'commands'; start: number; end: number; query: string } | null
  >(null);
  const [pickerIndex, setPickerIndex] = useState(0);
  const [fileHits, setFileHits] = useState<FileHit[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);

  const disabled = !hostId || !sessionId;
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
    : sessionModel ?? matchedModel?.displayName ?? 'Model';
  const displayEffort = effortOverride || sessionEffort || '';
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
    setAttachments([]);
    setPicker(null);
  };

  const commands: { name: string; hint: string; action: 'model' | 'effort' | 'permission' | 'mention' | 'clear' }[] = [
    { name: '/model', hint: 'Switch the model for the next turn', action: 'model' },
    { name: '/effort', hint: 'Set reasoning effort', action: 'effort' },
    { name: '/permissions', hint: 'Choose sandbox permissions', action: 'permission' },
    { name: '/mention', hint: 'Attach a file from the workspace', action: 'mention' },
    { name: '/clear', hint: 'Discard the current draft', action: 'clear' },
  ];
  const commandMatches = picker?.kind === 'commands'
    ? commands.filter((entry) => entry.name.startsWith(`/${picker.query}`))
    : [];
  const pickerItems = picker?.kind === 'files' ? fileHits : commandMatches;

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

  const syncPicker = (value: string, caret: number) => {
    const before = value.slice(0, caret);
    const match = /(?:^|\s)([@/])([^\s@/]*)$/.exec(before);
    if (!match) {
      setPicker(null);
      return;
    }
    const kind = match[1] === '@' ? 'files' : 'commands';
    const query = match[2] ?? '';
    const start = caret - query.length - 1;
    if (picker?.kind !== kind || (picker?.query ?? '') !== query || picker?.start !== start) {
      setPickerIndex(0);
      if (kind === 'files') setFileHits([]);
    }
    setPicker({ kind, start, end: caret, query });
  };

  const chooseFile = (hit: FileHit) => {
    if (!picker) return;
    const mention = `@${hit.path} `;
    setText(text.slice(0, picker.start) + mention + text.slice(picker.end));
    setPicker(null);
  };

  const chooseCommand = (command: typeof commands[number]) => {
    if (!picker) return;
    const next = text.slice(0, picker.start) + text.slice(picker.end);
    setText(next);
    setPicker(null);
    if (command.action === 'mention') {
      setText(`${next}@`);
      setPicker({ kind: 'files', start: next.length, end: next.length + 1, query: '' });
      setFileHits([]);
      return;
    }
    if (command.action === 'clear') {
      resetDraft();
      return;
    }
    setMenu(command.action);
  };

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
    });
  };

  const queue = () => {
    if (!text.trim() || disabled) return;
    storePending([
      ...pending,
      {
        id: `pending-${Date.now()}-${pending.length}`,
        text: text.trim(),
        attachments,
      },
    ]);
    resetDraft();
    setError('');
  };

  const send = async () => {
    if (disabled || !text.trim() || busy) return;
    if (running) {
      if (isAgy) return;
      if (attachments.length > 0) {
        const message = {
          id: `steer-${Date.now()}-${pending.length}`,
          text: text.trim(),
          attachments,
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
        text: text.trim(),
        attachments,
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
      setError(messageOf(cause, 'Could not send message'));
    } finally {
      setBusy(false);
    }
  };

  const steer = async (message: PendingMessage) => {
    if (!hostId || !sessionId || busy) return;
    setBusy(true);
    setError('');
    try {
      await deliver(message, 'steer');
      storePending(pending.filter((item) => item.id !== message.id));
    } catch (cause) {
      setError(messageOf(cause, 'Could not steer the session'));
    } finally {
      setBusy(false);
    }
  };

  const interrupt = async () => {
    if (!hostId || !sessionId || busy) return;
    setBusy(true);
    setError('');
    try {
      if (isAgy && agyConversationId) await api.agyInterrupt(hostId, agyConversationId);
      else await api.interrupt(hostId, sessionId, activeTurnId ?? undefined);
      setConfirmInterrupt(false);
    } catch (cause) {
      setError(messageOf(cause, 'Could not interrupt the turn'));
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
              throw new Error(`${file.name} is larger than 5 MB`);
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
      setError(messageOf(cause, 'Attachment upload is unavailable'));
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
        if (picker.kind === 'files') chooseFile(choice as FileHit);
        else chooseCommand(choice as typeof commands[number]);
        return;
      }
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <div className="composer-zone">
      {pending.length > 0 ? (
        <div className="pending-list">
          {pending.map((message) => (
            <div className="pending-row" key={message.id}>
              <span className="pending-mark" aria-hidden="true" />
              <span className="pending-text" title={message.text}>
                {message.text}
              </span>
              {message.attachments.length > 0 ? (
                <span className="pending-note">{message.attachments.length} image</span>
              ) : null}
              {message.queued ? (
                <span className="pending-note">Queued for next turn</span>
              ) : (
                <button
                  type="button"
                  className="button button--small button--accent pending-steer"
                  disabled={busy || disabled}
                  onClick={() => void steer(message)}
                >
                  <ArrowRight size={12} aria-hidden="true" />
                  Steer
                </button>
              )}
              <IconButton
                icon={X}
                label={message.queued ? 'Hide queued message' : 'Dismiss queued message'}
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
              <span>{attachment.name ?? basename(attachment.path ?? '') ?? 'Image'}</span>
              {attachment.bytes ? (
                <span className="muted">{formatBytes(attachment.bytes)}</span>
              ) : null}
              <IconButton
                icon={Trash2}
                label="Remove attachment"
                onClick={() =>
                  setAttachments((current) => current.filter((_, itemIndex) => itemIndex !== index))
                }
              />
            </div>
          ))}
        </div>
      ) : null}

      {confirmInterrupt ? (
        <div className="interrupt-confirm">
          <span>
            Interrupt turn <code>{activeTurnId ? shortId(activeTurnId, 8) : 'current'}</code>?
          </span>
          <button type="button" className="button button--small" onClick={() => setConfirmInterrupt(false)}>
            Cancel
          </button>
          <button
            type="button"
            className="button button--small button--danger"
            disabled={busy}
            onClick={() => void interrupt()}
          >
            Interrupt
          </button>
        </div>
      ) : null}

      {error ? <div className="composer-error">{error}</div> : null}

      {picker ? (
        <div className="composer-picker">
          <div className="composer-picker-head">
            {picker.kind === 'files' ? (
              <>
                <AtSign size={12} aria-hidden="true" />
                <span>Files</span>
                {filesLoading ? <Spinner size={10} /> : null}
              </>
            ) : (
              <>
                <Command size={12} aria-hidden="true" />
                <span>Commands</span>
              </>
            )}
          </div>
          {pickerItems.length === 0 ? (
            <div className="composer-picker-empty">
              {picker.kind === 'files'
                ? filesLoading
                  ? 'Searching workspace'
                  : cwd
                    ? 'No matching files'
                    : 'This session has no workspace'
                : 'No matching commands'}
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
              ) : (
                <button
                  type="button"
                  key={(entry as typeof commands[number]).name}
                  className={`composer-picker-item${index === pickerIndex ? ' is-active' : ''}`}
                  onClick={() => chooseCommand(entry as typeof commands[number])}
                >
                  <Command size={12} aria-hidden="true" />
                  <span className="composer-picker-label">
                    {(entry as typeof commands[number]).name}
                  </span>
                  <span className="composer-picker-path">
                    {(entry as typeof commands[number]).hint}
                  </span>
                </button>
              ),
            )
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
            disabled
              ? 'Select a session to write'
              : isAgy
                ? 'Message Antigravity'
                : 'Message Codex'
          }
          disabled={disabled}
          aria-label="Message"
          onChange={(event) => {
            const value = event.target.value;
            setText(value);
            syncPicker(value, event.target.selectionStart ?? value.length);
          }}
          onKeyDown={onKeyDown}
        />
        <div className="composer-tools">
          {!isAgy ? (
            <>
              <IconButton
                icon={ImagePlus}
                label="Attach images"
                disabled={disabled || uploading}
                onClick={() => fileInputRef.current?.click()}
              />
              {uploading ? <Spinner /> : null}
              <button
                type="button"
                className={`composer-chip${permission === 'full' ? ' composer-chip--danger' : ''}`}
                title="Permissions for the next turn"
                disabled={disabled}
                onClick={() => setMenu(menu === 'permission' ? 'none' : 'permission')}
              >
                <Shield size={12} aria-hidden="true" />
                {permission === 'full'
                  ? 'Full access'
                  : permission === 'workspace'
                    ? 'Workspace'
                    : permission === 'readonly'
                      ? 'Read only'
                      : 'Follow app'}
              </button>
              <button
                type="button"
                className="composer-chip composer-chip--model"
                title="Model for the next turn"
                disabled={disabled}
                onClick={() => setMenu(menu === 'model' ? 'none' : 'model')}
              >
                <span className="composer-chip-label">{displayModel.slice(0, 26)}</span>
                <ChevronUp size={12} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="composer-chip composer-chip--effort"
                title="Reasoning effort for the next turn"
                disabled={disabled}
                onClick={() => setMenu(menu === 'effort' ? 'none' : 'effort')}
              >
                <span className="composer-chip-effort-key">effort</span>
                <span className="composer-chip-effort">{displayEffort || 'default'}</span>
                <ChevronUp size={12} aria-hidden="true" />
              </button>
            </>
          ) : null}
          <span className="composer-actions">
          {running ? (
            <>
            <IconButton
              icon={Square}
              label="Interrupt current turn"
              variant="danger"
              disabled={disabled || busy}
              onClick={() => setConfirmInterrupt(true)}
            />
            {isAgy ? (
              <IconButton
                icon={Send}
                label="Wait for the current turn"
                variant="accent"
                disabled
                onClick={() => undefined}
              />
            ) : (
              <IconButton
                icon={Send}
                label="Queue message"
                variant="accent"
                disabled={disabled || busy || !text.trim()}
                onClick={queue}
              />
            )}
            </>
          ) : (
            <IconButton
              icon={Send}
              label="Send message (Ctrl+Enter)"
              variant="accent"
              disabled={disabled || busy || !text.trim()}
              onClick={() => void send()}
            />
          )}
          </span>
        </div>
      </div>

      {menu === 'permission' ? (
        <div className="composer-menu composer-menu--permission">
          {[
            ['default', 'Follow app', 'Use the permissions already set for this session'],
            ['readonly', 'Read only', 'No writes, no commands'],
            ['workspace', 'Workspace write', 'Write inside the workspace, ask beyond it'],
            ['full', 'Full access', 'No sandbox and no approvals'],
          ].map(([value, label, hint]) => (
            <button
              type="button"
              className={`composer-menu-item${permission === value ? ' is-active' : ''}`}
              onClick={() => {
                setPermission(value as 'default' | 'readonly' | 'workspace' | 'full');
                setMenu('none');
              }}
            >
              <span>{label}</span>
              <span className="composer-menu-hint">{hint}</span>
            </button>
          ))}
        </div>
      ) : null}

      {menu === 'model' ? (
        <div className="composer-menu composer-menu--model">
          {models.length === 0 ? (
            <div className="composer-menu-empty">No models reported by this host</div>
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
              <span>Use session model</span>
              <span className="composer-menu-hint">Back to {sessionModel ?? 'the model chosen in the app'}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {menu === 'effort' ? (
        <div className="composer-menu composer-menu--effort">
          <div className="composer-menu-title">Reasoning effort</div>
          {effortOptions.length === 0 ? (
            <div className="composer-menu-empty">This model exposes no effort levels</div>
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
                    ? 'Current setting'
                    : 'Use for the next turn'}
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
              <span>Follow session</span>
              <span className="composer-menu-hint">Use {sessionEffort ?? 'the app setting'}</span>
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
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error(`Could not read ${file.name}`));
    };
    reader.readAsDataURL(file);
  });
}
