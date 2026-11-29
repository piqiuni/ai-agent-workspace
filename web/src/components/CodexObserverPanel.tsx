import { useEffect, useState } from 'react';
import {
  connectCodexObserver,
  type ObserverActivity,
} from '../lib/codexObserver';

const MAX_EVENTS = 12;

export function CodexObserverPanel({
  hostId,
  threadId,
  enabled,
}: {
  hostId: string;
  threadId: string;
  enabled: boolean;
}) {
  const [events, setEvents] = useState<ObserverActivity[]>([]);
  const [phase, setPhase] = useState<'connecting' | 'live' | 'retrying' | 'stopped'>('connecting');
  const [rejected, setRejected] = useState(false);

  useEffect(() => {
    setEvents([]);
    setRejected(false);
    if (!enabled) {
      setPhase('stopped');
      return;
    }
    const handle = connectCodexObserver(hostId, {
      onPhase: (next) => setPhase(next),
      onRejected: () => setRejected(true),
      onActivity: (activity) => {
        setEvents((current) => [...current, activity].slice(-MAX_EVENTS));
      },
    }, threadId);
    return () => handle.close();
  }, [enabled, hostId, threadId]);

  if (!enabled) return null;
  return (
    <section className="codex-observer" aria-label="Codex activity">
      <div className="codex-observer__header">
        <span>Codex activity</span>
        <span className={`codex-observer__phase codex-observer__phase--${phase}`}>
          {rejected ? 'unavailable' : phase}
        </span>
      </div>
      {events.length === 0 ? (
        <div className="codex-observer__empty">
          {rejected ? 'Observer contract rejected.' : 'Waiting for read-only activity…'}
        </div>
      ) : (
        <ol className="codex-observer__list">
          {events.map((event, index) => (
            <li key={`${event.turnId}:${event.at}:${index}`}>
              <span className="codex-observer__status">{event.status}</span>
              <span>{event.itemType ?? 'turn'}</span>
              {event.error ? <span className="codex-observer__error">{event.error}</span> : null}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
