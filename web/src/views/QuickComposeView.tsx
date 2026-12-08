import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import '../i18n/dialogCatalogs';
import { LoaderCircle, Search, Send, X } from 'lucide-react';
import { api, ApiError, type Host, type HostProviderCapability, type ProviderId, type SessionSummary, type User } from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { isNativeSlashCommandCandidate } from '../lib/inputSemantics';
import { nativeSlashBlockReason } from '../lib/providerCapability';
import { quickComposeCanSend } from '../lib/quickCompose';
import {
  insertPromptTemplateIntoDraft,
  usePluginEcosystem,
  type ContributedPromptTemplate,
} from '../lib/pluginContributions';
import { useT } from '../i18n/store';
import { ComposerInputHandoff } from '../components/ComposerInputHandoff';
import {
  PromptTemplatesPopover,
  PromptTemplatesTrigger,
} from '../components/composer/PromptTemplatesPopover';
import {
  ComposerVoiceBanner,
  ComposerVoiceTrigger,
  useComposerVoicePtt,
} from '../components/composer/ComposerVoicePtt';
import { mergeVoiceTranscriptIntoDraft } from '../lib/voicePtt';

const PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  agy: 'AGY',
  'claude-code': 'Claude Code',
};

export function QuickComposeView({
  user,
  promptTemplates,
}: {
  user: User;
  promptTemplates?: readonly ContributedPromptTemplate[];
}) {
  const { locale, t } = useT();
  const ecosystem = usePluginEcosystem();
  const activeTemplates =
    promptTemplates ?? ecosystem.contributions.promptTemplates;
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [hosts, setHosts] = useState<Host[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [selected, setSelected] = useState<SessionSummary | null>(null);
  const [search, setSearch] = useState('');
  const [message, setMessage] = useState('');
  const [capability, setCapability] = useState<HostProviderCapability | null>(null);
  const [capabilitySettledKey, setCapabilitySettledKey] = useState('');
  const [loading, setLoading] = useState(true);
  const [capabilityLoading, setCapabilityLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [warning, setWarning] = useState('');
  const [error, setError] = useState('');
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const initialFocusDone = useRef(false);
  const [focusMessageOnReady, setFocusMessageOnReady] = useState(false);

  const voice = useComposerVoicePtt({
    disabled: !selected || sending,
    locale,
    resetKey: selected?.identityKey ?? '',
    optIn: true,
    onCommitDraft: (transcript) => {
      setMessage((current) => mergeVoiceTranscriptIntoDraft(current, transcript));
      messageRef.current?.focus();
    },
  });

  useEffect(() => {
    let active = true;
    void api.hosts()
      .then(({ hosts: result }) => {
        if (active) setHosts(result);
      })
      .catch((cause) => {
        if (active) setError(messageOf(cause, t('dialog.quick.error.hosts')));
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      setLoading(true);
      void api.indexedSessions({ search, archived: '0', limit: 24 })
        .then((result) => {
          if (!active) return;
          setSessions(result.sessions);
          setWarning(result.warnings.length > 0 ? t('dialog.quick.someHostsUnavailable') : '');
          setSelected((current) => current
            ?? result.sessions.find((session) => session.provider === 'codex' || session.provider === 'agy')
            ?? result.sessions[0]
            ?? null);
        })
        .catch((cause) => {
          if (active) {
            setSessions([]);
            setError(messageOf(cause, t('dialog.quick.error.search')));
          }
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [search]);

  useEffect(() => {
    if (!selected?.hostId || !selected.provider) {
      setCapability(null);
      return;
    }
    let active = true;
    setCapability(null);
    setCapabilityLoading(true);
    void api.providerCapabilities(selected.hostId)
      .then(({ providers }) => {
        if (!active) return;
        setCapability(providers.find((item) => item.hostId === selected.hostId
          && item.provider === selected.provider) ?? null);
        setCapabilitySettledKey(`${selected.hostId}:${selected.provider}`);
      })
      .catch(() => {
        if (!active) return;
        setCapability(null);
        setCapabilitySettledKey(`${selected.hostId}:${selected.provider}`);
      })
      .finally(() => {
        if (active) setCapabilityLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selected?.hostId, selected?.provider]);

  const hostById = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);
  const canSend = quickComposeCanSend(selected?.provider, capability ?? undefined) && !capabilityLoading;
  const slashBlockReason = nativeSlashBlockReason(capability ?? undefined);

  // The hotkey opens this window to type immediately. Wait for the default
  // conversation's capability, then focus the composer when it can send. A
  // blocked default must leave focus on search instead of a disabled textarea.
  useEffect(() => {
    if (initialFocusDone.current || loading) return;
    const selectionKey = selected ? `${selected.hostId}:${selected.provider}` : '';
    if (selected && capabilitySettledKey !== selectionKey) return;
    initialFocusDone.current = true;
    if (selected && canSend) messageRef.current?.focus();
    else searchRef.current?.focus();
  }, [loading, selected, capabilitySettledKey, canSend]);

  // Clicking a result is an explicit intent to write. The textarea is still
  // disabled until its capability resolves, so focus it after it becomes usable.
  useEffect(() => {
    if (!focusMessageOnReady || !canSend) return;
    setFocusMessageOnReady(false);
    messageRef.current?.focus();
  }, [focusMessageOnReady, canSend]);

  const hide = () => {
    void desktopBridge.hideQuickCompose?.();
  };

  const send = async () => {
    if (!selected || !canSend || sending || !message.trim()) return;
    if (slashBlockReason && isNativeSlashCommandCandidate(message)) {
      setError(slashBlockReason);
      messageRef.current?.focus();
      return;
    }
    setSending(true);
    setError('');
    try {
      const nativeId = selected.nativeId ?? selected.id;
      if (selected.provider === 'agy') {
        await api.agySend(
          selected.hostId!,
          selected.conversationId ?? nativeId,
          message,
        );
      } else if (selected.provider === 'codex') {
        await api.sendMessage(selected.hostId!, nativeId, { text: message });
      }
      setMessage('');
      hide();
    } catch (cause) {
      setError(messageOf(cause, t('dialog.quick.error.send')));
    } finally {
      setSending(false);
    }
  };

  const onMessageKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void send();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      hide();
    }
  };

  return (
    <main className="quick-compose">
      <header className="quick-compose__header">
        <div className="quick-compose__title">
          <strong>{t('dialog.quick.title')}</strong>
          <span>{user.username}</span>
        </div>
        <button
          className="icon-button"
          type="button"
          aria-label={t('dialog.quick.close')}
          onClick={hide}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </header>

      <label className="quick-compose__search">
        <Search size={15} aria-hidden="true" />
        <input
          ref={searchRef}
          aria-label={t('dialog.quick.search')}
          placeholder={t('dialog.quick.search')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          autoComplete="off"
        />
        {loading ? (
          <LoaderCircle
            className="quick-compose__spinner"
            size={14}
            aria-label={t('dialog.quick.searching')}
          />
        ) : null}
      </label>

      <section className="quick-compose__results" aria-label={t('dialog.quick.recent')}>
        {sessions.map((session) => {
          const provider = session.provider;
          const host = session.hostId ? hostById.get(session.hostId) : null;
          const isSelected = selected?.identityKey === session.identityKey;
          return (
            <button
              className={`quick-compose__result${isSelected ? ' quick-compose__result--selected' : ''}`}
              type="button"
              key={session.identityKey ?? `${session.hostId}:${session.id}`}
              aria-pressed={isSelected}
              onClick={() => {
                setSelected(session);
                setError('');
                setFocusMessageOnReady(true);
              }}
            >
              <span className="quick-compose__result-main">
                <strong>{session.title || t('dialog.quick.untitled')}</strong>
                <span>
                  {host?.name ?? session.hostName ?? t('dialog.quick.unknownHost')} ·{' '}
                  {provider ? PROVIDER_LABELS[provider] : t('dialog.quick.unknownProvider')}
                </span>
              </span>
              <span className={`quick-compose__status quick-compose__status--${session.status}`}>
                {session.status}
              </span>
            </button>
          );
        })}
        {!loading && sessions.length === 0 ? (
          <div className="quick-compose__empty">{t('dialog.quick.noMatches')}</div>
        ) : null}
      </section>

      <section className="quick-compose__editor" aria-label={t('dialog.quick.message')}>
        <div className="quick-compose__target">
          <span>{t('dialog.quick.to')}</span>
          <strong>{selected?.title ?? t('dialog.quick.selectConversation')}</strong>
          {selected?.provider ? <span>{PROVIDER_LABELS[selected.provider]}</span> : null}
          <PromptTemplatesTrigger
            templates={activeTemplates}
            provider={selected?.provider ?? null}
            disabled={!selected || !canSend || sending}
            open={templatesOpen}
            onToggle={() => setTemplatesOpen((current) => !current)}
          />
        </div>
        <PromptTemplatesPopover
          templates={activeTemplates}
          provider={selected?.provider ?? null}
          open={templatesOpen}
          onClose={() => setTemplatesOpen(false)}
          onInsertDraft={(prompt) => {
            setMessage((current) => insertPromptTemplateIntoDraft(current, prompt));
            messageRef.current?.focus();
          }}
        />
        <textarea
          ref={messageRef}
          aria-label={t('dialog.quick.message')}
          placeholder={t('dialog.quick.writeMessage')}
          value={message}
          onChange={(event) => {
            setMessage(event.target.value);
            if (error) setError('');
          }}
          onKeyDown={onMessageKeyDown}
          disabled={!selected || !canSend || sending}
          rows={4}
        />
        {warning ? <div className="quick-compose__notice">{warning}</div> : null}
        {selected && !capabilityLoading && !canSend ? (
          <div className="quick-compose__notice">{t('dialog.quick.sendUnavailable')}</div>
        ) : null}
        {selected?.provider ? (
          <ComposerInputHandoff
            descriptor={capability}
            draft={message}
            providerLabel={PROVIDER_LABELS[selected.provider]}
          />
        ) : null}
        {error ? <div className="quick-compose__error" role="alert">{error}</div> : null}
        <ComposerVoiceBanner
          state={voice.state}
          visible={voice.enabled}
          onAbort={voice.abort}
          onDismissError={voice.dismissError}
        />
        <div className="quick-compose__actions">
          <span>{selected ? hostById.get(selected.hostId ?? '')?.status ?? 'unknown' : ''}</span>
          <ComposerVoiceTrigger
            state={voice.state}
            disabled={!selected || sending}
            visible={voice.enabled}
            onStart={voice.start}
            onStop={voice.stop}
            onAbort={voice.abort}
          />
          <button
            className="button button--accent"
            type="button"
            disabled={!canSend || sending || !message.trim()}
            onClick={() => void send()}
          >
            {sending ? <LoaderCircle className="quick-compose__spinner" size={14} aria-hidden="true" /> : <Send size={14} aria-hidden="true" />}
            {t('dialog.quick.send')}
          </button>
        </div>
      </section>
    </main>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
