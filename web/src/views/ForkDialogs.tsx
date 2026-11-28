import { useEffect, useMemo, useState } from 'react';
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
  return (
    <div className="dialog-body fork-dialog-body">
      <div className={`fork-state fork-state--${fork.state}`}>
        {fork.state === 'ready' ? 'Fork created' : fork.state}
      </div>
      <div className="fork-record-meta">
        <div>
          <span>Source</span>
          <strong>{fork.sourceTitle}</strong>
          <small>
            {fork.sourceProviderId} · {fork.sourceHostId}
          </small>
        </div>
        <div>
          <span>Target</span>
          <strong>
            {fork.targetProviderId} · {fork.targetHostId}
          </strong>
          <small>{fork.kind === 'native' ? 'Provider-native fork' : 'Context branch'}</small>
        </div>
      </div>
      {fork.state === 'failed' && fork.error ? (
        <div className="field-error">{fork.error}</div>
      ) : null}
      {fork.kind === 'context' ? (
        <>
          <p className="field-hint">
            Exact text delivered to the target conversation. It is a snapshot; the source history
            and its tool state remain unchanged.
          </p>
          <textarea
            className="fork-context-preview"
            aria-label="Transferred context"
            readOnly
            value={fork.transferredContent ?? ''}
          />
        </>
      ) : (
        <p className="field-hint">
          Codex created this branch using its native fork operation. No custom context prompt was
          injected.
        </p>
      )}
      <div className="fork-source-action">
        <button type="button" className="button button--small" onClick={onOpenSource}>
          Open source conversation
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
    void api.workspaces()
      .then((response) => {
        if (active) setWorkspaces(response.workspaces);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause, 'Could not load workspaces'));
      });
    return () => {
      active = false;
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
        if (active) setError(errorMessage(cause, 'Could not prepare a fork preview'));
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
      setError(errorMessage(cause, 'Could not create the fork'));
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
          <h2 id="fork-session-title">{result ? 'Fork details' : 'Fork conversation'}</h2>
          <span className="dialog-head-meta" />
          <IconButton icon={X} label="Close fork dialog" onClick={onClose} />
        </header>
        {result ? (
          <ForkRecordView fork={result} onOpenSource={onOpenSource} />
        ) : (
          <>
            <div className="dialog-body fork-dialog-body">
              <div className="fork-source-summary">
                <span>Source conversation</span>
                <strong>{source.title || 'Untitled session'}</strong>
                <small>
                  {source.provider} · {sourceHostId} · {source.status}
                </small>
              </div>
              {!sourceRef ? (
                <div className="field-error">
                  This provider's transcript is not available for forking yet.
                </div>
              ) : source.status === 'running' ? (
                <div className="field-error">Wait for the source turn to finish before forking.</div>
              ) : null}

              <div className="form-row">
                <label className="field-label" htmlFor="fork-provider">Target provider</label>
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
                <label className="field-label" htmlFor="fork-host">Target host</label>
                <select
                  id="fork-host"
                  value={targetHostId}
                  onChange={(event) => {
                    setTargetHostId(event.target.value);
                    setWorkspaceId('');
                  }}
                  disabled={targetHosts.length === 0}
                >
                  {targetHosts.length === 0 ? <option value="">No available hosts</option> : null}
                  {targetHosts.map((host) => (
                    <option key={host.id} value={host.id}>
                      {host.name} · {host.status}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-row">
                <label className="field-label" htmlFor="fork-workspace">Target workspace</label>
                <select
                  id="fork-workspace"
                  value={workspaceId}
                  onChange={(event) => setWorkspaceId(event.target.value)}
                  disabled={!targetHost}
                >
                  <option value="">Provider default</option>
                  {targetWorkspaces.map((workspace) => (
                    <option value={workspace.id} key={workspace.id}>
                      {workspace.cwd}{workspace.branch ? ` · ${workspace.branch}` : ''}
                    </option>
                  ))}
                </select>
              </div>
              {preview?.kind === 'context' ? (
                <>
                  <div className="form-row">
                    <label className="field-label" htmlFor="fork-turns">Recent turns</label>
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
                    Context branches transfer user and assistant text only. Tool activity,
                    reasoning, approvals, files, images, and live workspace state are not copied.
                    {preview.omittedItems || preview.omittedMessages
                      ? ` Omitted items: ${preview.omittedItems + preview.omittedMessages}.`
                      : ''}
                  </p>
                  <textarea
                    className="fork-context-preview"
                    aria-label="Context that will be transferred"
                    readOnly
                    value={preview.content ?? ''}
                  />
                </>
              ) : preview?.kind === 'native' ? (
                <p className="field-hint">
                  Codex will create a native fork on the source host. No context prompt is copied
                  by this workspace.
                </p>
              ) : null}
              {previewLoading ? (
                <span className="session-loading"><Spinner /> Preparing context preview</span>
              ) : null}
              {error ? <div className="field-error">{error}</div> : null}
            </div>
            <footer className="dialog-foot">
              <button type="button" className="button button--small" onClick={onClose}>
                Cancel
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
                Create fork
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
  const [fork, setFork] = useState<ConversationForkRecord | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void api.conversationFork(forkId)
      .then((response) => {
        if (active) setFork(response.fork);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause, 'Could not load fork details'));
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
          <h2 id="fork-details-title">Fork details</h2>
          <span className="dialog-head-meta" />
          <IconButton icon={X} label="Close fork details" onClick={onClose} />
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
