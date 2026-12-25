import * as React from 'react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import '../i18n/dialogCatalogs';
import '../i18n/quickWindowCatalogs';
import {
  api,
  ApiError,
  type Host,
  type HostProviderCapability,
  type LogicalProject,
  type ModelInfo,
  type ProfileV1,
  type ProviderId,
  type QuickWindowHistoryItem,
  type SessionSummary,
  type User,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { isNativeSlashCommandCandidate } from '../lib/inputSemantics';
import { nativeSlashBlockReason } from '../lib/providerCapability';
import { quickComposeCanSend } from '../lib/quickCompose';
import { providerSelectable } from '../lib/providerSelection';
import {
  usePluginEcosystem,
  type ContributedPromptTemplate,
} from '../lib/pluginContributions';
import { recordDeliveredInputForUser } from '../lib/inputReuse/store';
import { resolveAgyConversationId } from '../lib/sessionStream';
import { quickWindowDesktop } from '../lib/quickWindowDesktop';
import { useT } from '../i18n/store';
import { useComposerVoicePtt } from '../components/composer/ComposerVoicePtt';
import { useQuickWindowDuplexVoice } from '../components/composer/QuickWindowDuplexVoice';
import { mergeVoiceTranscriptIntoDraft } from '../lib/voicePtt';
import { QuickWindowHeader } from './quickWindow/QuickWindowHeader';
import { QuickWindowHistoryDrawer } from './quickWindow/QuickWindowHistoryDrawer';
import { QuickWindowTranscript } from './quickWindow/QuickWindowTranscript';
import { QuickWindowTabBar } from './quickWindow/QuickWindowTabBar';
import {
  QuickWindowComposerBar,
  type QuickWindowPopoverKind,
} from './quickWindow/QuickWindowComposerBar';
import { captureCurrentScreen } from './quickWindow/QuickWindowScreenCaptureChip';
import { useQuickWindowTabs } from './quickWindow/useQuickWindowTabs';
import { QUICK_WINDOW_PROVIDER_ORDER } from './quickWindow/types';

const FALLBACK_AGY_MODELS: ModelInfo[] = [
  { id: 'claude-opus-4-6', displayName: 'claude-opus-4-6', description: null, isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'claude-sonnet-4-6', displayName: 'claude-sonnet-4-6', description: null, isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gemini-2.5-pro', displayName: 'gemini-2.5-pro', description: null, isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-5', displayName: 'gpt-5', description: null, isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
];

const FALLBACK_CLAUDE_MODELS: ModelInfo[] = [
  { id: 'claude-sonnet-4-6', displayName: 'claude-sonnet-4-6', description: null, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'claude-opus-4-6', displayName: 'claude-opus-4-6', description: null, isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'claude-haiku-4-5', displayName: 'claude-haiku-4-5', description: null, isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'max'] },
];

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
  const [profiles, setProfiles] = useState<ProfileV1[]>([]);
  const [modelsByHost, setModelsByHost] = useState<Record<string, ModelInfo[]>>({});

  const [pinned, setPinned] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyTab, setHistoryTab] = useState<'temporary' | 'projects'>('temporary');
  const [openPopover, setOpenPopover] = useState<QuickWindowPopoverKind>('none');
  const [search, setSearch] = useState('');
  const [capturing, setCapturing] = useState(false);

  const [hostCapabilities, setHostCapabilities] = useState<HostProviderCapability[]>([]);
  const [capabilitySettledHost, setCapabilitySettledHost] = useState('');
  const [loading, setLoading] = useState(true);
  const [capabilityLoading, setCapabilityLoading] = useState(false);
  const [globalWarning, setGlobalWarning] = useState('');
  const [globalError, setGlobalError] = useState('');

  const messageRef = useRef<HTMLTextAreaElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const initialFocusDone = useRef(false);
  const settingsApplied = useRef(false);

  const tabState = useQuickWindowTabs({
    mode: 'temporary',
    project: null,
    provider: 'auto',
  });
  const { activeTab, activeStore, structure, updateTab, getStore } = tabState;

  useEffect(() => {
    let active = true;
    void api.hosts()
      .then(({ hosts: result }) => {
        if (active) setHosts(result);
      })
      .catch((cause) => {
        if (active) setGlobalError(messageOf(cause, t('dialog.quick.error.hosts')));
      });
    void api.logicalProjects()
      .then(({ projects }) => {
        if (active) setLogicalProjects(projects);
      })
      .catch(() => undefined);
    void api.quickWindowHistory('', 50)
      .then(({ items }) => {
        if (active) setEphemeralItems(items);
      })
      .catch(() => undefined);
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
        tabState.applyDefaultsToInitialBlankTab({
          mode: settings.defaultMode,
          project: settings.defaultProject,
          provider: settings.defaultProvider,
        });
        setPinned(settings.alwaysOnTop);
        const startExpanded = !settings.startCompact;
        setExpanded(startExpanded);
        void quickWindowDesktop.setPinned(settings.alwaysOnTop);
        if (startExpanded) {
          void quickWindowDesktop.resizeWindow({ expanded: true, anchor: 'top' });
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [t, tabState.applyDefaultsToInitialBlankTab]);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      setLoading(true);
      void api.indexedSessions({ search, archived: '0', ephemeral: 'exclude', limit: 30 })
        .then((result) => {
          if (!active) return;
          setProjectSessions(result.sessions);
          setGlobalWarning(result.warnings.length > 0 ? t('dialog.quick.someHostsUnavailable') : '');
        })
        .catch((cause) => {
          if (active) {
            setProjectSessions([]);
            setGlobalError(messageOf(cause, t('dialog.quick.error.search')));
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
    return enabled.find((host) => host.status === 'online')?.id ?? enabled[0]?.id ?? hosts[0]?.id ?? '';
  }, [hosts]);

  const targetHostId =
    activeTab.session?.hostId ??
    (activeTab.mode === 'project' ? activeTab.project?.hostId ?? fallbackHostId : fallbackHostId);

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
    if (activeTab.session?.provider) return activeTab.session.provider;
    const targetHost = hosts.find((host) => host.id === targetHostId) ?? null;
    if (activeTab.provider !== 'auto') {
      return providerSelectable(targetHost, activeTab.provider, hostCapabilities)
        ? activeTab.provider
        : undefined;
    }
    for (const candidate of QUICK_WINDOW_PROVIDER_ORDER) {
      if (!providerSelectable(targetHost, candidate, hostCapabilities)) continue;
      const cap = hostCapabilities.find(
        (item) => item.hostId === targetHostId && item.provider === candidate,
      );
      if (cap?.capabilities.send === 'supported') return candidate;
    }
    return undefined;
  }, [hosts, activeTab.session?.provider, activeTab.provider, hostCapabilities, targetHostId]);

  useEffect(() => {
    if (effectiveProvider !== 'codex' || !targetHostId || modelsByHost[targetHostId]) return;
    let active = true;
    void api.models(targetHostId)
      .then(({ models }) => {
        if (active) setModelsByHost((prev) => ({ ...prev, [targetHostId]: models }));
      })
      .catch(() => {
        if (active) setModelsByHost((prev) => ({ ...prev, [targetHostId]: [] }));
      });
    return () => {
      active = false;
    };
  }, [effectiveProvider, targetHostId, modelsByHost]);

  const availableModels = useMemo<ModelInfo[]>(() => {
    if (effectiveProvider === 'agy') return FALLBACK_AGY_MODELS;
    if (effectiveProvider === 'claude-code') return FALLBACK_CLAUDE_MODELS;
    return modelsByHost[targetHostId] ?? [];
  }, [effectiveProvider, modelsByHost, targetHostId]);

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
    disabled: !targetHostId || !canSend || activeTab.sending,
    locale,
    resetKey: activeTab.session?.identityKey ?? `${activeTab.id}:${activeTab.mode}:${targetHostId}`,
    optIn: true,
    onCommitDraft: (transcript) => {
      updateTab(activeTab.id, (tab) => ({
        ...tab,
        draft: mergeVoiceTranscriptIntoDraft(tab.draft, transcript),
      }));
      messageRef.current?.focus();
    },
  });

  const pendingAutoSendRef = useRef(false);
  const spokenItemIdsRef = useRef<Set<string>>(new Set());
  const wasDuplexActiveRef = useRef(false);
  // Do not pass activeTab.sending into disabled: sending a turn must keep the duplex session and reply TTS alive.
  const duplex = useQuickWindowDuplexVoice({
    disabled: !targetHostId || !canSend,
    language: locale,
    resetKey: activeTab.session?.identityKey ?? `${activeTab.id}:${activeTab.mode}:${targetHostId}`,
    onCommitTranscript: (transcript, autoSend) => {
      updateTab(activeTab.id, (tab) => ({
        ...tab,
        draft: mergeVoiceTranscriptIntoDraft(tab.draft, transcript),
      }));
      if (autoSend) pendingAutoSendRef.current = true;
      messageRef.current?.focus();
    },
  });

  useEffect(() => {
    if (!duplex.active) {
      pendingAutoSendRef.current = false;
      wasDuplexActiveRef.current = false;
      return;
    }
    if (!wasDuplexActiveRef.current) {
      wasDuplexActiveRef.current = true;
      const seen = new Set<string>();
      for (const turn of structure) for (const id of turn.itemIds) seen.add(id);
      spokenItemIdsRef.current = seen;
      return;
    }
    if (!duplex.settings.ttsEnabled) return;
    for (const turn of structure) {
      if (turn.status === 'running') continue;
      for (const itemId of turn.itemIds) {
        if (spokenItemIdsRef.current.has(itemId)) continue;
        const item = activeStore.getItem(itemId);
        if (item?.type.toLowerCase().replace(/[_\s-]/g, '') === 'agentmessage' && item.text?.trim()) {
          spokenItemIdsRef.current.add(itemId);
          duplex.speakReply(item.text);
        }
      }
    }
  }, [duplex.active, duplex.settings.ttsEnabled, duplex.speakReply, structure, activeStore]);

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

  const selectExistingSession = (session: SessionSummary, expandWindow = true) => {
    const tabId = activeTab.id;
    getStore(tabId).reset([]);
    updateTab(tabId, { session, error: '', attachments: [] });
    setOpenPopover('none');
    if (expandWindow) setExpandedState(true);
    setHistoryOpen(false);
    messageRef.current?.focus();
  };

  const selectTemporaryHistory = (item: QuickWindowHistoryItem) => {
    updateTab(activeTab.id, { mode: 'temporary' });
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

  const handleCaptureScreen = async () => {
    if (capturing || effectiveProvider !== 'codex') return;
    const tabId = activeTab.id;
    setCapturing(true);
    updateTab(tabId, { error: '' });
    try {
      const captured = await captureCurrentScreen();
      updateTab(tabId, (tab) => ({
        ...tab,
        attachments: [...tab.attachments.slice(-2), captured],
      }));
      messageRef.current?.focus();
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : '';
      updateTab(tabId, {
        error:
          msg === 'display-media-unavailable'
            ? t('quickWindow.composer.captureBrowserDenied')
            : t('quickWindow.composer.captureFailed'),
      });
    } finally {
      setCapturing(false);
    }
  };

  const send = async () => {
    const tabSnapshot = activeTab;
    const tabId = tabSnapshot.id;
    const trimmed = tabSnapshot.draft.trim();
    if (
      !targetHostId ||
      !effectiveProvider ||
      !canSend ||
      tabSnapshot.sending ||
      (!trimmed && tabSnapshot.attachments.length === 0)
    ) {
      return;
    }
    if (slashBlockReason && isNativeSlashCommandCandidate(tabSnapshot.draft)) {
      updateTab(tabId, { error: slashBlockReason });
      messageRef.current?.focus();
      return;
    }

    updateTab(tabId, { sending: true, error: '' });
    setOpenPopover('none');
    if (!expanded) setExpandedState(true);

    const store = getStore(tabId);
    const optimisticId = `qw-local-${Date.now()}`;
    store.applyTurn({
      id: optimisticId,
      status: 'running',
      startedAt: Date.now(),
      completedAt: null,
      items: [{ id: `${optimisticId}:user`, type: 'user_message', text: tabSnapshot.draft }],
    });

    try {
      let activeSession = tabSnapshot.session;
      if (!activeSession) {
        const createPayload = {
          mode: tabSnapshot.mode,
          hostId: targetHostId,
          workspaceId: tabSnapshot.mode === 'project' ? tabSnapshot.project?.workspaceId ?? null : null,
          cwd: tabSnapshot.mode === 'project' ? tabSnapshot.project?.cwd ?? null : null,
          provider: effectiveProvider,
          model: tabSnapshot.model || undefined,
          effort: tabSnapshot.effort || undefined,
          profileId: tabSnapshot.profileId || null,
        } as Parameters<typeof api.createQuickWindowSession>[0];
        const created = await api.createQuickWindowSession(createPayload);
        activeSession = created.session;
        updateTab(tabId, { session: created.session });
        if (created.ephemeral) {
          const hostName = hostById.get(created.hostId)?.name ?? created.hostId;
          setEphemeralItems((prev) => [
            {
              identityKey: created.identityKey,
              hostId: created.hostId,
              hostName,
              provider: created.provider,
              sessionId: created.sessionId,
              title: (trimmed || t('quickWindow.composer.captureLabel', { size: '' })).slice(0, 60),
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
      const uploadedImages =
        activeSession.provider === 'codex' && tabSnapshot.attachments.length > 0
          ? await Promise.all(
              tabSnapshot.attachments.map((att) => api.uploadMedia(hostId, att.file)),
            )
          : undefined;

      if (activeSession.provider === 'agy') {
        const convId =
          activeSession.conversationId ??
          resolveAgyConversationId(activeSession.id, activeSession, 'agy') ??
          nativeId;
        const result = await api.agySend(hostId, convId, tabSnapshot.draft, {
          model: tabSnapshot.model || undefined,
          effort: tabSnapshot.effort || undefined,
        });
        recordDeliveredInputForUser(user.id, tabSnapshot.draft, result);
      } else {
        const result = await api.sendMessage(hostId, nativeId, {
          text: tabSnapshot.draft,
          images: uploadedImages,
          model: tabSnapshot.model || undefined,
          effort: tabSnapshot.effort || undefined,
        });
        recordDeliveredInputForUser(user.id, tabSnapshot.draft, result);
      }
      updateTab(tabId, { draft: '', attachments: [] });
      messageRef.current?.focus();
    } catch (cause) {
      updateTab(tabId, { error: messageOf(cause, t('dialog.quick.error.send')) });
    } finally {
      updateTab(tabId, { sending: false });
    }
  };

  useEffect(() => {
    if (!pendingAutoSendRef.current || !duplex.active || !duplex.settings.autoSendEnabled) return;
    if (!activeTab.draft.trim() || activeTab.sending || !canSend) return;
    pendingAutoSendRef.current = false;
    void send();
  });

  const handleInterrupt = () => {
    const session = activeTab.session;
    if (!session?.hostId) return;
    if (session.provider === 'agy') {
      const convId =
        session.conversationId ??
        resolveAgyConversationId(session.id, session, 'agy') ??
        session.id;
      void api.agyInterrupt(session.hostId, convId);
      return;
    }
    void api.interrupt(session.hostId, session.nativeId ?? session.id);
  };

  const handleTogglePin = () => {
    const next = !pinned;
    setPinned(next);
    void quickWindowDesktop.setPinned(next);
    void api.updateQuickWindowSettings({ alwaysOnTop: next }).catch(() => undefined);
  };

  const handleOpenInMain = () => {
    if (!activeTab.session?.hostId) return;
    void quickWindowDesktop.openInMainWindow(activeTab.session.hostId, activeTab.session.id);
  };

  const startCornerResize = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!desktopBridge.hasNativeShell) return;
    event.preventDefault();
    const startX = event.screenX;
    const startY = event.screenY;
    const startW = window.innerWidth;
    const startH = window.innerHeight;
    let raf = 0;

    const onMove = (moveEvent: PointerEvent) => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        const nextW = Math.max(380, Math.round(startW + (moveEvent.screenX - startX)));
        const nextH = Math.max(140, Math.round(startH + (moveEvent.screenY - startY)));
        void quickWindowDesktop.resizeWindow({
          width: nextW,
          height: nextH,
          anchor: 'top-left' as 'top',
          expanded,
        });
      });
    };
    const onUp = () => {
      if (raf) window.cancelAnimationFrame(raf);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const onMessageKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 't') {
      event.preventDefault();
      tabState.addTab();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'w') {
      event.preventDefault();
      tabState.closeTab(activeTab.id);
      return;
    }
    if (event.ctrlKey && event.key === 'Tab') {
      event.preventDefault();
      tabState.cycleTab(event.shiftKey ? -1 : 1);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'n') {
      event.preventDefault();
      tabState.resetTabForNewChat(activeTab.id);
      return;
    }
    if (event.key === 'Enter' && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void send();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (openPopover !== 'none') {
        setOpenPopover('none');
      } else if (historyOpen) {
        setHistoryOpen(false);
      } else if (expanded) {
        setExpandedState(false);
      } else {
        hide();
      }
    }
  };

  return (
    <main
      className={`quick-compose ${expanded ? 'quick-compose--expanded' : 'quick-compose--compact'}`}
      data-qw-expanded={expanded ? 'true' : 'false'}
      data-qw-mode={activeTab.mode}
    >
      <QuickWindowHeader
        mode={activeTab.mode}
        effectiveProvider={effectiveProvider}
        pinned={pinned}
        expanded={expanded}
        historyOpen={historyOpen}
        hasSelectedSession={Boolean(activeTab.session?.hostId)}
        onToggleHistory={() => {
          const next = !historyOpen;
          setHistoryOpen(next);
          if (next && !expanded) setExpandedState(true);
        }}
        onNewChat={() => tabState.resetTabForNewChat(activeTab.id)}
        onToggleExpand={() => setExpandedState(!expanded)}
        onTogglePin={handleTogglePin}
        onOpenInMain={handleOpenInMain}
        onHide={hide}
      />

      <QuickWindowTabBar
        tabs={tabState.tabs}
        activeTabId={activeTab.id}
        logicalProjects={logicalProjects}
        onSelectTab={(id) => {
          tabState.setActiveTabId(id);
          setOpenPopover('none');
          messageRef.current?.focus();
        }}
        onAddTab={() => {
          tabState.addTab();
          setOpenPopover('none');
          messageRef.current?.focus();
        }}
        onCloseTab={(id) => tabState.closeTab(id)}
      />

      <QuickWindowHistoryDrawer
        open={historyOpen}
        tab={historyTab}
        search={search}
        loading={loading}
        warning={globalWarning}
        ephemeralItems={ephemeralItems}
        projectSessions={projectSessions}
        hosts={hosts}
        selectedIdentityKey={activeTab.session?.identityKey ?? null}
        searchInputRef={searchRef}
        onTabChange={setHistoryTab}
        onSearchChange={setSearch}
        onSelectTemporary={selectTemporaryHistory}
        onSelectProjectSession={(session) => {
          updateTab(activeTab.id, { mode: 'project' });
          selectExistingSession(session);
        }}
        onOpenInMain={(hostId, sessionId) =>
          void quickWindowDesktop.openInMainWindow(hostId, sessionId)
        }
      />

      <QuickWindowTranscript
        expanded={expanded}
        session={activeTab.session}
        store={activeStore}
        structure={structure}
        onInterrupt={handleInterrupt}
      />

      <QuickWindowComposerBar
        userId={user.id}
        mode={activeTab.mode}
        targetHostId={targetHostId}
        selectedProject={activeTab.project}
        selectedProvider={activeTab.provider}
        effectiveProvider={effectiveProvider}
        selectedProfileId={activeTab.profileId}
        selectedModel={activeTab.model}
        selectedEffort={activeTab.effort}
        models={availableModels}
        profiles={profiles}
        hosts={hosts}
        logicalProjects={logicalProjects}
        activeTemplates={activeTemplates}
        hasSelectedSession={Boolean(activeTab.session)}
        expanded={expanded}
        historyOpen={historyOpen}
        openPopover={openPopover}
        message={activeTab.draft}
        attachments={activeTab.attachments}
        capturing={capturing}
        capability={capability}
        capabilitySettledHost={capabilitySettledHost}
        capabilityLoading={capabilityLoading}
        canSend={canSend}
        sending={activeTab.sending}
        warning={activeTab.warning || globalWarning}
        error={activeTab.error || globalError}
        voice={voice}
        duplex={duplex}
        messageRef={messageRef}
        onOpenPopoverChange={setOpenPopover}
        onSelectTemporary={() =>
          tabState.resetTabForNewChat(activeTab.id, { mode: 'temporary' })
        }
        onSelectProject={(projectRef) =>
          tabState.resetTabForNewChat(activeTab.id, {
            mode: 'project',
            project: projectRef,
          })
        }
        onSelectProvider={(provider) =>
          updateTab(activeTab.id, {
            provider,
            profileId: '',
            model: '',
            effort: '',
          })
        }
        onSelectProfileId={(profileId) => updateTab(activeTab.id, { profileId })}
        onSelectModel={(model, defaultEffort) =>
          updateTab(activeTab.id, (tab) => ({
            ...tab,
            model,
            effort: defaultEffort ?? tab.effort,
          }))
        }
        onResetModel={() => updateTab(activeTab.id, { model: '', effort: '' })}
        onChangeEffort={(effort) => updateTab(activeTab.id, { effort })}
        onResetEffort={() => updateTab(activeTab.id, { effort: '' })}
        onMessageChange={(draft) =>
          updateTab(activeTab.id, (tab) => ({
            ...tab,
            draft,
            error: tab.error ? '' : tab.error,
          }))
        }
        onMessageKeyDown={onMessageKeyDown}
        onCaptureScreen={() => void handleCaptureScreen()}
        onRemoveAttachment={(id) =>
          updateTab(activeTab.id, (tab) => ({
            ...tab,
            attachments: tab.attachments.filter((item) => item.id !== id),
          }))
        }
        onSend={() => void send()}
      />

      {desktopBridge.hasNativeShell ? (
        <button
          type="button"
          className="quick-window__resize-grip"
          aria-label={t('quickWindow.composer.resizeGrip')}
          title={t('quickWindow.composer.resizeGrip')}
          data-qw-resize-grip="true"
          onPointerDown={startCornerResize}
        />
      ) : null}
    </main>
  );
}
