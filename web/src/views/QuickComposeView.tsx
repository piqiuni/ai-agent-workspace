import * as React from 'react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import '../i18n/dialogCatalogs';
import '../i18n/quickWindowCatalogs';
import {
  api,
  ApiError,
  type HostProviderCapability,
  type ModelInfo,
  type ProviderId,
  type QuickWindowHistoryItem,
  type SessionSummary,
  type User,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { isNativeSlashCommandCandidate } from '../lib/inputSemantics';
import { nativeSlashBlockReason } from '../lib/providerCapability';
import { quickComposeCanSend } from '../lib/quickCompose';
import {
  pluginEcosystemStore,
  usePluginEcosystem,
  type ContributedPromptTemplate,
} from '../lib/pluginContributions';
import { recordDeliveredInputForUser } from '../lib/inputReuse/store';
import { resolveAgyConversationId } from '../lib/sessionStream';
import { modelsForProvider } from '../lib/cliModelCatalog';
import { quickWindowDesktop } from '../lib/quickWindowDesktop';
import { useT } from '../i18n/store';
import { useComposerVoicePtt } from '../components/composer/ComposerVoicePtt';
import { useComposerPickers } from '../components/composer/ComposerPickers';
import { useHostModelCatalog } from '../components/composer/ComposerMenus';
import { buildComposerMessageContext } from '../components/composer/ComposerMentionChipBar';
import { useQuickWindowDuplexVoice } from '../components/composer/QuickWindowDuplexVoice';
import { mergeVoiceTranscriptIntoDraft } from '../lib/voicePtt';
import { QuickWindowHeader } from './quickWindow/QuickWindowHeader';
import {
  QuickWindowBootstrapErrorCard,
  QuickWindowLoadingSkeleton,
} from './quickWindow/QuickWindowBootstrapCard';
import { QuickWindowHistoryDrawer } from './quickWindow/QuickWindowHistoryDrawer';
import { QuickWindowTranscript } from './quickWindow/QuickWindowTranscript';
import { QuickWindowTabBar } from './quickWindow/QuickWindowTabBar';
import {
  QuickWindowComposerBar,
  type QuickWindowPopoverKind,
} from './quickWindow/QuickWindowComposerBar';
import { captureCurrentScreen } from './quickWindow/QuickWindowScreenCaptureChip';
import { useQuickWindowBootstrap } from './quickWindow/useQuickWindowBootstrap';
import { useQuickWindowTabs } from './quickWindow/useQuickWindowTabs';
import {
  readLastUsedQuickWindowProvider,
  rememberLastUsedQuickWindowProvider,
  resolveQuickWindowEffectiveProvider,
} from './quickWindow/providerPreference';

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function QuickComposeView({
  user,
  promptTemplates,
  onUserHydrated,
  onUnauthorized,
}: {
  user: User | null;
  promptTemplates?: readonly ContributedPromptTemplate[];
  onUserHydrated?: (user: User) => void;
  onUnauthorized?: () => void;
}) {
  const { locale, t } = useT();
  const ecosystem = usePluginEcosystem();
  const activeTemplates =
    promptTemplates ?? ecosystem.contributions.promptTemplates;

  const [pinned, setPinned] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyTab, setHistoryTab] = useState<'temporary' | 'projects'>('temporary');
  const [openPopover, setOpenPopover] = useState<QuickWindowPopoverKind>('none');
  const [search, setSearch] = useState('');
  const [capturing, setCapturing] = useState(false);

  const [hostCapabilities, setHostCapabilities] = useState<HostProviderCapability[]>([]);
  const [capabilitySettledHost, setCapabilitySettledHost] = useState('');
  const [capabilityLoading, setCapabilityLoading] = useState(false);
  const [globalWarning, setGlobalWarning] = useState('');
  const [globalError, setGlobalError] = useState('');
  const [lastUsedProvider, setLastUsedProvider] = useState<ProviderId | null>(() =>
    readLastUsedQuickWindowProvider(),
  );

  const messageRef = useRef<HTMLTextAreaElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const tabState = useQuickWindowTabs({
    mode: 'temporary',
    project: null,
    provider: 'auto',
  });
  const { activeTab, activeStore, structure, updateTab, getStore } = tabState;

  const {
    hosts,
    logicalProjects,
    workspaces,
    recentDirectories,
    ephemeralItems,
    setEphemeralItems,
    projectSessions,
    projectSessionsTotal,
    profiles,
    capabilitiesByHost,
    setCapabilitiesByHost,
    bootstrapLoading,
    bootstrapError,
    historyLoading,
    loadBootstrap,
  } = useQuickWindowBootstrap({
    t,
    historyOpen,
    search,
    onApplySettings: (settings) => {
      tabState.applyDefaultsToInitialBlankTab({
        mode: settings.defaultMode,
        project: settings.defaultProject,
        provider: settings.defaultProvider,
      });
      setPinned(settings.alwaysOnTop);
      setExpanded(!settings.startCompact);
    },
    onUserHydrated,
    onUnauthorized,
    setGlobalWarning,
    setGlobalError,
  });

  useEffect(() => {
    if (openPopover !== 'templates' || promptTemplates !== undefined) return;
    const snap = pluginEcosystemStore.getSnapshot();
    if (!snap.discovery && !snap.loading) {
      void pluginEcosystemStore.refresh();
    }
  }, [openPopover, promptTemplates]);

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
      setCapabilitySettledHost('');
      return;
    }
    const cached = capabilitiesByHost[targetHostId];
    if (cached) {
      setHostCapabilities(cached);
      setCapabilitySettledHost(targetHostId);
      setCapabilityLoading(false);
      return;
    }
    if (bootstrapLoading) return;
    let active = true;
    setCapabilityLoading(true);
    void api.providerCapabilities(targetHostId)
      .then(({ providers }) => {
        if (!active) return;
        setCapabilitiesByHost((prev) => ({ ...prev, [targetHostId]: providers }));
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
  }, [targetHostId, capabilitiesByHost, bootstrapLoading]);

  const effectiveProvider = useMemo<ProviderId | undefined>(() => {
    const targetHost = hosts.find((host) => host.id === targetHostId) ?? null;
    return resolveQuickWindowEffectiveProvider({
      sessionProvider: activeTab.session?.provider,
      selectedProvider: activeTab.provider,
      lastUsedProvider,
      targetHost,
      targetHostId,
      capabilities: hostCapabilities,
    });
  }, [hosts, activeTab.session?.provider, activeTab.provider, lastUsedProvider, hostCapabilities, targetHostId]);

  const { codexHostModels, modelsByProvider: hostModelsByProvider } = useHostModelCatalog(targetHostId || null);
  const availableModels = useMemo<ModelInfo[]>(
    () => modelsForProvider(effectiveProvider ?? 'codex', codexHostModels, hostModelsByProvider),
    [effectiveProvider, codexHostModels, hostModelsByProvider],
  );

  const capability = useMemo(
    () =>
      hostCapabilities.find(
        (item) => item.hostId === targetHostId && item.provider === effectiveProvider,
      ) ?? null,
    [hostCapabilities, targetHostId, effectiveProvider],
  );

  const activeCwd =
    activeTab.session?.cwd ??
    (activeTab.mode === 'project' ? activeTab.project?.cwd ?? null : null);
  const activeWorkspaceId =
    activeTab.session?.workspaceId ??
    (activeTab.mode === 'project' ? activeTab.project?.workspaceId ?? null : null);
  const pickers = useComposerPickers({
    hostId: targetHostId || null,
    sessionId: activeTab.session?.id ?? null,
    isAgy: effectiveProvider === 'agy',
    provider: effectiveProvider,
    cwd: activeCwd,
    workspaceId: activeWorkspaceId,
    disableSlash: false,
    capability,
    text: activeTab.draft,
    persistText: (draft) =>
      updateTab(activeTab.id, (tab) => ({ ...tab, draft, error: tab.error ? '' : tab.error })),
    onCloseMenus: () => setOpenPopover('none'),
    t,
  });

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
    autoFetchSettings: false,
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
    const focusComposer = () => {
      messageRef.current?.focus();
    };
    focusComposer();
    window.addEventListener('focus', focusComposer);
    if (!desktopBridge.hasNativeShell) {
      return () => window.removeEventListener('focus', focusComposer);
    }
    let disposed = false;
    let unlisten: (() => void) | null = null;
    const ackAfterFrame = (seq?: number) => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!disposed) void quickWindowDesktop.confirmReady(seq);
      }));
    };
    ackAfterFrame();
    void quickWindowDesktop.listenPrepareShow((seq) => ackAfterFrame(seq)).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener('focus', focusComposer);
    };
  }, []);

  const hostById = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);

  const setExpandedState = (next: boolean) => {
    setExpanded(next);
    void quickWindowDesktop.resizeWindow({ expanded: next, anchor: 'top' });
  };

  useEffect(() => {
    if ((pickers.hasOpenPicker || openPopover !== 'none') && !expanded) {
      setExpandedState(true);
    }
  }, [pickers.hasOpenPicker, openPopover, expanded]);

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
    if (
      slashBlockReason &&
      isNativeSlashCommandCandidate(tabSnapshot.draft) &&
      !(pickers.suppressSlashBlock?.(tabSnapshot.draft))
    ) {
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
          logicalProjectId:
            tabSnapshot.mode === 'project' ? tabSnapshot.project?.logicalProjectId ?? null : null,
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

      const msgContext = buildComposerMessageContext({
        citationSnapshotIds: pickers.citations.map((entry) => entry.citation.snapshotId),
        workspaceMentions: pickers.workspaceMentions,
      });
      if (activeSession.provider === 'agy') {
        const convId =
          activeSession.conversationId ??
          resolveAgyConversationId(activeSession.id, activeSession, 'agy') ??
          nativeId;
        const result = await api.agySend(hostId, convId, tabSnapshot.draft, {
          model: tabSnapshot.model || undefined,
          effort: tabSnapshot.effort || undefined,
          cwd: activeSession.cwd ?? undefined,
          ...(msgContext ? { context: msgContext } : {}),
        });
        if (user?.id) recordDeliveredInputForUser(user.id, tabSnapshot.draft, result);
      } else {
        const result = await api.sendMessage(hostId, nativeId, {
          text: tabSnapshot.draft,
          images: uploadedImages,
          model: tabSnapshot.model || undefined,
          effort: tabSnapshot.effort || undefined,
          ...(msgContext ? { context: msgContext } : {}),
        });
        if (user?.id) recordDeliveredInputForUser(user.id, tabSnapshot.draft, result);
      }
      const sentProvider = activeSession.provider ?? effectiveProvider;
      if (sentProvider) {
        rememberLastUsedQuickWindowProvider(sentProvider);
        setLastUsedProvider(sentProvider);
      }
      pickers.resetPickers();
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
    if (pickers.handleTextareaKeyDown(event)) return;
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
      if (pickers.hasOpenPicker) pickers.closePickers();
      else if (openPopover !== 'none') setOpenPopover('none');
      else if (historyOpen) setHistoryOpen(false);
      else if (expanded) setExpandedState(false);
      else hide();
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
        hostName={hostById.get(targetHostId)?.name ?? null}
        hostStatus={hostById.get(targetHostId)?.status ?? null}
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

      {tabState.tabs.length > 1 ? (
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
      ) : null}

      <QuickWindowHistoryDrawer
        open={historyOpen}
        tab={historyTab}
        search={search}
        loading={historyLoading}
        warning={globalWarning}
        ephemeralItems={ephemeralItems}
        projectSessions={projectSessions}
        projectSessionsTotal={projectSessionsTotal}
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
        hidden={historyOpen && structure.length === 0}
        session={activeTab.session}
        store={activeStore}
        structure={structure}
        onInterrupt={handleInterrupt}
        onPickPrompt={(prompt) => {
          updateTab(activeTab.id, (tab) => ({ ...tab, draft: prompt }));
          messageRef.current?.focus();
        }}
      />

      {bootstrapLoading && !bootstrapError && !activeTab.session ? (
        <QuickWindowLoadingSkeleton />
      ) : null}

      {bootstrapError ? (
        <QuickWindowBootstrapErrorCard
          message={bootstrapError}
          onRetry={() => void loadBootstrap()}
        />
      ) : null}

      <QuickWindowComposerBar
        userId={user?.id ?? ''} mode={activeTab.mode} targetHostId={targetHostId}
        selectedProject={activeTab.project} selectedProvider={activeTab.provider}
        effectiveProvider={effectiveProvider} selectedProfileId={activeTab.profileId}
        selectedModel={activeTab.model} selectedEffort={activeTab.effort}
        models={availableModels} hostModels={codexHostModels}
        modelsByProvider={hostModelsByProvider} pickers={pickers}
        capabilities={hostCapabilities} profiles={profiles} hosts={hosts}
        logicalProjects={logicalProjects} workspaces={workspaces}
        recentDirectories={recentDirectories} bootstrapLoading={bootstrapLoading}
        activeTemplates={activeTemplates} hasSelectedSession={Boolean(activeTab.session)}
        expanded={expanded} historyOpen={historyOpen} openPopover={openPopover}
        message={activeTab.draft} attachments={activeTab.attachments} capturing={capturing}
        capability={capability} capabilitySettledHost={capabilitySettledHost}
        capabilityLoading={capabilityLoading} canSend={canSend && !bootstrapError}
        sending={activeTab.sending} warning={activeTab.warning || globalWarning}
        error={activeTab.error || (bootstrapError ? '' : globalError)}
        voice={voice} duplex={duplex} messageRef={messageRef}
        onOpenPopoverChange={setOpenPopover}
        onSelectTemporary={() => tabState.resetTabForNewChat(activeTab.id, { mode: 'temporary' })}
        onSelectProject={(projectRef) => tabState.resetTabForNewChat(activeTab.id, { mode: 'project', project: projectRef })}
        onSelectProvider={(provider) => {
          if (provider !== 'auto') {
            rememberLastUsedQuickWindowProvider(provider);
            setLastUsedProvider(provider);
          }
          updateTab(activeTab.id, { provider, profileId: '', model: '', effort: '' });
        }}
        onSelectProfileId={(profileId) => updateTab(activeTab.id, { profileId })}
        onSelectModel={(model, defaultEffort) => updateTab(activeTab.id, (tab) => ({ ...tab, model, effort: defaultEffort ?? tab.effort }))}
        onSelectProviderModel={(provider, model, defaultEffort) => {
          rememberLastUsedQuickWindowProvider(provider);
          setLastUsedProvider(provider);
          updateTab(activeTab.id, { provider, profileId: '', model, effort: defaultEffort ?? '' });
        }}
        onResetModel={() => updateTab(activeTab.id, { model: '', effort: '' })}
        onChangeEffort={(effort) => updateTab(activeTab.id, { effort })}
        onResetEffort={() => updateTab(activeTab.id, { effort: '' })}
        onMessageChange={(draft, caret) => {
          updateTab(activeTab.id, (tab) => ({ ...tab, draft, error: tab.error ? '' : tab.error }));
          if (typeof caret === 'number') pickers.syncPicker(draft, caret);
        }}
        onMessageKeyDown={onMessageKeyDown}
        onCaptureScreen={() => void handleCaptureScreen()}
        onRemoveAttachment={(id) => updateTab(activeTab.id, (tab) => ({ ...tab, attachments: tab.attachments.filter((item) => item.id !== id) }))}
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
