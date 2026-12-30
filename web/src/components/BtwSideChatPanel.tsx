import { Bookmark, Send, Shield, Square, X } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import '../i18n/dialogCatalogs';
import type {
  ConversationSideChatRecord,
  SafeDirectModelExecutor,
  SideChatDirectModelSelection,
  SideChatExecutionMode,
  SideChatStreamMessage,
} from '../lib/api';
import { useT } from '../i18n/store';
import '../i18n/uxOverhaulCatalogs';
import type { MessageKey } from '../i18n/types';
import { IconButton } from './ui';
import { BtwMessageList } from './btw/BtwMessageList';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../styles/components/70-side-chat.css');
}

export interface BtwSideChatPanelProps {
  open: boolean;
  parentTitle: string;
  sideChat: ConversationSideChatRecord | null;
  permission?: 'readonly' | 'workspace-write';
  executionMode: SideChatExecutionMode | null;
  fallbackReason: string | null;
  messages: readonly SideChatStreamMessage[];
  executors: readonly SafeDirectModelExecutor[];
  selectedDirectModel: SideChatDirectModelSelection | null;
  busy: boolean;
  running: boolean;
  keptPersistent?: boolean;
  error: string;
  onSelectDirectModel: (selection: SideChatDirectModelSelection | null) => void;
  onSend: (text: string) => void;
  onInterrupt: () => void;
  onKeepPersistent?: () => void;
  onClose: () => void;
}

const FALLBACK_REASON_KEYS: Readonly<Record<string, MessageKey>> = {
  parent_busy: 'dialog.btw.reason.parent_busy',
  parent_running: 'dialog.btw.reason.parent_running',
  parent_no_completed_turn: 'dialog.btw.reason.parent_no_completed_turn',
  host_offline: 'dialog.btw.reason.host_offline',
  host_disabled: 'dialog.btw.reason.host_disabled',
  workspace_unverified: 'dialog.btw.reason.workspace_unverified',
  platform_unsupported: 'dialog.btw.reason.platform_unsupported',
  direct_model_parent: 'dialog.btw.reason.direct_model_parent',
  paseo_readonly_parent: 'dialog.btw.reason.paseo_readonly_parent',
  explicit_direct_model: 'dialog.btw.reason.explicit_direct_model',
  native_fork_failed: 'dialog.btw.reason.native_fork_failed',
};

function choiceValue(sel: SideChatDirectModelSelection | null): string {
  return sel ? `${sel.endpointId}::${sel.modelId}` : '';
}

function parseChoiceValue(raw: string): SideChatDirectModelSelection | null {
  if (!raw) return null;
  const idx = raw.indexOf('::');
  if (idx <= 0) return null;
  return { endpointId: raw.slice(0, idx), modelId: raw.slice(idx + 2) };
}

export function BtwSideChatPanel({
  open,
  parentTitle,
  sideChat,
  permission,
  executionMode,
  fallbackReason,
  messages,
  executors,
  selectedDirectModel,
  busy,
  running,
  keptPersistent = false,
  error,
  onSelectDirectModel,
  onSend,
  onInterrupt,
  onKeepPersistent,
  onClose,
}: BtwSideChatPanelProps) {
  const { t } = useT();
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (open) {
      inputRef.current?.focus();
    }
  }, [open]);

  if (!open) return null;

  const effectiveMode: SideChatExecutionMode | null =
    executionMode ?? sideChat?.executionMode ?? (sideChat?.forkKind === 'context' ? 'context_direct_model' : sideChat ? 'native' : null);
  const isNative = effectiveMode === 'native';
  const modeLabel =
    effectiveMode === 'native'
      ? t('dialog.btw.modeNative')
      : effectiveMode === 'context_cli'
        ? t('dialog.btw.modeContextCli')
        : effectiveMode === 'context_direct_model'
          ? t('dialog.btw.modeContext')
          : null;
  const reasonKey = fallbackReason ? FALLBACK_REASON_KEYS[fallbackReason] : undefined;
  const reasonLabel = reasonKey ? t(reasonKey) : fallbackReason ?? '';
  const availableOptions = executors
    .filter((ep) => ep.available && ep.models.length > 0)
    .flatMap((ep) =>
      ep.models.map((m) => ({
        value: `${ep.id}::${m.modelId}`,
        label: `${ep.displayName} · ${m.modelId}`,
      })),
    );
  const canKeep = Boolean(
    onKeepPersistent &&
      sideChat &&
      (sideChat.canKeepPersistent === true ||
        (sideChat.storage === 'persistent' && sideChat.forkKind === 'native')),
  );

  const submit = () => {
    const trimmed = draft.trim();
    if (!trimmed || busy || running) return;
    setDraft('');
    onSend(trimmed);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  const effectivePermission = sideChat?.permission ?? permission ?? 'readonly';
  const isRwFix = effectivePermission === 'workspace-write';

  return (
    <aside
      className="btw-panel"
      role="complementary"
      aria-label={t('dialog.btw.title')}
      data-testid="btw-side-chat-panel"
      data-btw-mode={effectiveMode ?? 'pending'}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="btw-panel__head">
        <div className="btw-panel__heading">
          <div className="btw-panel__title-row">
            <h2 className="btw-panel__title">{t('dialog.btw.title')}</h2>
          </div>
          <span className="btw-panel__parent" title={parentTitle}>
            {t('dialog.btw.parentAnchor', { title: parentTitle })}
          </span>
        </div>
        <IconButton icon={X} label={t('dialog.btw.close')} onClick={onClose} />
      </header>

      <div className="btw-panel__badges">
        {isRwFix ? (
          <span className="side-chat-rw-badge" data-testid="btw-rw-badge">
            {t('aiError.rwBadge')}
          </span>
        ) : (
          <span className="btw-badge btw-badge--readonly">
            <Shield size={11} aria-hidden="true" />
            {t('dialog.btw.readonlyBadge')}
          </span>
        )}
        {modeLabel ? (
          <span
            className={`btw-badge ${isNative ? 'btw-badge--native' : 'btw-badge--context'}`}
            data-testid="btw-mode-badge"
          >
            {modeLabel}
          </span>
        ) : null}
      </div>

      {availableOptions.length > 0 ? (
        <label className="btw-panel__executor">
          <span>{t('dialog.btw.executorLabel')}</span>
          <select
            value={choiceValue(selectedDirectModel)}
            disabled={busy || running}
            aria-label={t('dialog.btw.executorLabel')}
            onChange={(event) => onSelectDirectModel(parseChoiceValue(event.target.value))}
          >
            <option value="">{t('dialog.btw.executorAuto')}</option>
            {availableOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {!isNative && fallbackReason ? (
        <div className="btw-panel__fallback" data-testid="btw-fallback-note">
          {t('dialog.btw.fallbackNote', { reason: reasonLabel })}
        </div>
      ) : null}

      {error ? (
        <div className="btw-panel__error" role="alert">
          {t('dialog.btw.errorPrefix', { message: error })}
        </div>
      ) : null}

      <BtwMessageList messages={messages} />

      <div className="btw-panel__composer">
        <textarea
          ref={inputRef}
          className="btw-panel__input"
          value={draft}
          rows={2}
          placeholder={t('dialog.btw.placeholder')}
          aria-label={t('dialog.btw.placeholder')}
          disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
        />
        <div className="btw-panel__footer">
          <div className="btw-panel__footer-group">
            {canKeep ? (
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={keptPersistent || busy}
                onClick={onKeepPersistent}
              >
                <Bookmark size={12} aria-hidden="true" />
                <span>{t(keptPersistent ? 'dialog.btw.keptPersistent' : 'dialog.btw.keepPersistent')}</span>
              </button>
            ) : null}
          </div>
          <div className="btw-panel__footer-group">
            {running ? (
              <button
                type="button"
                className="button button--small button--danger"
                onClick={onInterrupt}
              >
                <Square size={12} aria-hidden="true" />
                <span>{t('dialog.btw.stop')}</span>
              </button>
            ) : (
              <button
                type="button"
                className="button button--small button--accent"
                disabled={busy || !draft.trim()}
                onClick={submit}
              >
                <Send size={12} aria-hidden="true" />
                <span>{t('dialog.btw.send')}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
