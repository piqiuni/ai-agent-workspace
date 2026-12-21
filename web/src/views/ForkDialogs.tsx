import { useEffect, useMemo, useState } from 'react';
import '../i18n/dialogCatalogs';
import { X } from 'lucide-react';
import {
  api,
  ApiError,
  type ConversationForkRecord,
  type ForkPreview,
  type ForkRequestInput,
  type Host,
  type ProviderId,
  type SessionSummary,
  type Workspace,
} from '../lib/api';
import { IconButton, Spinner } from '../components/ui';
import { useT } from '../i18n/store';
import {
  mergeWorkspaceState,
  refreshWorkspaceState,
  subscribeWorkspaceState,
} from '../lib/workspaceState';
import { describeWorkspaceVerification } from '../lib/workspaceVerification';

type ForkableProvider = 'codex' | 'agy';

function availableOnHost(host: Host, provider: ForkableProvider): boolean {
  if (host.enabled === false || host.status === 'offline' || host.status === 'auth-required') {
    return false;
  }
  if (provider === 'agy') return (host.providers ?? []).includes('agy');
  return host.kind !== 'agent' || !Array.isArray(host.providers) || host.providers.includes('codex');
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return fallback;
}

function sourceIdentity(session: SessionSummary): ForkRequestInput['source'] | null {
  if (session.provider !== 'codex' && session.provider !== 'agy') return null;
  const nativeId =
    session.nativeId ??
    session.conversationId ??
    (session.provider === 'agy' ? session.id.replace(/^agy:/, '') : session.id);
  if (!session.hostId || !nativeId) return null;
  return { providerId: session.provider, hostId: session.hostId, nativeId };
}

function ForkRecordView({
  fork,
  onOpenSource,
}: {
  fork: ConversationForkRecord;
  onOpenSource: () => void;
}) {
  const { t } = useT();
  return (
    <div className="dialog-body fork-dialog-body">
      <div className={`fork-state fork-state--${fork.state}`}>
        {fork.state === 'ready'
          ? t('dialog.fork.created')
          : fork.state === 'failed'
            ? t('dialog.fork.failed')
            : t('dialog.fork.creating')}
      </div>
      <div className="fork-record-meta">
        <div>
          <span>{t('dialog.fork.source')}</span>
          <strong>{fork.sourceTitle}</strong>
          <small>
            {fork.sourceProviderId} · {fork.sourceHostId}
          </small>
        </div>
        <div>
          <span>{t('dialog.fork.target')}</span>
          <strong>
            {fork.targetProviderId} · {fork.targetHostId}
          </strong>
          <small>
            {fork.kind === 'native' ? t('dialog.fork.native') : t('dialog.fork.contextBranch')}
          </small>
        </div>
      </div>
      {fork.state === 'failed' && fork.error ? (
        <div className="field-error">{fork.error}</div>
      ) : null}
      {fork.kind === 'context' ? (
        <>
          <p className="field-hint">
            {t('dialog.fork.exactText')}
          </p>
          <textarea
            className="fork-context-preview"
            aria-label={t('dialog.fork.transferredContext')}
            readOnly
            value={fork.transferredContent ?? ''}
          />
        </>
      ) : (
        <p className="field-hint">
          {t('dialog.fork.nativeHint')}
        </p>
      )}
      <div className="fork-source-action">
        <button type="button" className="button button--small" onClick={onOpenSource}>
          {t('dialog.fork.openSource')}
        </button>
      </div>
    </div>
  );
}

export function ForkSessionDialog({
  source,
  sourceHostId,
  hosts,
  onClose,
  onCreated,
  onOpenSource,
}: {
  source: SessionSummary;
  sourceHostId: string;
  hosts: Host[];
  onClose: () => void;
  onCreated: (hostId: string, session: SessionSummary) => void;
  onOpenSource: () => void;
}) {
  const { t } = useT();
  const sourceRef = useMemo(() => sourceIdentity({ ...source, hostId: sourceHostId }), [source, sourceHostId]);
  const [provider, setProvider] = useState<ForkableProvider>(
    source.provider === 'agy' ? 'agy' : 'codex',
  );
  const [targetHostId, setTargetHostId] = useState(sourceHostId);
  const [workspaceId, setWorkspaceId] = useState('');
  const [turns, setTurns] = useState(6);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [preview, setPreview] = useState<ForkPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<ConversationForkRecord | null>(null);

  const targetHosts = useMemo(
    () => hosts.filter((host) => availableOnHost(host, provider)),
    [hosts, provider],
  );
  const targetHost = targetHosts.find((host) => host.id === targetHostId) ?? null;
  const targetWorkspaces = workspaces.filter((workspace) => workspace.hostId === targetHostId);

  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeWorkspaceState((detail) => {
      if (active) {
        setWorkspaces((current) => mergeWorkspaceState(current, detail));
      }
    });
    void refreshWorkspaceState()
      .then((response) => {
        if (active && response.published) setWorkspaces(response.workspaces);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause, t('dialog.fork.error.workspaces')));
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (targetHosts.some((host) => host.id === targetHostId)) return;
    setTargetHostId(targetHosts.find((host) => host.id === sourceHostId)?.id ?? targetHosts[0]?.id ?? '');
    setWorkspaceId('');
  }, [sourceHostId, targetHostId, targetHosts]);

  useEffect(() => {
    if (!sourceRef || !targetHostId) {
      setPreview(null);
      return;
    }
    let active = true;
    setPreviewLoading(true);
    setError('');
    setPreview(null);
    void api
      .forkPreview({
        source: sourceRef,
        target: { providerId: provider, hostId: targetHostId, workspaceId: workspaceId || null },
        turns,
      })
      .then((response) => {
        if (active) setPreview(response.preview);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause, t('dialog.fork.error.preview')));
      })
      .finally(() => {
        if (active) setPreviewLoading(false);
      });
    return () => {
      active = false;
    };
  }, [provider, sourceRef, targetHostId, turns, workspaceId]);

  const create = async () => {
    if (!sourceRef || !preview || !targetHost || busy || error) return;
    setBusy(true);
    setError('');
    try {
      const response = await api.createConversationFork({
        source: sourceRef,
        target: { providerId: provider, hostId: targetHostId, workspaceId: workspaceId || null },
        turns,
        previewHash: preview.contextHash,
      });
      setResult(response.fork);
      onCreated(targetHostId, response.session);
    } catch (cause) {
      setError(errorMessage(cause, t('dialog.fork.error.create')));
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
        aria-labelledby="fork-session-title"
      >
        <header className="dialog-head">
          <h2 id="fork-session-title">
            {result ? t('dialog.fork.detailsTitle') : t('dialog.fork.title')}
          </h2>
          <span className="dialog-head-meta" />
          <IconButton icon={X} label={t('dialog.fork.close')} onClick={onClose} />
        </header>
        {result ? (
          <ForkRecordView fork={result} onOpenSource={onOpenSource} />
        ) : (
          <>
            <div className="dialog-body fork-dialog-body">
              <div className="fork-source-summary">
                <span>{t('dialog.fork.sourceConversation')}</span>
                <strong>{source.title || t('dialog.fork.untitled')}</strong>
                <small>
                  {source.provider} · {sourceHostId} · {source.status}
                </small>
              </div>
              {!sourceRef ? (
                <div className="field-error">
                  {t('dialog.fork.noTranscript')}
                </div>
              ) : source.status === 'running' ? (
                <div className="field-error">{t('dialog.fork.waitTurn')}</div>
              ) : null}

              <div className="form-row">
                <label className="field-label" htmlFor="fork-provider">
                  {t('dialog.fork.targetProvider')}
                </label>
                <select
                  id="fork-provider"
                  value={provider}
                  onChange={(event) => {
                    setProvider(event.target.value as ForkableProvider);
                    setWorkspaceId('');
                  }}
                  disabled={Boolean(result)}
                >
                  <option value="codex">Codex</option>
                  <option value="agy">Antigravity AGY</option>
                </select>
              </div>
              <div className="form-row">
                <label className="field-label" htmlFor="fork-host">
                  {t('dialog.fork.targetHost')}
                </label>
                <select
                  id="fork-host"
                  value={targetHostId}
                  onChange={(event) => {
                    setTargetHostId(event.target.value);
                    setWorkspaceId('');
                  }}
                  disabled={targetHosts.length === 0}
                >
                  {targetHosts.length === 0 ? (
                    <option value="">{t('dialog.fork.noHosts')}</option>
                  ) : null}
                  {targetHosts.map((host) => (
                    <option key={host.id} value={host.id}>
                      {host.name} · {host.status}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-row">
                <label className="field-label" htmlFor="fork-workspace">
                  {t('dialog.fork.targetWorkspace')}
                </label>
                <select
                  id="fork-workspace"
                  value={workspaceId}
                  onChange={(event) => setWorkspaceId(event.target.value)}
                  disabled={!targetHost}
                >
                  <option value="">{t('dialog.fork.providerDefault')}</option>
                  {targetWorkspaces.map((workspace) => {
                    const verification = describeWorkspaceVerification(
                      targetHost ?? undefined,
                      workspace,
                      { t, allWorkspaces: workspaces, hosts },
                    );
                    return (
                      <option
                        value={workspace.id}
                        key={workspace.id}
                        data-workspace-verification-state={verification.state}
                      >
                        {workspace.cwd}{workspace.branch ? ` · ${workspace.branch}` : ''}
                      </option>
                    );
                  })}
                </select>
              </div>
              {preview?.kind === 'context' ? (
                <>
                  <div className="form-row">
                    <label className="field-label" htmlFor="fork-turns">
                      {t('dialog.fork.recentTurns')}
                    </label>
                    <select
                      id="fork-turns"
                      value={turns}
                      onChange={(event) => setTurns(Number(event.target.value))}
                    >
                      {[3, 6, 10].map((count) => (
                        <option value={count} key={count}>{count}</option>
                      ))}
                    </select>
                  </div>
                  <p className="field-hint">
                    {t('dialog.fork.contextHint')}{' '}
                    {preview.omittedItems || preview.omittedMessages
                      ? t('dialog.fork.omitted', {
                          count: preview.omittedItems + preview.omittedMessages,
                        })
                      : ''}
                  </p>
                  <textarea
                    className="fork-context-preview"
                    aria-label={t('dialog.fork.transferredContext')}
                    readOnly
                    value={preview.content ?? ''}
                  />
                </>
              ) : preview?.kind === 'native' ? (
                <p className="field-hint">
                  {t('dialog.fork.nativeWillCreate')}
                </p>
              ) : null}
              {previewLoading ? (
                <span className="session-loading">
                  <Spinner /> {t('dialog.fork.preparing')}
                </span>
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
                  previewLoading ||
                  !preview ||
                  !targetHost ||
                  !sourceRef ||
                  source.status === 'running' ||
                  Boolean(error)
                }
                onClick={() => void create()}
              >
                {busy ? <Spinner /> : null}
                {t('dialog.fork.create')}
              </button>
            </footer>
          </>
        )}
      </section>
    </div>
  );
}

export function ForkDetailsDialog({
  forkId,
  onClose,
  onOpenSource,
}: {
  forkId: string;
  onClose: () => void;
  onOpenSource: () => void;
}) {
  const { t } = useT();
  const [fork, setFork] = useState<ConversationForkRecord | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void api.conversationFork(forkId)
      .then((response) => {
        if (active) setFork(response.fork);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause, t('dialog.fork.error.details')));
      });
    return () => {
      active = false;
    };
  }, [forkId]);

  return (
    <div className="dialog-layer" role="presentation">
      <section
        className="dialog fork-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="fork-details-title"
      >
        <header className="dialog-head">
          <h2 id="fork-details-title">{t('dialog.fork.detailsTitle')}</h2>
          <span className="dialog-head-meta" />
          <IconButton icon={X} label={t('dialog.fork.closeDetails')} onClick={onClose} />
        </header>
        {fork ? (
          <ForkRecordView fork={fork} onOpenSource={onOpenSource} />
        ) : (
          <div className="dialog-body fork-dialog-body">
            {error ? <div className="field-error">{error}</div> : <Spinner />}
          </div>
        )}
      </section>
    </div>
  );
}
