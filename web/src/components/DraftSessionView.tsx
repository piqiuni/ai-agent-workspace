import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Folder, Lock, Monitor, Send, Sparkles, SquareTerminal } from 'lucide-react';
import {
  api, ApiError, type ClaudeResumeMode, type Host, type HostProviderCapability,
  type ModelInfo, type ProviderId, type SessionSummary, type Workspace,
} from '../lib/api';
import { useClaudeResumeMode } from '../lib/claudeMode';
import { desktopBridge } from '../lib/desktop';
import {
  clearNewSessionDraft, newSessionDraftKey, readNewSessionDraft, writeNewSessionDraft,
} from '../lib/newSessionDraft';
import { providerSelectable } from '../lib/providerSelection';
import {
  describeWorkspaceVerification, isWorkspaceScopeError, localizedWorkspaceError, workspaceLaunchGate,
} from '../lib/workspaceVerification';
import { DraftSessionWorkspaceCheck } from './DraftSessionWorkspaceCheck';
import {
  isWorkspaceVerifying, subscribeVerifyingWorkspaces, triggerBackgroundWorkspaceVerify, verifyWorkspaceAndRefresh,
} from '../lib/workspaceState';
import { dedupeWorkspaces } from '../lib/workspaceIdentity';
import {
  findMatchingWorkspaceForCwd, scheduleDraftInputFocus, submitDraftSession,
  type DraftSessionState, type PendingCreatedDraftSession,
} from '../lib/draftSession';
import { basename } from '../lib/format';
import { beginOptimisticSend, dispatchSendActivity } from '../lib/optimisticSend';
import { Spinner } from './ui';
import { HostStatusDot } from './HostStatusDot';
import { ComposerContextIndicator } from './ComposerContextIndicator';
import { resolveConcreteModel } from '../lib/cliModelCatalog';
import { DraftComposerPopovers, DraftComposerToolbar, useDraftComposerExtras } from './composer/DraftComposerExtras';
import { buildComposerMessageContext, ComposerMentionChipBar } from './composer/ComposerMentionChipBar';
import { DraftComposerOptions } from './composer/DraftComposerOptions';
import { ComposerVoiceBanner, ComposerVoiceTrigger, useComposerVoicePtt } from './composer/ComposerVoicePtt';
import { noteGoalSent } from '../lib/goalMode';
import { applyMarkdownListAutoIndent } from '../lib/composerMarkdownEdit';
import '../i18n/uxOverhaulCatalogs';
import { mergeVoiceTranscriptIntoDraft } from '../lib/voicePtt';
import { DraftWorktreeOption, useDraftWorktree } from './DraftWorktreeOption';
import { tNow, useT } from '../i18n/store';

export interface DraftSessionViewProps {
  userId?: string;
  draft: DraftSessionState;
  hosts: Host[];
  workspaces: Workspace[];
  claudeResumeMode?: ClaudeResumeMode;
  onChangeDraft: (next: DraftSessionState) => void;
  onSessionCreated: (hostId: string, session: SessionSummary) => void;
  onOpenTerminal?: (host: Host) => void;
}

export function providerCanSend(
  host: Host | null,
  provider: ProviderId,
  capabilities: readonly HostProviderCapability[],
  claudeResumeMode: ClaudeResumeMode = 'turn-resume',
): boolean {
  return providerSelectable(host, provider, capabilities, claudeResumeMode);
}

function errorOf(cause: unknown, fallback: string): string {
  if (isWorkspaceScopeError(cause)) return localizedWorkspaceError(cause, tNow);
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function DraftSessionView(props: DraftSessionViewProps) {
  const { draft, userId, hosts } = props;
  const hostId = hosts.find((host) => host.enabled !== false && host.id === draft.hostId)?.id
    ?? (draft.lockWorkspace ? undefined : hosts.find((host) => host.enabled !== false)?.id);
  const target = hostId && hostId !== draft.hostId
    ? { ...draft, hostId, cwd: null, workspaceId: null, initialText: '', permission: 'default' as const, model: '', effort: '' }
    : draft;
  return <ScopedDraftSession key={JSON.stringify([draft.id, newSessionDraftKey(userId, target)])}
    {...props} draft={target} />;
}

function ScopedDraftSession({
  userId,
  draft,
  hosts,
  workspaces,
  claudeResumeMode: claudeResumeModeOverride,
  onChangeDraft,
  onSessionCreated,
  onOpenTerminal,
}: DraftSessionViewProps) {
  const { locale, t } = useT();
  const [claudeResumeMode] = useClaudeResumeMode(claudeResumeModeOverride);
  const [restored] = useState(() => draft.lockWorkspace || draft.initialText
    ? null : readNewSessionDraft(desktopBridge.storage, userId, draft));
  const [hydrated, setHydrated] = useState(!restored);
  const [text, setText] = useState(draft.initialText || restored?.text || '');
  const saved = useRef(restored);
  const activeView = useRef(false);
  useLayoutEffect(() => {
    activeView.current = true;
    return () => { activeView.current = false; };
  }, []);
  const [capabilities, setCapabilities] = useState<HostProviderCapability[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelsByProvider, setModelsByProvider] = useState<Partial<Record<ProviderId, ModelInfo[]>>>({});
  const [sending, setSending] = useState(false);
  const [sendingStartedAt, setSendingStartedAt] = useState<number>(0);
  const [error, setError] = useState('');
  const [workspaceVerifyBusy, setWorkspaceVerifyBusy] = useState(false);
  const [verifyingIds, setVerifyingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [workspaceVerifyError, setWorkspaceVerifyError] = useState('');
  useEffect(() => subscribeVerifyingWorkspaces(setVerifyingIds), []);
  const [userPickedProvider, setUserPickedProvider] = useState(false);
  const [pendingCreated, setPendingCreated] =
    useState<PendingCreatedDraftSession | null>(null);
  const pendingCreatedRef = useRef<PendingCreatedDraftSession | null>(null);
  const worktree = useDraftWorktree();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const updatePendingCreated = (next: PendingCreatedDraftSession | null) => {
    pendingCreatedRef.current = next;
    setPendingCreated(next);
  };

  useEffect(() => {
    if (restored) {
      onChangeDraft({
        ...draft,
        provider: restored.provider,
        model: restored.model,
        effort: restored.effort,
        agyMode: restored.agyMode,
        permission: restored.permission,
      });
      setHydrated(true);
    }
    return scheduleDraftInputFocus(textareaRef, draft.initialText || restored?.text || '');
  }, [draft.id]);

  const enabledHosts = useMemo(
    () => hosts.filter((host) => host.enabled !== false),
    [hosts],
  );
  const selectedHost = useMemo(
    () => enabledHosts.find((host) => host.id === draft.hostId) ?? null,
    [enabledHosts, draft.hostId],
  );
  const effectiveHostId = selectedHost?.id ?? '';
  const hostWorkspaces = useMemo(
    () => dedupeWorkspaces(workspaces.filter((ws) => ws.hostId === effectiveHostId)),
    [workspaces, effectiveHostId],
  );
  const matchedWorkspace = useMemo(
    () =>
      findMatchingWorkspaceForCwd(
        effectiveHostId,
        draft.cwd,
        hostWorkspaces,
        draft.workspaceId,
      ),
    [effectiveHostId, draft.cwd, hostWorkspaces, draft.workspaceId],
  );
  const displayCwd = draft.cwd ?? matchedWorkspace?.cwd ?? null;
  const extras = useDraftComposerExtras({
    hostId: effectiveHostId || null,
    provider: draft.provider,
    cwd: displayCwd,
    workspaceId: matchedWorkspace?.id ?? null,
    text,
    setText,
    textareaRef,
    onError: setError,
  });

  const voice = useComposerVoicePtt({
    disabled: sending || !selectedHost,
    locale,
    resetKey: draft.id,
    optIn: true,
    onCommitDraft: (transcript) => {
      setText((prev) => mergeVoiceTranscriptIntoDraft(prev, transcript));
      textareaRef.current?.focus();
    },
  });

  const effectiveVerifyBusy =
    workspaceVerifyBusy ||
    Boolean(
      matchedWorkspace &&
        (verifyingIds.has(matchedWorkspace.id) ||
          isWorkspaceVerifying(matchedWorkspace.id)),
    );
  const workspaceReadiness = matchedWorkspace
    ? describeWorkspaceVerification(selectedHost ?? undefined, matchedWorkspace, {
        t,
        verifying: effectiveVerifyBusy,
        allWorkspaces: workspaces,
        hosts,
      })
    : null;
  const workspaceGate = workspaceLaunchGate(
    selectedHost ?? undefined,
    matchedWorkspace,
    { t, allWorkspaces: workspaces, hosts },
  );

  useEffect(() => {
    if (!effectiveHostId) {
      setCapabilities([]);
      return;
    }
    let active = true;
    void api
      .providerCapabilities(effectiveHostId)
      .then((result) => {
        if (active) setCapabilities(result.providers);
      })
      .catch(() => {
        if (active) setCapabilities([]);
      });
    return () => {
      active = false;
    };
  }, [effectiveHostId]);

  // If the initially suggested provider is unavailable on this host and the
  // user hasn't manually chosen one yet, gracefully default to an available one.
  useEffect(() => {
    if (userPickedProvider || !selectedHost || capabilities.length === 0) return;
    if (providerCanSend(selectedHost, draft.provider, capabilities, claudeResumeMode)) return;
    const fallback = (['codex', 'agy', 'claude-code'] as const).find((candidate) =>
      providerCanSend(selectedHost, candidate, capabilities, claudeResumeMode),
    );
    if (fallback && fallback !== draft.provider) {
      onChangeDraft({
        ...draft,
        provider: fallback,
        model: '',
        effort: '',
        agyMode: fallback === 'agy' ? draft.agyMode ?? '' : '',
      });
    }
  }, [capabilities, claudeResumeMode, draft, onChangeDraft, selectedHost, userPickedProvider]);

  useEffect(() => {
    if (!effectiveHostId) {
      setModels([]);
      setModelsByProvider({});
      return;
    }
    let active = true;
    void api
      .models(effectiveHostId)
      .then((result) => {
        if (!active) return;
        setModels(result.models);
        setModelsByProvider(result.modelsByProvider ?? {});
      })
      .catch(() => {
        if (!active) return;
        setModels([]);
        setModelsByProvider({});
      });
    return () => {
      active = false;
    };
  }, [effectiveHostId]);

  const updateDraft = (next: DraftSessionState) => {
    onChangeDraft(next);
  };

  useEffect(() => {
    if (!hydrated || draft.lockWorkspace || !effectiveHostId) return;
    saved.current = writeNewSessionDraft(
      desktopBridge.storage,
      {
        text,
        provider: draft.provider,
        model: draft.model,
        effort: draft.effort,
        agyMode: draft.agyMode ?? '',
        permission: draft.permission,
      },
      Date.now(),
      userId,
      draft,
    );
  }, [
    hydrated,
    effectiveHostId,
    draft.agyMode,
    draft.effort,
    draft.lockWorkspace,
    draft.model,
    draft.permission,
    draft.provider,
    text,
  ]);

  const canSendProvider = providerCanSend(
    selectedHost,
    draft.provider,
    capabilities,
    claudeResumeMode,
  );
  const canSubmit = Boolean(
    selectedHost &&
      canSendProvider &&
      text.trim().length > 0 &&
      !workspaceGate.blocked &&
      !sending,
  );

  const handleSelectHost = (nextHostId: string) => {
    if (draft.lockWorkspace) return;
    updatePendingCreated(null);
    const firstWorkspace = workspaces.find((ws) => ws.hostId === nextHostId) ?? null;
    updateDraft({
      ...draft,
      hostId: nextHostId,
      workspaceId: firstWorkspace?.id ?? null,
      cwd: firstWorkspace?.cwd ?? null,
      initialText: '',
      permission: 'default',
      agyMode: '',
      model: '',
      effort: '',
    });
    setUserPickedProvider(false);
  };

  const handleSelectWorkspace = (nextWorkspaceId: string) => {
    if (draft.lockWorkspace) return;
    updatePendingCreated(null);
    const target = hostWorkspaces.find((ws) => ws.id === nextWorkspaceId) ?? null;
    setWorkspaceVerifyError('');
    if (target) {
      void triggerBackgroundWorkspaceVerify(target, selectedHost ?? undefined);
    }
    updateDraft({
      ...draft,
      workspaceId: target?.id ?? null,
      cwd: target?.cwd ?? null,
      initialText: '',
      permission: 'default',
      agyMode: '',
      model: '',
      effort: '',
    });
  };

  const handleSend = async () => {
    const prompt = text.trim();
    if (!prompt || !selectedHost || !canSendProvider || sending) return;
    if (workspaceGate.blocked) {
      setError(workspaceGate.message ?? t('dialog.newSession.error.unverified'));
      return;
    }
    const startedAt = Date.now();
    const submitted = saved.current;
    setSendingStartedAt(startedAt);
    setSending(true);
    setError('');
    setWorkspaceVerifyError('');
    dispatchSendActivity(true, selectedHost.id);
    try {
      let activeWorkspace = matchedWorkspace;
      if (activeWorkspace && workspaceGate.autoVerify) {
        setWorkspaceVerifyBusy(true);
        try {
          const verified = await verifyWorkspaceAndRefresh(activeWorkspace.id);
          activeWorkspace = verified.workspace;
        } finally {
          setWorkspaceVerifyBusy(false);
        }
        if (!activeView.current) {
          dispatchSendActivity(false, selectedHost.id);
          return;
        }
      }
      const resolved = await worktree.resolveTarget({
        host: selectedHost,
        draft,
        matchedWorkspace: activeWorkspace,
      });
      if (!activeView.current) {
        dispatchSendActivity(false, selectedHost.id);
        return;
      }
      const msgContext = buildComposerMessageContext({
        citationSnapshotIds: extras.pickers.citations.map((entry) => entry.citation.snapshotId),
        workspaceMentions: extras.pickers.workspaceMentions,
      });
      const createdSession = await submitDraftSession({
        host: selectedHost,
        draft: resolved.draft,
        prompt,
        images: extras.attachments,
        context: msgContext,
        matchedWorkspace: resolved.matchedWorkspace,
        pendingCreated: pendingCreatedRef.current,
        onPendingCreated: updatePendingCreated,
        isActive: () => activeView.current,
      });
      if (!draft.lockWorkspace && submitted) clearNewSessionDraft(desktopBridge.storage, userId, draft, submitted);
      if (!activeView.current) {
        dispatchSendActivity(false, selectedHost.id);
        return;
      }
      extras.clearAttachments();
      worktree.clearCache();
      beginOptimisticSend({
        hostId: selectedHost.id,
        sessionId: createdSession.id,
        text: prompt,
        phase: 'streaming',
        startedAt,
      });
      onSessionCreated(selectedHost.id, createdSession);
      if (prompt.trim()) {
        noteGoalSent(userId ?? '', selectedHost.id, createdSession.id, prompt);
        void api
          .applyAutoName({
            provider: resolved.draft.provider,
            hostId: selectedHost.id,
            nativeId: createdSession.nativeId ?? createdSession.id.replace(/^(?:agy|claude):/, ''),
            prompt,
            projectId: createdSession.logicalProjectId ?? createdSession.projectId ?? null,
            cwd: createdSession.cwd ?? resolved.draft.cwd ?? null,
          })
          .then((named) => {
            if (named?.applied && named.title && typeof window !== 'undefined') {
              window.dispatchEvent(
                new CustomEvent('sovrel:session-auto-named', {
                  detail: {
                    hostId: selectedHost.id,
                    sessionId: createdSession.id,
                    title: named.title,
                  },
                }),
              );
            }
          })
          .catch(() => undefined);
      }
    } catch (cause: unknown) {
      dispatchSendActivity(false, selectedHost.id);
      setError(errorOf(cause, t('console.draft.createError')));
    } finally {
      setSending(false);
    }
  };

  const verifyWorkspace = async () => {
    if (!matchedWorkspace || workspaceVerifyBusy) return;
    setWorkspaceVerifyBusy(true);
    setWorkspaceVerifyError('');
    try {
      await verifyWorkspaceAndRefresh(matchedWorkspace.id);
      setError('');
    } catch (cause) {
      setWorkspaceVerifyError(
        localizedWorkspaceError(cause, t, 'dialog.newSession.error.verify'),
      );
    } finally {
      setWorkspaceVerifyBusy(false);
    }
  };

  const canUseWorktree = Boolean(!draft.lockWorkspace && selectedHost?.kind === 'local' && displayCwd);
  const resolvedModel = useMemo(
    () => resolveConcreteModel({ provider: draft.provider, modelOverride: draft.model, hostModels: models, modelsByProvider }),
    [draft.provider, draft.model, models, modelsByProvider],
  );

  return (
    <div className="draft-session" data-testid="draft-session-view">
      <div className="draft-session__hero">
        <div className="draft-session__track">
          <div className="draft-session__header">
            <span className="draft-session__icon" aria-hidden="true">
              <Sparkles size={16} />
            </span>
            <div className="draft-session__titles">
              <h1>
                {draft.lockWorkspace
                  ? t('console.draft.continueTitle')
                  : t('console.draft.title')}
              </h1>
              <p>
                {draft.lockWorkspace
                  ? t('console.draft.continueSubtitle')
                  : t('console.draft.subtitle')}
              </p>
            </div>
          </div>

          {draft.sourceLabel ? (
            <div className="draft-session__source" data-testid="draft-locked-source">
              <Lock size={12} aria-hidden="true" />
              <span>{t('console.draft.lockedFrom', { source: draft.sourceLabel })}</span>
            </div>
          ) : null}

          {!selectedHost ? (
            <div className="draft-session__notice" role="status">
              {t('console.draft.noHost')}
            </div>
          ) : (
            <div className="draft-session__controls">
              <div className="draft-session__scope-row">
                <label className="draft-session__field">
                  <Monitor size={12} aria-hidden="true" />
                  <span>{t('console.draft.hostLabel')}</span>
                  <HostStatusDot
                    status={selectedHost.status}
                    hostName={selectedHost.name}
                    size="sm"
                  />
                  {draft.lockWorkspace || enabledHosts.length <= 1 ? (
                    <span className="draft-session__value">{selectedHost.name}</span>
                  ) : (
                    <select
                      aria-label={t('console.draft.hostLabel')}
                      value={effectiveHostId}
                      disabled={sending}
                      onChange={(event) => handleSelectHost(event.target.value)}
                    >
                      {enabledHosts.map((host) => (
                        <option key={host.id} value={host.id}>
                          {host.name}
                        </option>
                      ))}
                    </select>
                  )}
                </label>

                <label className="draft-session__field draft-session__field--cwd">
                  {draft.lockWorkspace ? (
                    <Lock size={12} aria-hidden="true" />
                  ) : (
                    <Folder size={12} aria-hidden="true" />
                  )}
                  <span>{t('console.draft.workspaceLabel')}</span>
                  {draft.lockWorkspace || hostWorkspaces.length === 0 ? (
                    <span
                      className="draft-session__value draft-session__cwd"
                      title={displayCwd ?? ''}
                      data-draft-cwd={displayCwd ?? ''}
                    >
                      {displayCwd ?? t('console.draft.workspaceUnbound')}
                    </span>
                  ) : (
                    <select
                      aria-label={t('console.draft.workspaceLabel')}
                      value={matchedWorkspace?.id ?? ''}
                      disabled={sending}
                      onChange={(event) => handleSelectWorkspace(event.target.value)}
                    >
                      {!matchedWorkspace ? (
                        <option value="">{displayCwd || t('console.draft.workspaceUnbound')}</option>
                      ) : null}
                      {hostWorkspaces.map((ws) => (
                        <option key={ws.id} value={ws.id}>
                          {basename(ws.cwd)} ({ws.cwd})
                        </option>
                      ))}
                    </select>
                  )}
                  {draft.lockWorkspace ? (
                    <span className="chip">{t('console.draft.workspaceLocked')}</span>
                  ) : null}
                </label>
              </div>

              {matchedWorkspace && workspaceReadiness ? (
                <DraftSessionWorkspaceCheck
                  workspace={matchedWorkspace}
                  hostLabel={selectedHost?.name ?? effectiveHostId}
                  hostStatus={selectedHost?.status ?? 'unknown'}
                  readiness={workspaceReadiness}
                  blocked={workspaceGate.blocked}
                  verifying={effectiveVerifyBusy}
                  verifyError={workspaceVerifyError}
                  onVerify={() => void verifyWorkspace()}
                />
              ) : null}

              {draft.provider === 'claude-code' && claudeResumeMode === 'pty-only' ? (
                <div className="draft-session__claude-pty" role="note" data-draft-claude-pty="true">
                  <p className="draft-session__hint">{t('console.draft.claudePtyOnlyNote')}</p>
                  {onOpenTerminal && selectedHost ? (
                    <button type="button" className="button button--small" data-draft-open-terminal="true" onClick={() => onOpenTerminal(selectedHost)}>
                      <SquareTerminal size={12} aria-hidden="true" />
                      <span>{t('console.draft.openClaudeTerminal')}</span>
                    </button>
                  ) : null}
                </div>
              ) : !canSendProvider ? (
                <p className="draft-session__hint" role="note">
                  {t('console.draft.unavailableNote')}
                </p>
              ) : null}
              <DraftWorktreeOption controller={worktree} visible={canUseWorktree} disabled={sending} onToggleChange={() => updatePendingCreated(null)} />
            </div>
          )}
        </div>
      </div>

      <div className="composer-zone draft-session__composer-zone">
        <div className="composer-track">
          {error ? <div className="composer-error" role="alert">{error}</div> : null}
          {pendingCreated && error ? (
            <div className="draft-session__hint" role="status" data-draft-reusing-session={pendingCreated.result.sessionId}>
              {t('console.draft.reusingCreatedSession')}
            </div>
          ) : null}
          {sending ? (
            <div className="optimistic-thinking-inline" role="status" aria-live="polite" data-testid="draft-sending-inline">
              <span className="optimistic-thinking-inline__dot" aria-hidden="true" />
              <span>{t('console.item.thinkingMinimal')}</span>
            </div>
          ) : null}
          <DraftComposerPopovers extras={extras} provider={draft.provider} cwd={displayCwd} />
          <ComposerVoiceBanner state={voice.state} visible={voice.enabled} onAbort={voice.abort} onDismissError={voice.dismissError} />
          <div className="composer draft-session__composer">
            <ComposerMentionChipBar
              citations={extras.pickers.citations}
              workspaceMentions={extras.pickers.workspaceMentions ?? []}
              automationChips={extras.pickers.automationChips ?? []}
              onRemoveCitation={extras.pickers.removeCitation}
              onRemoveWorkspaceMention={extras.pickers.removeWorkspaceMention}
              onRemoveAutomationChip={extras.pickers.removeAutomationChip}
            />
            <textarea
              ref={textareaRef}
              className="composer-input draft-session__textarea"
              rows={draft.initialText ? 6 : 3}
              value={text}
              disabled={sending}
              placeholder={t('console.draft.placeholder')}
              aria-label={t('console.draft.placeholder')}
              onChange={(event) => {
                const raw = event.target.value;
                const composing = (event.nativeEvent as InputEvent | undefined)?.isComposing === true;
                const auto = !composing
                  ? applyMarkdownListAutoIndent(text, raw, event.target.selectionStart ?? raw.length)
                  : null;
                const next = auto ? auto.text : raw;
                setText(next);
                if (auto) {
                  const target = event.target;
                  window.requestAnimationFrame(() => {
                    try { target.setSelectionRange(auto.selectionStart, auto.selectionEnd); } catch { /* ignore */ }
                  });
                }
                extras.pickers.syncPicker(next, auto ? auto.selectionStart : (event.target.selectionStart ?? next.length));
              }}
              onKeyDown={(event) => {
                if (extras.pickers.handleTextareaKeyDown(event)) return;
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void handleSend();
                }
              }}
            />
            <div className="draft-session__composer-foot">
              {selectedHost ? (
                <DraftComposerOptions
                  disabled={sending}
                  draft={draft}
                  host={selectedHost}
                  capabilities={capabilities}
                  hostModels={models}
                  modelsByProvider={modelsByProvider}
                  claudeResumeMode={claudeResumeMode}
                  onOpen={extras.closePopovers}
                  onChangeDraft={(next) => {
                    if (next.provider !== draft.provider) {
                      setUserPickedProvider(true);
                    }
                    setError('');
                    updatePendingCreated(null);
                    updateDraft(next);
                  }}
                />
              ) : null}
              <div className="composer-utilities">
                <DraftComposerToolbar extras={extras} provider={draft.provider} disabled={sending || !selectedHost} />
                <ComposerVoiceTrigger state={voice.state} disabled={sending || !selectedHost} visible={voice.enabled} onStart={voice.start} onStop={voice.stop} onAbort={voice.abort} />
              </div>
              <span className="draft-session__composer-meta">
                {selectedHost ? (
                  <>
                    <HostStatusDot
                      status={selectedHost.status}
                      hostName={selectedHost.name}
                      size="sm"
                    />
                    <span>{selectedHost.name}</span>
                  </>
                ) : null}
                {displayCwd ? ` · ${basename(displayCwd)}` : ''}
              </span>
              <ComposerContextIndicator usage={null} model={resolvedModel.id} provider={draft.provider} />
              <button type="button" className="icon-button icon-button--accent" disabled={!canSubmit} onClick={() => void handleSend()}
                title={sending ? t('console.draft.sending') : t('console.draft.send')}
                aria-label={sending ? t('console.draft.sending') : t('console.draft.send')}>
                {sending ? <Spinner size={16} /> : <Send size={16} aria-hidden="true" />}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
