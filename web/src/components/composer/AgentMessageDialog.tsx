import * as React from 'react';
import { CircleStop, ListPlus, MessageSquare, Navigation, RefreshCw, Send, X } from 'lucide-react';
import {
  api,
  ApiError,
  type AgentMessageEvent,
  type AgentMessageMode,
  type AgentMessageRecord,
  type AgentMessageTargetCandidate,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import {
  AGENT_MESSAGE_TEXT_MAX_BYTES,
  agentMessageTextBytes,
  clearPendingAgentMessageAttempt,
  preparePendingAgentMessageAttempt,
  type PendingAgentMessageAttempt,
} from '../../lib/agentMessageAttempt';

export interface AgentMessageDialogProps {
  defaultHostId?: string | null;
  initialOpen?: boolean;
}

function targetKey(target: AgentMessageTargetCandidate): string {
  return [
    target.identity.hostId,
    target.identity.providerId,
    target.identity.providerInstanceId,
    target.identity.sessionId,
    target.identity.agentGeneration,
  ].join('\u0000');
}

function terminalEvent(event: AgentMessageEvent): boolean {
  if (event.type === 'activity.final' || event.type === 'message.outcome_unknown') {
    return true;
  }
  return event.type.startsWith('settlement.')
    && event.finalActivity?.state !== 'pending';
}

export function AgentMessageDialog({
  defaultHostId,
  initialOpen = false,
}: AgentMessageDialogProps) {
  const { t } = useT();
  const [open, setOpen] = React.useState(initialOpen);
  const [targets, setTargets] = React.useState<AgentMessageTargetCandidate[]>([]);
  const [warnings, setWarnings] = React.useState<string[]>([]);
  const [hostId, setHostId] = React.useState(defaultHostId ?? '');
  const [selectedTarget, setSelectedTarget] = React.useState('');
  const [mode, setMode] = React.useState<AgentMessageMode>('queue');
  const [text, setText] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState('');
  const [record, setRecord] = React.useState<AgentMessageRecord | null>(null);
  const [events, setEvents] = React.useState<AgentMessageEvent[]>([]);
  const cursor = React.useRef(0);
  const stream = React.useRef<EventSource | null>(null);
  const pendingAttempt = React.useRef<PendingAgentMessageAttempt | null>(null);

  const closeStream = React.useCallback(() => {
    stream.current?.close();
    stream.current = null;
  }, []);

  const loadTargets = React.useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await api.agentMessages.targets({ fresh: true });
      setTargets(result.targets);
      setWarnings(result.warnings);
      const hosts = [...new Set(result.targets.map((target) => target.identity.hostId))];
      const nextHost = defaultHostId && hosts.includes(defaultHostId)
        ? defaultHostId
        : hosts[0] ?? '';
      setHostId(nextHost);
      const first = result.targets.find((target) => target.identity.hostId === nextHost);
      setSelectedTarget(first ? targetKey(first) : '');
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : t('composer.agentMessage.error.load'));
    } finally {
      setLoading(false);
    }
  }, [defaultHostId, t]);

  React.useEffect(() => {
    if (!open) return;
    void loadTargets();
  }, [open, loadTargets]);

  React.useEffect(() => () => closeStream(), [closeStream]);

  React.useEffect(() => {
    if (!record || record.settlement.state || record.receipt.state === 'outcome_unknown') {
      closeStream();
      return;
    }
    const source = new EventSource(api.agentMessages.streamUrl(record.identity.messageId, {
      cursor: cursor.current,
      connectionEpoch: record.receipt.connectionEpoch,
    }));
    stream.current = source;
    source.onmessage = (message) => {
      try {
        const event = JSON.parse(message.data) as AgentMessageEvent;
        if (event.sequence <= cursor.current) return;
        cursor.current = event.sequence;
        setEvents((current) => [...current, event].slice(-12));
        setRecord((current) => current ? {
          ...current,
          receipt: { ...current.receipt, state: event.receiptState },
          settlement: {
            ...current.settlement,
            state: event.settlementState ?? current.settlement.state,
            turnId: event.turnId ?? current.settlement.turnId,
            finalActivity: event.finalActivity ?? current.settlement.finalActivity,
          },
          updatedAt: event.observedAtClientMs,
        } : current);
        if (terminalEvent(event)) {
          source.close();
          if (stream.current === source) stream.current = null;
          void api.agentMessages.get(record.identity.messageId).then((latest) => {
            setRecord(latest.message);
          }).catch(() => undefined);
        }
      } catch {
        /* ignore malformed transport frames; EventSource reconnects with the cursor */
      }
    };
    source.onerror = () => {
      /* native EventSource reconnects; duplicate frames are filtered by sequence */
    };
    return () => {
      if (source.readyState !== EventSource.CLOSED) source.close();
      if (stream.current === source) stream.current = null;
    };
  }, [closeStream, record]);

  const hostTargets = targets.filter((target) => target.identity.hostId === hostId);
  const hosts = [...new Map(targets.map((target) => [
    target.identity.hostId,
    { id: target.identity.hostId, name: target.hostName },
  ])).values()];
  const chosen = targets.find((target) => targetKey(target) === selectedTarget) ?? null;
  const textBytes = agentMessageTextBytes(text);
  const textTooLarge = textBytes > AGENT_MESSAGE_TEXT_MAX_BYTES;

  const chooseHost = (next: string) => {
    setHostId(next);
    const first = targets.find((target) => target.identity.hostId === next);
    setSelectedTarget(first ? targetKey(first) : '');
  };

  const send = async () => {
    if (!chosen || busy || !text.trim() || textTooLarge) return;
    setBusy(true);
    setError('');
    setEvents([]);
    cursor.current = 0;
    try {
      const attempt = await preparePendingAgentMessageAttempt(
        { target: chosen.identity, mode, text },
        pendingAttempt.current,
      );
      pendingAttempt.current = attempt.pending;
      const response = await api.agentMessages.send({
        messageId: attempt.pending.messageId,
        target: chosen.identity,
        mode,
        text,
      });
      pendingAttempt.current = null;
      clearPendingAgentMessageAttempt();
      setRecord(response.message);
      setText('');
    } catch (caught) {
      if (caught instanceof ApiError && String(caught.code ?? '') === 'message_id_conflict') {
        pendingAttempt.current = null;
        clearPendingAgentMessageAttempt();
      }
      setError(caught instanceof ApiError ? caught.message : t('composer.agentMessage.error.send'));
    } finally {
      setBusy(false);
    }
  };

  const close = () => {
    closeStream();
    setOpen(false);
    setRecord(null);
    setEvents([]);
    setError('');
    cursor.current = 0;
  };

  return (
    <div className="agent-message-entry">
      <button
        type="button"
        className="agent-message-trigger"
        aria-label={t('composer.agentMessage.aria.open')}
        title={t('composer.agentMessage.title')}
        onClick={() => setOpen(true)}
      >
        <MessageSquare size={15} aria-hidden="true" />
        <span>{t('composer.agentMessage.action')}</span>
      </button>
      {open && (
        <div
          className="agent-message-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <section
            className="agent-message-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="agent-message-dialog-title"
          >
            <header className="agent-message-dialog__head">
              <div>
                <h2 id="agent-message-dialog-title">{t('composer.agentMessage.title')}</h2>
                <span className="agent-message-live-badge">{t('composer.agentMessage.live')}</span>
              </div>
              <button type="button" className="agent-message-icon-button" onClick={close}
                aria-label={t('composer.agentMessage.close')} title={t('composer.agentMessage.close')}>
                <X size={16} aria-hidden="true" />
              </button>
            </header>

            <div className="agent-message-controls">
              <label>
                <span>{t('composer.agentMessage.host')}</span>
                <select value={hostId} onChange={(event) => chooseHost(event.target.value)} disabled={loading}>
                  {hosts.length === 0 && <option value="">{t('composer.agentMessage.noTargets')}</option>}
                  {hosts.map((host) => <option key={host.id} value={host.id}>{host.name}</option>)}
                </select>
              </label>
              <label>
                <span>{t('composer.agentMessage.agent')}</span>
                <select
                  value={selectedTarget}
                  onChange={(event) => setSelectedTarget(event.target.value)}
                  disabled={loading || hostTargets.length === 0}
                >
                  {hostTargets.length === 0 && <option value="">{t('composer.agentMessage.noTargets')}</option>}
                  {hostTargets.map((target) => (
                    <option key={targetKey(target)} value={targetKey(target)}>
                      {target.identity.providerId} · {target.title}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="agent-message-modes" role="group" aria-label={t('composer.agentMessage.mode')}>
              {([
                ['queue', ListPlus, 'composer.agentMessage.mode.queue'],
                ['steer', Navigation, 'composer.agentMessage.mode.steer'],
                ['interrupt', CircleStop, 'composer.agentMessage.mode.interrupt'],
              ] as const).map(([value, Icon, key]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={mode === value}
                  onClick={() => setMode(value)}
                >
                  <Icon size={13} aria-hidden="true" />
                  {t(key)}
                </button>
              ))}
            </div>

            <label className="agent-message-compose">
              <span className="sr-only">{t('composer.agentMessage.message')}</span>
              <textarea
                value={text}
                onChange={(event) => setText(event.target.value)}
                placeholder={t('composer.agentMessage.placeholder')}
                rows={4}
                maxLength={64 * 1024}
                aria-invalid={textTooLarge || undefined}
              />
            </label>

            {(error || textTooLarge) && (
              <p className="agent-message-error" role="alert">
                {textTooLarge
                  ? t('composer.agentMessage.error.tooLarge')
                  : error}
              </p>
            )}
            {warnings.length > 0 && (
              <p className="agent-message-warning">{warnings[0]}</p>
            )}

            <footer className="agent-message-dialog__foot">
              <button
                type="button"
                className="agent-message-icon-button"
                onClick={() => void loadTargets()}
                aria-label={t('composer.agentMessage.refresh')}
                title={t('composer.agentMessage.refresh')}
              >
                <RefreshCw size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="agent-message-send"
                disabled={!chosen || !text.trim() || textTooLarge || busy}
                onClick={() => void send()}
              >
                <Send size={14} aria-hidden="true" />
                {busy ? t('composer.agentMessage.sending') : t('composer.agentMessage.send')}
              </button>
            </footer>

            {record && (
              <section className="agent-message-receipt" aria-live="polite">
                <div className="agent-message-statuses">
                  <span data-state={record.receipt.state}>
                    {t('composer.agentMessage.delivery')}: {t(`composer.agentMessage.receipt.${record.receipt.state}`)}
                  </span>
                  <span data-state={record.settlement.state ?? 'pending'}>
                    {t('composer.agentMessage.turn')}: {record.settlement.state
                      ? t(`composer.agentMessage.settlement.${record.settlement.state}`)
                      : t('composer.agentMessage.settlement.pending')}
                  </span>
                </div>
                {events.length > 0 && (
                  <ol className="agent-message-events">
                    {events.map((event) => (
                      <li key={event.eventId} data-type={event.type}>
                        <span>{event.sequence}</span>
                        {event.type}
                      </li>
                    ))}
                  </ol>
                )}
                {record.settlement.finalActivity?.text && (
                  <pre className="agent-message-final">{record.settlement.finalActivity.text}</pre>
                )}
              </section>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
