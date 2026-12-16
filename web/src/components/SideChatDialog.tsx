import { useEffect, useMemo, useState } from 'react';
import '../i18n/dialogCatalogs';
import {
  MessageSquarePlus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type ConversationSideChatRecord,
  type Host,
  type SessionSummary,
  type SideChatStorage,
} from '../lib/api';
import { IconButton, Spinner } from './ui';
import { useT } from '../i18n/store';

const IDENTITY_PREFIX = 'conversation:v1:';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../styles/components/70-side-chat.css');
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return fallback;
}

function identityKey(
  source: SessionSummary,
  hostId: string,
): string {
  if (source.identityKey) return source.identityKey;
  if (!source.provider || !source.nativeId) return '';
  return `${IDENTITY_PREFIX}${JSON.stringify([
    source.provider,
    'default',
    hostId,
    source.nativeId,
  ])}`;
}

function nativeIdOf(identity: string | null): string | null {
  if (!identity?.startsWith(IDENTITY_PREFIX)) return null;
  try {
    const tuple = JSON.parse(identity.slice(IDENTITY_PREFIX.length)) as unknown;
    return Array.isArray(tuple) && typeof tuple[3] === 'string' ? tuple[3] : null;
  } catch {
    return null;
  }
}

function streamSessionId(record: ConversationSideChatRecord): string | null {
  const nativeId = nativeIdOf(record.childConversationId);
  if (!nativeId) return null;
  if (record.providerId === 'claude-code') return `claude:${nativeId}`;
  if (record.providerId === 'agy') return `agy:${nativeId}`;
  return nativeId;
}

function statusLabel(
  record: ConversationSideChatRecord,
  t: ReturnType<typeof useT>['t'],
): string {
  if (record.status === 'ready') return t('dialog.sideChat.statusReady');
  if (record.status === 'creating') return t('dialog.sideChat.statusCreating');
  if (record.status === 'failed') return t('dialog.sideChat.statusFailed');
  return t('dialog.sideChat.statusClosed');
}

export function SideChatDialog({
  source,
  sourceHostId,
  hosts,
  onClose,
  onCreated,
}: {
  source: SessionSummary;
  sourceHostId: string;
  hosts: Host[];
  onClose: () => void;
  onCreated: (hostId: string, session: SessionSummary) => void;
}) {
  const { t } = useT();
  const parentId = useMemo(
    () => identityKey(source, sourceHostId),
    [source, sourceHostId],
  );
  const provider = source.provider ?? 'codex';
  const host = hosts.find((entry) => entry.id === sourceHostId) ?? null;
  const [storage, setStorage] = useState<SideChatStorage>(
    provider === 'agy' ? 'persistent' : 'ephemeral',
  );
  const [model, setModel] = useState(source.model ?? '');
  const [effort, setEffort] = useState(source.reasoningEffort ?? '');
  const [initialMessage, setInitialMessage] = useState('');
  const [relations, setRelations] = useState<ConversationSideChatRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState<string | null>(null);

  useEffect(() => {
    if (!parentId) return;
    let active = true;
    void api
      .conversationSideChats(parentId)
      .then((response) => {
        if (active) setRelations(response.sideChats);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause, t('dialog.sideChat.error.list')));
      });
    return () => {
      active = false;
    };
  }, [parentId, t]);

  const create = async () => {
    if (busy || !parentId) return;
    if (!source.workspaceId) {
      setError(t('dialog.sideChat.error.workspace'));
      return;
    }
    if (provider === 'claude-code' && !initialMessage.trim()) {
      setError(t('dialog.sideChat.error.initialMessage'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const created = await api.createConversationSideChat({
        parentConversationId: parentId,
        workspaceId: source.workspaceId,
        storage,
        model: model.trim() || null,
        reasoningEffort: effort.trim() || null,
        initialMessage:
          provider === 'claude-code' ? initialMessage.trim() : null,
      });
      setRelations((current) => [created.sideChat, ...current]);
      onCreated(sourceHostId, created.session);
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, t('dialog.sideChat.error.create')));
    } finally {
      setBusy(false);
    }
  };

  const open = async (record: ConversationSideChatRecord) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      let next = record;
      if (record.status === 'closed') {
        if (record.storage === 'ephemeral') {
          setError(t('dialog.sideChat.error.reopenEphemeral'));
          return;
        }
        next = (await api.reopenConversationSideChat(parentId, record.id)).sideChat;
      }
      const sessionId = streamSessionId(next);
      if (!sessionId) {
        setError(t('dialog.sideChat.error.invalidChild'));
        return;
      }
      const read = await api.session(sourceHostId, sessionId, { turns: 80 });
      const session: SessionSummary = {
        ...read.session,
        provider: next.providerId,
        hostId: sourceHostId,
        nativeId: nativeIdOf(next.childConversationId) ?? undefined,
        identityKey: next.childConversationId ?? undefined,
        sideChat: {
          id: next.id,
          parentConversationId: next.parentConversationId,
          forkKind: next.forkKind,
          storage: next.storage,
          requestedStorage: next.requestedStorage,
          storageDowngraded: next.storageDowngraded,
          status: next.status,
          permission: next.permission,
        },
      };
      onCreated(sourceHostId, session);
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, t('dialog.sideChat.error.open')));
    } finally {
      setBusy(false);
    }
  };

  const close = async (record: ConversationSideChatRecord) => {
    if (busy) return;
    if (record.storage === 'ephemeral' && confirming !== record.id) {
      setConfirming(record.id);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const response = await api.closeConversationSideChat(parentId, record.id);
      setRelations((current) =>
        current.map((entry) =>
          entry.id === record.id ? response.sideChat : entry,
        ),
      );
      setConfirming(null);
    } catch (cause) {
      setError(errorMessage(cause, t('dialog.sideChat.error.close')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-layer" role="presentation">
      <section
        className="dialog fork-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="side-chat-title"
      >
        <header className="dialog-head">
          <h2 id="side-chat-title">{t('dialog.sideChat.title')}</h2>
          <span className="dialog-head-meta">
            {provider} · {host?.name ?? sourceHostId} · {source.status}
          </span>
          <IconButton
            icon={X}
            label={t('dialog.sideChat.closeDialog')}
            onClick={onClose}
          />
        </header>
        <div className="dialog-body fork-dialog-body">
          <div className="fork-source-summary">
            <span>{t('dialog.sideChat.parent')}</span>
            <strong>{source.customTitle || source.title}</strong>
            <small>{t('dialog.sideChat.readonly')}</small>
          </div>
          <p className="side-chat-boundary-note">
            <strong>{t('dialog.sideChat.boundaryTitle')}</strong>
            {' '}
            {t('dialog.sideChat.boundary')}
          </p>

          {relations.length > 0 ? (
            <div className="side-chat-list" aria-label={t('dialog.sideChat.existing')}>
              {relations.map((record) => (
                <div className="side-chat-row" key={record.id}>
                  <div className="side-chat-row__meta">
                    <strong>
                      {t('dialog.sideChat.sessionLabel', {
                        provider: record.providerId,
                      })}
                    </strong>
                    <small>
                      {record.storageDowngraded
                        ? t('dialog.sideChat.storageDowngraded')
                        : record.storage}
                      {' · '}
                      {record.parentStatus ?? source.status}
                    </small>
                    <span className={`side-chat-status side-chat-status--${record.status}`}>
                      {statusLabel(record, t)}
                    </span>
                    {record.error ? <small>{record.error}</small> : null}
                  </div>
                  <div className="side-chat-row__actions">
                    {record.status !== 'failed' ? (
                      <IconButton
                        icon={RotateCcw}
                        label={t('dialog.sideChat.open')}
                        disabled={busy}
                        onClick={() => void open(record)}
                      />
                    ) : null}
                    {record.status !== 'closed' ? (
                      <IconButton
                        icon={Trash2}
                        label={t('dialog.sideChat.close')}
                        disabled={busy}
                        onClick={() => void close(record)}
                      />
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {confirming ? (
            <div className="side-chat-confirm">
              <span>{t('dialog.sideChat.confirmEphemeral')}</span>
              <button
                type="button"
                className="button button--small button--danger"
                onClick={() => {
                  const record = relations.find((entry) => entry.id === confirming);
                  if (record) void close(record);
                }}
              >
                {t('dialog.sideChat.confirmClose')}
              </button>
              <button
                type="button"
                className="button button--small"
                onClick={() => setConfirming(null)}
              >
                {t('common.action.cancel')}
              </button>
            </div>
          ) : null}

          <div className="side-chat-create-grid">
            <div className="form-row">
              <label className="field-label" htmlFor="side-chat-storage">
                {t('dialog.sideChat.storage')}
              </label>
              <select
                id="side-chat-storage"
                value={storage}
                onChange={(event) => setStorage(event.target.value as SideChatStorage)}
              >
                <option value="ephemeral">{t('dialog.sideChat.ephemeral')}</option>
                <option value="persistent">{t('dialog.sideChat.persistent')}</option>
              </select>
            </div>
            <div className="form-row">
              <label className="field-label" htmlFor="side-chat-model">
                {t('dialog.sideChat.model')}
              </label>
              <input
                id="side-chat-model"
                value={model}
                placeholder={source.model ?? t('dialog.sideChat.providerDefault')}
                onChange={(event) => setModel(event.target.value)}
              />
            </div>
            <div className="form-row">
              <label className="field-label" htmlFor="side-chat-effort">
                {t('dialog.sideChat.effort')}
              </label>
              <select
                id="side-chat-effort"
                value={effort}
                onChange={(event) => setEffort(event.target.value)}
              >
                <option value="">{t('dialog.sideChat.providerDefault')}</option>
                {['low', 'medium', 'high', 'xhigh', 'max'].map((entry) => (
                  <option value={entry} key={entry}>{entry}</option>
                ))}
              </select>
            </div>
          </div>

          {provider === 'claude-code' ? (
            <div className="form-row">
              <label className="field-label" htmlFor="side-chat-initial">
                {t('dialog.sideChat.initialMessage')}
              </label>
              <textarea
                id="side-chat-initial"
                value={initialMessage}
                placeholder={t('dialog.sideChat.initialPlaceholder')}
                onChange={(event) => setInitialMessage(event.target.value)}
              />
              <span className="field-hint">{t('dialog.sideChat.initialHint')}</span>
            </div>
          ) : null}

          {provider === 'agy' && storage === 'ephemeral' ? (
            <p className="field-hint">{t('dialog.sideChat.agyEphemeralHint')}</p>
          ) : null}
          {error ? <div className="field-error">{error}</div> : null}
        </div>
        <footer className="dialog-foot">
          <button type="button" className="button button--small" onClick={onClose}>
            {t('common.action.cancel')}
          </button>
          <button
            type="button"
            className="button button--small button--accent"
            disabled={
              busy ||
              !parentId ||
              !source.workspaceId ||
              (provider === 'claude-code' && !initialMessage.trim())
            }
            onClick={() => void create()}
          >
            {busy ? <Spinner /> : <MessageSquarePlus size={14} aria-hidden="true" />}
            {t('dialog.sideChat.create')}
          </button>
        </footer>
      </section>
    </div>
  );
}
