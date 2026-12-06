import { useEffect, useMemo, useRef, useState } from 'react';
import { Folder, Lock, Monitor, Send, Sparkles } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type HostProviderCapability,
  type ModelInfo,
  type NewSessionPermission,
  type ProviderId,
  type SessionSummary,
  type Workspace,
} from '../lib/api';
import {
  findMatchingWorkspaceForCwd,
  type DraftSessionState,
} from '../lib/draftSession';
import { basename } from '../lib/format';
import { Spinner } from './ui';
import { useT } from '../i18n/store';

export interface DraftSessionViewProps {
  draft: DraftSessionState;
  hosts: Host[];
  workspaces: Workspace[];
  onChangeDraft: (next: DraftSessionState) => void;
  onSessionCreated: (hostId: string, session: SessionSummary) => void;
}

const DRAFT_PROVIDERS: ReadonlyArray<{ id: ProviderId; label: string }> = [
  { id: 'codex', label: 'Codex' },
  { id: 'agy', label: 'AGY' },
  { id: 'claude-code', label: 'Claude' },
];

const FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;

function providerCanSend(
  host: Host | null,
  provider: ProviderId,
  capabilities: readonly HostProviderCapability[],
): boolean {
  if (!host || host.enabled === false || provider === 'claude-code') return false;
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
  onChangeDraft,
  onSessionCreated,
}: DraftSessionViewProps) {
  const { t } = useT();
  const [text, setText] = useState(draft.initialText);
  const [capabilities, setCapabilities] = useState<HostProviderCapability[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [userPickedProvider, setUserPickedProvider] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setText(draft.initialText);
    setError('');
    setUserPickedProvider(false);
    textareaRef.current?.focus();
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
    if (providerCanSend(selectedHost, draft.provider, capabilities)) return;
    const fallback = (['codex', 'agy'] as const).find((candidate) =>
      providerCanSend(selectedHost, candidate, capabilities),
    );
    if (fallback && fallback !== draft.provider) {
      onChangeDraft({ ...draft, provider: fallback });
    }
  }, [capabilities, draft, onChangeDraft, selectedHost, userPickedProvider]);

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

  const canSendProvider = providerCanSend(selectedHost, draft.provider, capabilities);
  const canSubmit = Boolean(
    selectedHost &&
      canSendProvider &&
      text.trim().length > 0 &&
      !sending,
  );

  const handleSelectHost = (nextHostId: string) => {
    if (draft.lockWorkspace) return;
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
    setSending(true);
    setError('');
    try {
      const targetCwd = draft.cwd ?? matchedWorkspace?.cwd ?? null;
      const shouldPassWorkspaceId = Boolean(
        matchedWorkspace &&
          (selectedHost.kind !== 'local' ||
            matchedWorkspace.verification?.state === 'verified'),
      );
      const created = await api.createSession(selectedHost.id, {
        provider: draft.provider,
        workspaceId: shouldPassWorkspaceId ? matchedWorkspace!.id : undefined,
        cwd: targetCwd ?? undefined,
        model: draft.provider === 'codex' && draft.model ? draft.model : undefined,
        permission: draft.provider === 'codex' ? draft.permission : 'default',
      });
      if (created.provider === 'agy') {
        await api.agySend(selectedHost.id, created.sessionId, prompt);
      } else {
        await api.sendMessage(selectedHost.id, created.sessionId, {
          text: prompt,
          mode: 'auto',
          model: draft.model || undefined,
          effort: draft.effort || undefined,
          permission: draft.permission,
        });
      }
      onSessionCreated(selectedHost.id, {
        ...created.session,
        id: created.sessionId,
        cwd: created.session.cwd ?? targetCwd,
        workspaceId: created.session.workspaceId ?? matchedWorkspace?.id ?? null,
        provider: created.provider,
      });
    } catch (cause: unknown) {
      setError(errorOf(cause, t('console.draft.createError')));
    } finally {
      setSending(false);
    }
  };

  const displayCwd = draft.cwd ?? matchedWorkspace?.cwd ?? null;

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
                  const available = providerCanSend(selectedHost, entry.id, capabilities);
                  const active = draft.provider === entry.id;
                  const statusText =
                    entry.id === 'claude-code'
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
                <p className="draft-session__hint">
                  {canSendProvider
                    ? t('console.draft.agyManagedNote')
                    : t('console.draft.unavailableNote')}
                </p>
              ) : (
                <p className="draft-session__hint" role="note">
                  {t('console.draft.claudeNote')}
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="composer-zone draft-session__composer-zone">
        <div className="composer-track">
          {error ? (
            <div className="composer-error" role="alert">
              {error}
            </div>
          ) : null}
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
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void handleSend();
                }
              }}
            />
            <div className="draft-session__composer-foot">
              <span className="draft-session__composer-meta">
                {selectedHost ? `${selectedHost.name}` : ''}
                {displayCwd ? ` · ${basename(displayCwd)}` : ''}
              </span>
              <button
                type="button"
                className="button button--small button--accent"
                disabled={!canSubmit}
                onClick={() => void handleSend()}
              >
                {sending ? <Spinner size={12} /> : <Send size={12} aria-hidden="true" />}
                <span>
                  {sending ? t('console.draft.sending') : t('console.draft.send')}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
