import { useEffect, useMemo, useRef, useState } from 'react';
import { Folder, Lock, Monitor, Send, Sparkles, SquareTerminal } from 'lucide-react';
import {
  api, ApiError, type AgyMode, type ClaudeResumeMode, type Host, type HostProviderCapability,
  type ModelInfo, type NewSessionPermission, type ProviderId, type SessionSummary, type Workspace,
} from '../lib/api';
import { useClaudeResumeMode } from '../lib/claudeMode';
import {
  findMatchingWorkspaceForCwd, scheduleDraftInputFocus, submitDraftSession,
  type DraftSessionState, type PendingCreatedDraftSession,
} from '../lib/draftSession';
import { basename } from '../lib/format';
import { beginOptimisticSend, dispatchSendActivity } from '../lib/optimisticSend';
import { OptimisticProgressBanner } from './composer/OptimisticSendCard';
import { Spinner } from './ui';
import { DraftComposerPopovers, DraftComposerToolbar, useDraftComposerExtras } from './composer/DraftComposerExtras';
import { ComposerVoiceBanner, ComposerVoiceTrigger, useComposerVoicePtt } from './composer/ComposerVoicePtt';
import { mergeVoiceTranscriptIntoDraft } from '../lib/voicePtt';
import { DraftWorktreeOption, useDraftWorktree } from './DraftWorktreeOption';
import { useT } from '../i18n/store';

export interface DraftSessionViewProps {
  draft: DraftSessionState;
  hosts: Host[];
  workspaces: Workspace[];
  claudeResumeMode?: ClaudeResumeMode;
  onChangeDraft: (next: DraftSessionState) => void;
  onSessionCreated: (hostId: string, session: SessionSummary) => void;
  onOpenTerminal?: (host: Host) => void;
}

const DRAFT_PROVIDERS: ReadonlyArray<{ id: ProviderId; label: string }> = [
  { id: 'codex', label: 'Codex' },
  { id: 'agy', label: 'AGY' },
  { id: 'claude-code', label: 'Claude' },
];

const FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const AGY_MODEL_PRESETS = [
  'claude-opus-4-6',
  'claude-sonnet-4-6',
  'gemini-2.5-pro',
  'gpt-5',
] as const;

export function providerCanSend(
  host: Host | null,
  provider: ProviderId,
  capabilities: readonly HostProviderCapability[],
  claudeResumeMode: ClaudeResumeMode = 'turn-resume',
): boolean {
  if (!host || host.enabled === false) return false;
  if (provider === 'claude-code') {
    if (claudeResumeMode === 'pty-only') return false;
    const descriptor = capabilities.find(
      (entry) => entry.hostId === host.id && entry.provider === 'claude-code',
    );
    if (descriptor) {
      if (descriptor.availability === 'missing' || descriptor.availability === 'unsupported') {
        return false;
      }
      return (
        descriptor.availability === 'available' ||
        descriptor.capabilities.send === 'supported'
      );
    }
    if (host.kind === 'agent' && Array.isArray(host.providers)) {
      return host.providers.includes('claude-code');
    }
    return true;
  }
  const descriptor = capabilities.find(
    (entry) => entry.hostId === host.id && entry.provider === provider,
  );
  if (descriptor) {
    return (
      descriptor.availability === 'available' &&
      descriptor.capabilities.send === 'supported'
    );
  }
  if (provider === 'agy') return (host.providers ?? []).includes('agy');
  if (host.kind === 'agent' && Array.isArray(host.providers)) {
    return host.providers.includes('codex');
  }
  return true;
}

function errorOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function DraftSessionView({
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
  const [text, setText] = useState(draft.initialText);
  const [capabilities, setCapabilities] = useState<HostProviderCapability[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [sending, setSending] = useState(false);
  const [sendingStartedAt, setSendingStartedAt] = useState<number>(0);
  const [error, setError] = useState('');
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
    setText(draft.initialText);
    setError('');
    setUserPickedProvider(false);
    worktree.reset();
    updatePendingCreated(null);
    extras.clearAttachments();
    extras.closePopovers();
    return scheduleDraftInputFocus(textareaRef, draft.initialText);
  }, [draft.id]);

  const enabledHosts = useMemo(
    () => hosts.filter((host) => host.enabled !== false),
    [hosts],
  );
  const selectedHost = useMemo(
    () => enabledHosts.find((host) => host.id === draft.hostId) ?? enabledHosts[0] ?? null,
    [enabledHosts, draft.hostId],
  );
  const effectiveHostId = selectedHost?.id ?? '';
  const extras = useDraftComposerExtras({
    hostId: effectiveHostId || null,
    provider: draft.provider,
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

  const hostWorkspaces = useMemo(
    () => workspaces.filter((ws) => ws.hostId === effectiveHostId),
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
      onChangeDraft({ ...draft, provider: fallback });
    }
  }, [capabilities, claudeResumeMode, draft, onChangeDraft, selectedHost, userPickedProvider]);

  useEffect(() => {
    if (!effectiveHostId || draft.provider !== 'codex') {
      setModels([]);
      return;
    }
    let active = true;
    void api
      .models(effectiveHostId)
      .then((result) => {
        if (active) setModels(result.models);
      })
      .catch(() => {
        if (active) setModels([]);
      });
    return () => {
      active = false;
    };
  }, [effectiveHostId, draft.provider]);

  const activeModel = useMemo(
    () => models.find((entry) => entry.id === draft.model) ?? null,
    [models, draft.model],
  );
  const efforts = useMemo(() => {
    const supported = activeModel?.supportedReasoningEfforts ?? [];
    return supported.length > 0 ? supported : [...FALLBACK_EFFORTS];
  }, [activeModel]);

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
      !sending,
  );

  const handleSelectHost = (nextHostId: string) => {
    if (draft.lockWorkspace) return;
    updatePendingCreated(null);
    const firstWorkspace = workspaces.find((ws) => ws.hostId === nextHostId) ?? null;
    onChangeDraft({
      ...draft,
      hostId: nextHostId,
      workspaceId: firstWorkspace?.id ?? null,
      cwd: firstWorkspace?.cwd ?? null,
      model: '',
      effort: '',
    });
  };

  const handleSelectWorkspace = (nextWorkspaceId: string) => {
    if (draft.lockWorkspace) return;
    updatePendingCreated(null);
    const target = hostWorkspaces.find((ws) => ws.id === nextWorkspaceId) ?? null;
    onChangeDraft({
      ...draft,
      workspaceId: target?.id ?? null,
      cwd: target?.cwd ?? null,
    });
  };

  const handleSend = async () => {
    const prompt = text.trim();
    if (!prompt || !selectedHost || !canSendProvider || sending) return;
    const startedAt = Date.now();
    setSendingStartedAt(startedAt);
    setSending(true);
    setError('');
    dispatchSendActivity(true, selectedHost.id);
    try {
      const resolved = await worktree.resolveTarget({ host: selectedHost, draft, matchedWorkspace });
      const createdSession = await submitDraftSession({
        host: selectedHost,
        draft: resolved.draft,
        prompt,
        images: extras.attachments,
        matchedWorkspace: resolved.matchedWorkspace,
        pendingCreated: pendingCreatedRef.current,
        onPendingCreated: updatePendingCreated,
      });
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
    } catch (cause: unknown) {
      dispatchSendActivity(false, selectedHost.id);
      setError(errorOf(cause, t('console.draft.createError')));
    } finally {
      setSending(false);
    }
  };

  const displayCwd = draft.cwd ?? matchedWorkspace?.cwd ?? null;
  const canUseWorktree = Boolean(!draft.lockWorkspace && selectedHost?.kind === 'local' && displayCwd);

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
              <div
                className="draft-session__agents"
                role="radiogroup"
                aria-label={t('console.draft.agentLabel')}
              >
                {DRAFT_PROVIDERS.map((entry) => {
                  const available = providerCanSend(
                    selectedHost,
                    entry.id,
                    capabilities,
                    claudeResumeMode,
                  );
                  const active = draft.provider === entry.id;
                  const statusText =
                    entry.id === 'claude-code' && claudeResumeMode === 'pty-only'
                      ? t('console.draft.providerTerminalOnly')
                      : available
                        ? t('console.draft.providerReady')
                        : t('console.draft.providerUnavailable');
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-draft-provider={entry.id}
                      data-provider-available={available ? 'true' : 'false'}
                      className={`draft-agent-pill${active ? ' is-active' : ''}${
                        !available ? ' is-muted' : ''
                      }`}
                      onClick={() => {
                        setUserPickedProvider(true);
                        setError('');
                        updatePendingCreated(null);
                        onChangeDraft({ ...draft, provider: entry.id });
                      }}
                    >
                      <span className="draft-agent-pill__name">{entry.label}</span>
                      <span className="draft-agent-pill__status">{statusText}</span>
                    </button>
                  );
                })}
              </div>

              <div className="draft-session__scope-row">
                <label className="draft-session__field">
                  <Monitor size={12} aria-hidden="true" />
                  <span>{t('console.draft.hostLabel')}</span>
                  {draft.lockWorkspace || enabledHosts.length <= 1 ? (
                    <span className="draft-session__value">{selectedHost.name}</span>
                  ) : (
                    <select
                      aria-label={t('console.draft.hostLabel')}
                      value={effectiveHostId}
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
                      onChange={(event) => handleSelectWorkspace(event.target.value)}
                    >
                      {!matchedWorkspace && displayCwd ? (
                        <option value="">{displayCwd}</option>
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

              {draft.provider === 'codex' ? (
                <div className="draft-session__options-row">
                  <label className="draft-session__field">
                    <span>{t('console.draft.modelLabel')}</span>
                    <select
                      aria-label={t('console.draft.modelLabel')}
                      value={draft.model}
                      onChange={(event) =>
                        onChangeDraft({ ...draft, model: event.target.value })
                      }
                    >
                      <option value="">{t('console.draft.defaultOption')}</option>
                      {models.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.displayName || item.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="draft-session__field">
                    <span>{t('console.draft.effortLabel')}</span>
                    <select
                      aria-label={t('console.draft.effortLabel')}
                      value={draft.effort}
                      onChange={(event) =>
                        onChangeDraft({ ...draft, effort: event.target.value })
                      }
                    >
                      <option value="">{t('console.draft.defaultOption')}</option>
                      {efforts.map((effort) => (
                        <option key={effort} value={effort}>
                          {effort}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="draft-session__field">
                    <span>{t('console.draft.permissionLabel')}</span>
                    <select
                      aria-label={t('console.draft.permissionLabel')}
                      value={draft.permission}
                      onChange={(event) =>
                        onChangeDraft({
                          ...draft,
                          permission: event.target.value as NewSessionPermission,
                        })
                      }
                    >
                      <option value="default">{t('console.draft.defaultOption')}</option>
                      <option value="readonly">{t('console.draft.permissionReadonly')}</option>
                      <option value="workspace">{t('console.draft.permissionWorkspace')}</option>
                      <option value="full">{t('console.draft.permissionFull')}</option>
                    </select>
                  </label>
                </div>
              ) : draft.provider === 'agy' ? (
                <div className="draft-session__options-row" data-draft-agy-options="true">
                  <label className="draft-session__field">
                    <span>{t('console.draft.modelLabel')}</span>
                    <select
                      aria-label={t('console.draft.modelLabel')}
                      data-draft-agy-model="true"
                      value={draft.model}
                      onChange={(event) =>
                        onChangeDraft({ ...draft, model: event.target.value })
                      }
                    >
                      <option value="">{t('console.draft.defaultOption')}</option>
                      {AGY_MODEL_PRESETS.map((preset) => (
                        <option key={preset} value={preset}>
                          {preset}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="draft-session__field">
                    <span>{t('console.draft.effortLabel')}</span>
                    <select
                      aria-label={t('console.draft.effortLabel')}
                      data-draft-agy-effort="true"
                      value={draft.effort}
                      onChange={(event) =>
                        onChangeDraft({ ...draft, effort: event.target.value })
                      }
                    >
                      <option value="">{t('console.draft.defaultOption')}</option>
                      {AGY_EFFORTS.map((effort) => (
                        <option key={effort} value={effort}>
                          {effort}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="draft-session__field">
                    <span>{t('console.draft.modeLabel')}</span>
                    <select
                      aria-label={t('console.draft.modeLabel')}
                      data-draft-agy-mode="true"
                      value={draft.agyMode ?? ''}
                      onChange={(event) =>
                        onChangeDraft({
                          ...draft,
                          agyMode: event.target.value as AgyMode | '',
                        })
                      }
                    >
                      <option value="">{t('console.draft.defaultOption')}</option>
                      <option value="accept-edits">{t('console.draft.agyModeAcceptEdits')}</option>
                      <option value="auto">{t('console.draft.agyModeAuto')}</option>
                      <option value="plan">{t('console.draft.agyModePlan')}</option>
                    </select>
                  </label>
                  {!canSendProvider ? (
                    <p className="draft-session__hint">{t('console.draft.unavailableNote')}</p>
                  ) : null}
                </div>
              ) : claudeResumeMode === 'pty-only' ? (
                <div className="draft-session__claude-pty" role="note" data-draft-claude-pty="true">
                  <p className="draft-session__hint">{t('console.draft.claudePtyOnlyNote')}</p>
                  {onOpenTerminal && selectedHost ? (
                    <button type="button" className="button button--small" data-draft-open-terminal="true" onClick={() => onOpenTerminal(selectedHost)}>
                      <SquareTerminal size={12} aria-hidden="true" />
                      <span>{t('console.draft.openClaudeTerminal')}</span>
                    </button>
                  ) : null}
                </div>
              ) : (
                <p className="draft-session__hint" role="note" data-draft-claude-turn="true">
                  {canSendProvider
                    ? t('console.draft.claudeTurnResumeNote')
                    : t('console.draft.unavailableNote')}
                </p>
              )}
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
          {sending ? <OptimisticProgressBanner phase="sending" startedAt={sendingStartedAt} /> : null}
          <DraftComposerPopovers extras={extras} provider={draft.provider} />
          <ComposerVoiceBanner state={voice.state} visible={voice.enabled} onAbort={voice.abort} onDismissError={voice.dismissError} />
          <div className="composer draft-session__composer">
            <textarea
              ref={textareaRef}
              className="composer-input draft-session__textarea"
              rows={draft.initialText ? 6 : 3}
              value={text}
              disabled={sending}
              placeholder={t('console.draft.placeholder')}
              aria-label={t('console.draft.placeholder')}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void handleSend();
                }
              }}
            />
            <div className="draft-session__composer-foot">
              <DraftComposerToolbar extras={extras} provider={draft.provider} disabled={sending || !selectedHost} />
              <ComposerVoiceTrigger state={voice.state} disabled={sending || !selectedHost} visible={voice.enabled} onStart={voice.start} onStop={voice.stop} onAbort={voice.abort} />
              <span className="draft-session__composer-meta">
                {selectedHost ? `${selectedHost.name}` : ''}
                {displayCwd ? ` · ${basename(displayCwd)}` : ''}
              </span>
              <button type="button" className="button button--small button--accent" disabled={!canSubmit} onClick={() => void handleSend()}>
                {sending ? <Spinner size={12} /> : <Send size={12} aria-hidden="true" />}
                <span>{sending ? t('console.draft.sending') : t('console.draft.send')}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
