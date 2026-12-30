import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { startVisibilityInterval } from '../../lib/visibilityInterval';
import { useT } from '../../i18n/store';
import { Markdown } from '../../lib/markdown';
import type { TranscriptStore, TurnView } from '../../lib/transcriptStore';
import {
  cancelOptimisticSend,
  reportSessionTranscriptTail,
  resolveOptimisticDisplayState,
  useOptimisticSends,
  type OptimisticSendDisplayState,
} from '../../lib/optimisticSend';

export function OptimisticProgressBanner({
  phase,
  startedAt,
}: {
  phase: 'sending' | 'streaming';
  startedAt: number;
}) {
  const { t } = useT();
  const [elapsedSec, setElapsedSec] = useState(() =>
    Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
  );

  useEffect(() => {
    return startVisibilityInterval(
      () => {
        setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
      },
      1000,
      { pauseOnBlur: false, immediate: true },
    );
  }, [startedAt]);

  const statusLabel =
    phase === 'sending' ? t('console.send.sending') : t('console.send.waitingResponse');

  return (
    <div
      className="optimistic-progress-card"
      role="status"
      aria-live="polite"
      data-testid="optimistic-send-progress"
      data-phase={phase}
    >
      <Loader2 size={14} className="optimistic-progress-spinner" aria-hidden="true" />
      <span className="optimistic-progress-label">{statusLabel}</span>
      <span className="optimistic-progress-dot" aria-hidden="true">·</span>
      <span className="optimistic-progress-elapsed" data-testid="optimistic-send-elapsed">
        {t('console.send.elapsedSeconds', { seconds: elapsedSec })}
      </span>
    </div>
  );
}

export function OptimisticSendSection({
  hostId,
  sessionId,
  structure,
  store,
  onOpenFile,
}: {
  hostId: string | null;
  sessionId: string | null;
  structure: readonly TurnView[];
  store: TranscriptStore;
  onOpenFile?: (path: string) => void;
}) {
  const { t } = useT();
  const entries = useOptimisticSends(hostId, sessionId);

  useEffect(() => {
    const tail = structure[structure.length - 1]?.id ?? null;
    reportSessionTranscriptTail(hostId, sessionId, tail, structure.length);
  }, [hostId, sessionId, structure]);

  const activeDisplays: OptimisticSendDisplayState[] = [];
  const staleIds: string[] = [];
  for (const entry of entries) {
    const resolved = resolveOptimisticDisplayState(entry, structure, store);
    if (resolved) activeDisplays.push(resolved);
    else staleIds.push(entry.id);
  }

  useEffect(() => {
    if (staleIds.length === 0) return;
    for (const id of staleIds) cancelOptimisticSend(id);
  });

  if (activeDisplays.length === 0) return null;

  return (
    <div className="optimistic-send-stack" data-testid="optimistic-send-stack">
      {activeDisplays.map(({ entry, showUserMessage }) => (
        <div key={entry.id} className="optimistic-send-turn">
          {showUserMessage ? (
            <div className="item-row item-row--user">
              <div className="user-message user-message--optimistic" data-testid="optimistic-user-message">
                <div className="user-content">
                  <Markdown source={entry.text} onOpenFile={onOpenFile} />
                </div>
              </div>
            </div>
          ) : null}
          <div className="optimistic-thinking-inline" role="status" aria-live="polite" data-testid="optimistic-thinking-inline">
            <span className="optimistic-thinking-inline__dot" aria-hidden="true" />
            <span>{t('console.item.thinkingMinimal')}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
