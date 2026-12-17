import * as React from 'react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import '../i18n/dialogCatalogs';
import '../i18n/quickWindowCatalogs';
import { LoaderCircle, Send } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type HostProviderCapability,
  type LogicalProject,
  type ProviderId,
  type ProfileV1,
  type QuickWindowHistoryItem,
  type QuickWindowMode,
  type QuickWindowProjectRef,
  type SessionSummary,
  type User,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { isNativeSlashCommandCandidate } from '../lib/inputSemantics';
import { nativeSlashBlockReason } from '../lib/providerCapability';
import { quickComposeCanSend } from '../lib/quickCompose';
import { providerSelectable } from '../lib/providerSelection';
import {
  insertPromptTemplateIntoDraft,
  usePluginEcosystem,
  type ContributedPromptTemplate,
} from '../lib/pluginContributions';
import { recordDeliveredInputForUser } from '../lib/inputReuse/store';
import { resolveAgyConversationId } from '../lib/sessionStream';
import { quickWindowDesktop } from '../lib/quickWindowDesktop';
import { TranscriptStore, type TurnView } from '../lib/transcriptStore';
import { useT } from '../i18n/store';
import { ComposerInputHandoff } from '../components/ComposerInputHandoff';
import {
  PromptTemplatesPopover,
  PromptTemplatesTrigger,
} from '../components/composer/PromptTemplatesPopover';
import {
  InputReusePopover,
  InputReuseTrigger,
} from '../components/composer/InputReusePopover';
import {
  ComposerVoiceBanner,
  ComposerVoiceTrigger,
  useComposerVoicePtt,
} from '../components/composer/ComposerVoicePtt';
import { mergeVoiceTranscriptIntoDraft } from '../lib/voicePtt';
import { QuickWindowHeader } from './quickWindow/QuickWindowHeader';
import { QuickWindowHistoryDrawer } from './quickWindow/QuickWindowHistoryDrawer';
import { QuickWindowTranscript } from './quickWindow/QuickWindowTranscript';

const PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  agy: 'AGY',
  'claude-code': 'Claude Code',
};

const PROVIDER_ORDER: readonly ProviderId[] = ['codex', 'agy', 'claude-code'];

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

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

  const [hosts, setHosts] = useState<Host[]>([]);
  const [logicalProjects, setLogicalProjects] = useState<LogicalProject[]>([]);
  const [ephemeralItems, setEphemeralItems] = useState<QuickWindowHistoryItem[]>([]);
  const [projectSessions, setProjectSessions] = useState<SessionSummary[]>([]);

  const [mode, setMode] = useState<QuickWindowMode>('temporary');
  const [selectedProject, setSelectedProject] = useState<QuickWindowProjectRef | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<'auto' | ProviderId>('auto');
  const [profiles, setProfiles] = useState<ProfileV1[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [selected, setSelected] = useState<SessionSummary | null>(null);

  const [pinned, setPinned] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyTab, setHistoryTab] = useState<'temporary' | 'projects'>('temporary');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [reuseOpen, setReuseOpen] = useState(false);

  const [search, setSearch] = useState('');
  const [message, setMessage] = useState('');
  const [hostCapabilities, setHostCapabilities] = useState<HostProviderCapability[]>([]);
  const [capabilitySettledHost, setCapabilitySettledHost] = useState('');
  const [loading, setLoading] = useState(true);
  const [capabilityLoading, setCapabilityLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [warning, setWarning] = useState('');
  const [error, setError] = useState('');

  const storeRef = useRef<TranscriptStore>(new TranscriptStore());
  const [structure, setStructure] = useState<TurnView[]>([]);
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const initialFocusDone = useRef(false);
  const settingsApplied = useRef(false);

  useEffect(() => {
    const store = storeRef.current;
    store.setStructureListener((next) => setStructure(next));
    return () => store.setStructureListener(null);
  }, []);

  useEffect(() => {
    let active = true;
    void api.hosts()
      .then(({ hosts: result }) => {
        if (active) setHosts(result);
      })
      .catch((cause) => {
        if (active) setError(messageOf(cause, t('dialog.quick.error.hosts')));
      });

    void api.logicalProjects()
      .then(({ projects }) => {
        if (active) setLogicalProjects(projects);
      })
      .catch(() => {
        /* optional project catalog fallback */
      });

    void api.quickWindowHistory('', 50)
      .then(({ items }) => {
        if (active) setEphemeralItems(items);
      })
      .catch(() => {
        /* optional temporary history fallback */
      });

    void api.profiles()
      .then(({ profiles: result }) => {
        if (active) setProfiles(result);
      })
      .catch(() => {
        if (active) setProfiles([]);
      });

    void api.quickWindowSettings()
      .then(({ settings }) => {
        if (!active || settingsApplied.current) return;
        settingsApplied.current = true;
        setMode(settings.defaultMode);
        setSelectedProject(settings.defaultProject);
        setSelectedProvider(settings.defaultProvider);
        setPinned(settings.alwaysOnTop);
        const startExpanded = !settings.startCompact;
        setExpanded(startExpanded);
        void quickWindowDesktop.setPinned(settings.alwaysOnTop);
        if (startExpanded) {
          void quickWindowDesktop.resizeWindow({ expanded: true, anchor: 'top' });
        }
      })
      .catch(() => {
        /* keep temporary default when settings endpoint is absent */
      });

    return () => {
      active = false;
    };
  }, [t]);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      setLoading(true);
      void api.indexedSessions({ search, archived: '0', ephemeral: 'exclude', limit: 30 })
        .then((result) => {
          if (!active) return;
          setProjectSessions(result.sessions);
          setWarning(result.warnings.length > 0 ? t('dialog.quick.someHostsUnavailable') : '');
        })
        .catch((cause) => {
          if (active) {
            setProjectSessions([]);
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
  }, [search, t]);

  const fallbackHostId = useMemo(() => {
    const enabled = hosts.filter((host) => host.enabled !== false);
    return (
      enabled.find((host) => host.status === 'online')?.id ??
      enabled[0]?.id ??
      hosts[0]?.id ??
      ''
    );
  }, [hosts]);

  const targetHostId =
    selected?.hostId ??
    (mode === 'project' ? selectedProject?.hostId ?? fallbackHostId : fallbackHostId);

  useEffect(() => {
    if (!targetHostId) {
      setHostCapabilities([]);
      return;
    }
    let active = true;
    setCapabilityLoading(true);
    void api.providerCapabilities(targetHostId)
      .then(({ providers }) => {
        if (!active) return;
        setHostCapabilities(providers);
        setCapabilitySettledHost(targetHostId);
      })
      .catch(() => {
        if (!active) return;
        setHostCapabilities([]);
        setCapabilitySettledHost(targetHostId);
      })
      .finally(() => {
        if (active) setCapabilityLoading(false);
      });
    return () => {
      active = false;
    };
  }, [targetHostId]);

  const effectiveProvider = useMemo<ProviderId | undefined>(() => {
    if (selected?.provider) return selected.provider;
    const targetHost = hosts.find((host) => host.id === targetHostId) ?? null;
    if (selectedProvider !== 'auto') {
      return providerSelectable(targetHost, selectedProvider, hostCapabilities)
        ? selectedProvider
        : undefined;
    }
    for (const candidate of PROVIDER_ORDER) {
      if (!providerSelectable(targetHost, candidate, hostCapabilities)) continue;
      const cap = hostCapabilities.find(
        (item) => item.hostId === targetHostId && item.provider === candidate,
      );
      if (cap?.capabilities.send === 'supported') return candidate;
    }
    return undefined;
  }, [hosts, selected?.provider, selectedProvider, hostCapabilities, targetHostId]);

  const availableProfiles = profiles.filter(
    (profile) => profile.providerId === effectiveProvider,
  );

  const capability = useMemo(
    () =>
      hostCapabilities.find(
        (item) => item.hostId === targetHostId && item.provider === effectiveProvider,
      ) ?? null,
    [hostCapabilities, targetHostId, effectiveProvider],
  );

  const canSend =
    Boolean(targetHostId) &&
    quickComposeCanSend(effectiveProvider, capability ?? undefined) &&
    !capabilityLoading;
  const slashBlockReason = nativeSlashBlockReason(capability ?? undefined);

  const voice = useComposerVoicePtt({
    disabled: !targetHostId || !canSend || sending,
    locale,
    resetKey: selected?.identityKey ?? `${mode}:${targetHostId}`,
    optIn: true,
    onCommitDraft: (transcript) => {
      setMessage((current) => mergeVoiceTranscriptIntoDraft(current, transcript));
      messageRef.current?.focus();
    },
  });

  useEffect(() => {
    if (initialFocusDone.current || loading) return;
    if (targetHostId && capabilitySettledHost !== targetHostId) return;
    initialFocusDone.current = true;
    messageRef.current?.focus();
  }, [loading, targetHostId, capabilitySettledHost]);

  const hostById = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);

  const setExpandedState = (next: boolean) => {
    setExpanded(next);
    void quickWindowDesktop.resizeWindow({ expanded: next, anchor: 'top' });
  };

  const hide = () => {
    void desktopBridge.hideQuickCompose?.();
  };

  const resetForNewChat = () => {
    setSelected(null);
    setError('');
    setPickerOpen(false);
    setTemplatesOpen(false);
    setReuseOpen(false);
    storeRef.current.reset([]);
    messageRef.current?.focus();
  };

  const selectExistingSession = (session: SessionSummary, expandWindow = true) => {
    setSelected(session);
    setError('');
    setPickerOpen(false);
    setTemplatesOpen(false);
    setReuseOpen(false);
    storeRef.current.reset([]);
    if (expandWindow) setExpandedState(true);
    setHistoryOpen(false);
    messageRef.current?.focus();
  };

  const selectTemporaryHistory = (item: QuickWindowHistoryItem) => {
    setMode('temporary');
    selectExistingSession({
      id: item.sessionId,
      nativeId: item.sessionId,
      identityKey: item.identityKey,
      hostId: item.hostId,
      hostName: item.hostName,
      provider: item.provider,
      title: item.title,
      preview: item.preview,
      updatedAt: item.updatedAt,
      createdAt: item.updatedAt,
      cwd: null,
      nativeProjectId: null,
      projectId: null,
      source: 'quick-window',
      status: 'idle',
      model: null,
      reasoningEffort: null,
      liveOwner: null,
      ownership: 'hub-owned',
      ephemeral: true,
    });
  };

  const send = async () => {
    const trimmed = message.trim();
    if (!targetHostId || !effectiveProvider || !canSend || sending || !trimmed) return;
    if (slashBlockReason && isNativeSlashCommandCandidate(message)) {
      setError(slashBlockReason);
      messageRef.current?.focus();
      return;
    }

    setSending(true);
    setError('');
    setPickerOpen(false);
    setTemplatesOpen(false);
    if (!expanded) setExpandedState(true);

    const optimisticId = `qw-local-${Date.now()}`;
    storeRef.current.applyTurn({
      id: optimisticId,
      status: 'running',
      startedAt: Date.now(),
      completedAt: null,
      items: [{ id: `${optimisticId}:user`, type: 'user_message', text: message }],
    });

    try {
      let activeSession = selected;
      if (!activeSession) {
        const created = await api.createQuickWindowSession({
          mode,
          hostId: targetHostId,
          workspaceId: mode === 'project' ? selectedProject?.workspaceId ?? null : null,
          cwd: mode === 'project' ? selectedProject?.cwd ?? null : null,
          provider: effectiveProvider,
          profileId: selectedProfileId || null,
        });
        activeSession = created.session;
        setSelected(created.session);
        if (created.ephemeral) {
          const hostName = hostById.get(created.hostId)?.name ?? created.hostId;
          setEphemeralItems((prev) => [
            {
              identityKey: created.identityKey,
              hostId: created.hostId,
              hostName,
              provider: created.provider,
              sessionId: created.sessionId,
              title: trimmed.slice(0, 60),
              preview: trimmed.slice(0, 120),
              updatedAt: Date.now(),
              tags: [],
            },
            ...prev.filter((item) => item.identityKey !== created.identityKey),
          ]);
        }
      }

      const hostId = activeSession.hostId ?? targetHostId;
      const nativeId = activeSession.nativeId ?? activeSession.id;
      if (activeSession.provider === 'agy') {
        const convId =
          activeSession.conversationId ??
          resolveAgyConversationId(activeSession.id, activeSession, 'agy') ??
          nativeId;
        const result = await api.agySend(hostId, convId, message);
        recordDeliveredInputForUser(user.id, message, result);
      } else {
        const result = await api.sendMessage(hostId, nativeId, { text: message });
        recordDeliveredInputForUser(user.id, message, result);
      }
      setMessage('');
      messageRef.current?.focus();
    } catch (cause) {
      setError(messageOf(cause, t('dialog.quick.error.send')));
    } finally {
      setSending(false);
    }
  };

  const handleInterrupt = () => {
    if (!selected?.hostId) return;
    if (selected.provider === 'agy') {
      const convId =
        selected.conversationId ??
        resolveAgyConversationId(selected.id, selected, 'agy') ??
        selected.id;
      void api.agyInterrupt(selected.hostId, convId);
      return;
    }
    void api.interrupt(selected.hostId, selected.nativeId ?? selected.id);
  };

  const handleTogglePin = () => {
    const next = !pinned;
    setPinned(next);
    void quickWindowDesktop.setPinned(next);
    void api.updateQuickWindowSettings({ alwaysOnTop: next }).catch(() => {
      /* desktop pin remains active even without persisted settings */
    });
  };

  const handleOpenInMain = () => {
    if (!selected?.hostId) return;
    void quickWindowDesktop.openInMainWindow(selected.hostId, selected.id);
  };

  const onMessageKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'n') {
      event.preventDefault();
      resetForNewChat();
      return;
    }
    if (event.key === 'Enter' && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void send();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (pickerOpen || templatesOpen || reuseOpen) {
        setPickerOpen(false);
        setTemplatesOpen(false);
        setReuseOpen(false);
      } else if (historyOpen) {
        setHistoryOpen(false);
      } else if (expanded) {
        setExpandedState(false);
      } else {
        hide();
      }
    }
  };

  const matchedProjectName = selectedProject?.logicalProjectId
    ? logicalProjects.find((p) => p.id === selectedProject.logicalProjectId)?.name
    : undefined;
  const placeholder =
    mode === 'project'
      ? t('quickWindow.composer.placeholderProject', {
          target: matchedProjectName ?? selectedProject?.cwd ?? targetHostId,
          provider: effectiveProvider ? PROVIDER_LABELS[effectiveProvider] : 'Agent',
        })
      : t('quickWindow.composer.placeholderTemporary');

  return (
    <main
      className={`quick-compose ${expanded ? 'quick-compose--expanded' : 'quick-compose--compact'}`}
      data-qw-expanded={expanded ? 'true' : 'false'}
      data-qw-mode={mode}
    >
      <QuickWindowHeader
        mode={mode}
        selectedHostId={targetHostId}
        selectedProject={selectedProject}
        selectedProvider={selectedProvider}
        effectiveProvider={effectiveProvider}
        hosts={hosts}
        logicalProjects={logicalProjects}
        pinned={pinned}
        expanded={expanded}
        historyOpen={historyOpen}
        pickerOpen={pickerOpen}
        hasSelectedSession={Boolean(selected?.hostId)}
        onToggleHistory={() => {
          const next = !historyOpen;
          setHistoryOpen(next);
          if (next && !expanded) setExpandedState(true);
        }}
        onNewChat={resetForNewChat}
        onTogglePicker={() => setPickerOpen((prev) => !prev)}
        onClosePicker={() => setPickerOpen(false)}
        onSelectTemporary={() => {
          setMode('temporary');
          resetForNewChat();
        }}
        onSelectProject={(projectRef) => {
          setMode('project');
          setSelectedProject(projectRef);
          resetForNewChat();
        }}
        onSelectProvider={(provider) => {
          setSelectedProvider(provider);
          setSelectedProfileId('');
        }}
        onToggleExpand={() => setExpandedState(!expanded)}
        onTogglePin={handleTogglePin}
        onOpenInMain={handleOpenInMain}
        onHide={hide}
      />

      <QuickWindowHistoryDrawer
        open={historyOpen}
        tab={historyTab}
        search={search}
        loading={loading}
        warning={warning}
        ephemeralItems={ephemeralItems}
        projectSessions={projectSessions}
        hosts={hosts}
        selectedIdentityKey={selected?.identityKey ?? null}
        searchInputRef={searchRef}
        onTabChange={setHistoryTab}
        onSearchChange={setSearch}
        onSelectTemporary={selectTemporaryHistory}
        onSelectProjectSession={(session) => {
          setMode('project');
          selectExistingSession(session);
        }}
        onOpenInMain={(hostId, sessionId) => void quickWindowDesktop.openInMainWindow(hostId, sessionId)}
      />

      <QuickWindowTranscript
        expanded={expanded}
        session={selected}
        store={storeRef.current}
        structure={structure}
        onInterrupt={handleInterrupt}
      />

      <section className="quick-compose__editor" aria-label={t('dialog.quick.message')}>
        <div className="quick-compose__target">
          <span>{selected ? t('dialog.quick.to') : t('quickWindow.picker.mode')}</span>
          <strong>
            {selected?.title ??
              (mode === 'temporary'
                ? t('quickWindow.mode.temporary')
                : matchedProjectName ?? t('quickWindow.mode.project'))}
          </strong>
          {effectiveProvider ? (
            <span className="quick-window__provider-tag">
              {PROVIDER_LABELS[effectiveProvider]}
            </span>
          ) : null}
          {!selected && availableProfiles.length > 0 ? (
            <select
              className="quick-window__profile-select"
              aria-label={t('dialog.newSession.profile')}
              value={selectedProfileId}
              onChange={(event) => setSelectedProfileId(event.target.value)}
            >
              <option value="">{t('dialog.newSession.noProfile')}</option>
              {availableProfiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.displayName}
                </option>
              ))}
            </select>
          ) : null}
          <PromptTemplatesTrigger
            templates={activeTemplates}
            provider={effectiveProvider ?? null}
            disabled={!canSend || sending}
            open={templatesOpen}
            onToggle={() => {
              setReuseOpen(false);
              setTemplatesOpen((current) => !current);
            }}
          />
          <InputReuseTrigger
            open={reuseOpen}
            disabled={!canSend || sending}
            onToggle={() => {
              setTemplatesOpen(false);
              setReuseOpen((current) => !current);
            }}
          />
        </div>
        <InputReusePopover
          userId={user.id}
          currentText={message}
          open={reuseOpen}
          onClose={() => setReuseOpen(false)}
          onInsertDraft={(prompt) => {
            setMessage((current) => insertPromptTemplateIntoDraft(current, prompt));
            messageRef.current?.focus();
          }}
        />
        <PromptTemplatesPopover
          templates={activeTemplates}
          provider={effectiveProvider ?? null}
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
          placeholder={placeholder}
          value={message}
          onChange={(event) => {
            setMessage(event.target.value);
            if (error) setError('');
          }}
          onKeyDown={onMessageKeyDown}
          disabled={!targetHostId || !canSend || sending}
          rows={expanded ? 3 : 2}
        />
        {warning && !historyOpen ? <div className="quick-compose__notice">{warning}</div> : null}
        {targetHostId && capabilitySettledHost === targetHostId && !capabilityLoading && !canSend ? (
          <div className="quick-compose__notice">{t('dialog.quick.sendUnavailable')}</div>
        ) : null}
        {effectiveProvider ? (
          <ComposerInputHandoff
            descriptor={capability}
            draft={message}
            providerLabel={PROVIDER_LABELS[effectiveProvider]}
          />
        ) : null}
        {error ? (
          <div className="quick-compose__error" role="alert">
            {error}
          </div>
        ) : null}
        <ComposerVoiceBanner
          state={voice.state}
          visible={voice.enabled}
          onAbort={voice.abort}
          onDismissError={voice.dismissError}
        />
        <div className="quick-compose__actions">
          <span>
            {targetHostId
              ? `${hostById.get(targetHostId)?.name ?? targetHostId} · ${
                  hostById.get(targetHostId)?.status ?? 'unknown'
                }`
              : t('dialog.quick.unknownHost')}
          </span>
          <ComposerVoiceTrigger
            state={voice.state}
            disabled={!targetHostId || !canSend || sending}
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
            {sending ? (
              <LoaderCircle className="quick-compose__spinner" size={14} aria-hidden="true" />
            ) : (
              <Send size={14} aria-hidden="true" />
            )}
            {t('dialog.quick.send')}
          </button>
        </div>
      </section>
    </main>
  );
}
