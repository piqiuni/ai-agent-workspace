import { useEffect, useState } from 'react';
import {
  connectCodexObserver,
  type ObserverActivity,
} from '../lib/codexObserver';
import type { StreamPhase } from '../lib/sse';
import { useT } from '../i18n/store';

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
  const { t } = useT();
  const [events, setEvents] = useState<ObserverActivity[]>([]);
  const [phase, setPhase] = useState<StreamPhase>('connecting');
  const [rejected, setRejected] = useState(false);
  const [historyGap, setHistoryGap] = useState(false);

  useEffect(() => {
    setEvents([]);
    setRejected(false);
    setHistoryGap(false);
    if (!enabled) {
      setPhase('stopped');
      return;
    }
    const handle = connectCodexObserver(hostId, {
      onPhase: (next) => setPhase(next),
      onRejected: () => setRejected(true),
      onReplayReset: () => {
        setEvents([]);
        setHistoryGap(true);
      },
      onActivity: (activity) => {
        setEvents((current) => [...current, activity].slice(-MAX_EVENTS));
      },
    }, threadId);
    return () => handle.close();
  }, [enabled, hostId, threadId]);

  if (!enabled) return null;
  return (
    <section className="codex-observer" aria-label={t('console.observer.activity')}>
      <div className="codex-observer__header">
        <span>{t('console.observer.activity')}</span>
        <span className="codex-observer__indicators">
          {historyGap ? (
            <span className="codex-observer__warning">{t('console.observer.historyGap')}</span>
          ) : null}
          <span className={`codex-observer__phase codex-observer__phase--${phase}`}>
            {rejected ? t('console.observer.unavailable') : phase}
          </span>
        </span>
      </div>
      {events.length === 0 ? (
        <div className="codex-observer__empty">
          {rejected
            ? t('console.observer.rejected')
            : historyGap
              ? t('console.observer.expired')
              : t('console.observer.waiting')}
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
