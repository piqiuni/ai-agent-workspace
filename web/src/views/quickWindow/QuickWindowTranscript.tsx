import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, Sparkles, Square } from 'lucide-react';
import {
  api,
  type Item,
  type SessionSummary,
} from '../../lib/api';
import { Markdown } from '../../lib/markdown';
import { SessionProjectionStreamGuard } from '../../lib/sessionProjection';
import { resolveAgyConversationId } from '../../lib/sessionStream';
import { connectAgyStream, connectSessionStream, type StreamHandle } from '../../lib/sse';
import { TranscriptStore, type TurnView } from '../../lib/transcriptStore';
import {
  readItemEvent,
  readSnapshot,
  readStatusEvent,
  readTurn,
} from '../console/sessionEvents';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import '../../i18n/quickWindowCatalogs';

function normalizeItemType(type: string): string {
  return type.toLowerCase().replace(/[_\s-]/g, '');
}

function QuickWindowItemRow({ store, itemId }: { store: TranscriptStore; itemId: string }) {
  const { t } = useT();
  const [item, setItem] = useState<Item | undefined>(() => store.getItem(itemId));

  useEffect(() => {
    setItem(store.getItem(itemId));
    return store.subscribeItem(itemId, (next) => setItem(next));
  }, [store, itemId]);

  if (!item) return null;
  const kind = normalizeItemType(item.type);

  if (kind === 'usermessage') {
    return (
      <div className="quick-window__turn-user">
        <span className="quick-window__turn-role">{t('quickWindow.transcript.you')}</span>
        <div className="quick-window__turn-bubble">{item.text ?? ''}</div>
      </div>
    );
  }

  if (kind === 'agentmessage') {
    return (
      <div className="quick-window__turn-agent">
        <Markdown source={item.text ?? ''} />
      </div>
    );
  }

  if (item.tool?.name) {
    return (
      <div className="quick-window__turn-activity">
        <span>{item.tool.name}</span>
      </div>
    );
  }

  if (item.text?.trim()) {
    return (
      <div className="quick-window__turn-activity">
        <span>{item.text.trim().slice(0, 140)}</span>
      </div>
    );
  }

  return null;
}

export const QUICK_WINDOW_MAX_VISIBLE_TURNS = 40;

export interface QuickWindowTranscriptProps {
  expanded: boolean;
  hidden?: boolean;
  session: SessionSummary | null;
  store: TranscriptStore;
  structure: TurnView[];
  onInterrupt: () => void;
  onPickPrompt?: (prompt: string) => void;
}

export function QuickWindowTranscript({
  expanded,
  hidden = false,
  session,
  store,
  structure,
  onInterrupt,
  onPickPrompt,
}: QuickWindowTranscriptProps) {
  const { t } = useT();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [streamingStatus, setStreamingStatus] = useState<string>(session?.status ?? 'idle');
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [docHidden, setDocHidden] = useState(
    () => typeof document !== 'undefined' && document.hidden,
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => setDocHidden(document.hidden);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  const sessionHostId = session?.hostId ?? null;
  const sessionId = session?.id ?? null;
  const sessionProvider = session?.provider ?? null;
  const agyConversationId =
    sessionProvider === 'agy'
      ? session?.conversationId ?? resolveAgyConversationId(sessionId, session, 'agy')
      : null;

  useEffect(() => {
    setStreamingStatus(session?.status ?? 'idle');
  }, [session?.status, sessionId]);

  useEffect(() => {
    if (!expanded || hidden || docHidden || !sessionHostId || !sessionId || typeof window === 'undefined') return;
    let active = true;
    let streamed = false;
    let handle: StreamHandle | null = null;
    let fallbackTimer: number | null = null;
    const projectionGuard = new SessionProjectionStreamGuard({ hostId: sessionHostId, sessionId });
    setLoadingTranscript(true);

    const clearFallback = () => {
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    };

    const markStreamed = () => {
      streamed = true;
      clearFallback();
      setLoadingTranscript(false);
    };

    const callbacks = {
      onPhase: () => {
        /* no-op inside compact quick view */
      },
      onEvent: (eventName: string, data: unknown) => {
        if (!active) return;
        const projection = projectionGuard.onEvent(eventName, data);
        if (!projection.accept) {
          if (projection.resync) handle?.retry({ resetCursor: true });
          return;
        }
        if (projection.status) setStreamingStatus(projection.status);
        if (eventName === 'snapshot') {
          const snapshot = readSnapshot(data);
          if (snapshot) {
            markStreamed();
            if (snapshot.turns.length > 0) {
              store.reset(snapshot.turns);
            }
            setStreamingStatus(snapshot.session.status);
          }
          return;
        }
        if (eventName === 'turn') {
          const turn = readTurn(data);
          if (turn) {
            markStreamed();
            store.applyTurn(turn);
          }
          return;
        }
        if (eventName === 'item') {
          const itemEvent = readItemEvent(data);
          if (itemEvent) {
            markStreamed();
            store.upsertItem(itemEvent.turnId, itemEvent.item);
          }
          return;
        }
        if (eventName === 'status') {
          const nextStatus = readStatusEvent(data);
          if (
            nextStatus
            && !(
              nextStatus.status === 'idle'
              && projection.envelope
              && !projectionGuard.canShowIdle(projection.envelope.turnId)
            )
          ) {
            setStreamingStatus(nextStatus.status);
          }
        }
      },
    };

    handle =
      sessionProvider === 'agy' && agyConversationId
        ? connectAgyStream(sessionHostId, agyConversationId, callbacks)
        : connectSessionStream(sessionHostId, sessionId, callbacks);

    // Rely on the SSE initial snapshot; only fall back to a REST read if the
    // stream has not delivered anything within 8 seconds.
    fallbackTimer = window.setTimeout(() => {
      fallbackTimer = null;
      if (!active || streamed) return;
      const loadFallback =
        sessionProvider === 'agy' && agyConversationId
          ? api.agySession(sessionHostId, agyConversationId).then((res) => res.turns)
          : api.session(sessionHostId, sessionId, { turns: 20 }).then((res) => res.turns);

      void loadFallback
        .then((turns) => {
          if (!active) return;
          if (streamed) {
            store.mergeTurns(turns);
          } else if (turns.length > 0 || store.getStructure().length === 0) {
            store.reset(turns);
          }
        })
        .catch(() => {
          /* ignore fetch fallback when streaming handles initial snapshot */
        })
        .finally(() => {
          if (active) setLoadingTranscript(false);
        });
    }, 8_000);

    return () => {
      active = false;
      clearFallback();
      handle?.close();
    };
  }, [expanded, hidden, docHidden, sessionHostId, sessionId, sessionProvider, agyConversationId, store]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [structure]);

  if (!expanded || hidden) return null;

  const isRunning =
    streamingStatus === 'running' ||
    structure.some((turn) => turn.status === 'running');

  const visibleTurns =
    structure.length > QUICK_WINDOW_MAX_VISIBLE_TURNS
      ? structure.slice(-QUICK_WINDOW_MAX_VISIBLE_TURNS)
      : structure;

  return (
    <section
      ref={scrollRef}
      className="quick-window__transcript"
      data-qw-transcript="true"
    >
      {structure.length === 0 ? (
        <div className="quick-window__transcript-empty">
          <div className="quick-window__empty-emblem" aria-hidden="true">
            {loadingTranscript ? (
              <LoaderCircle className="quick-compose__spinner" size={28} strokeWidth={1.5} />
            ) : (
              <Sparkles size={28} strokeWidth={1.5} />
            )}
          </div>
          <strong className="quick-window__empty-title">{t('quickWindow.transcript.emptyTitle')}</strong>
          <span className="quick-window__empty-text">{t('quickWindow.transcript.empty')}</span>
          {onPickPrompt && !loadingTranscript && !session ? (
            <div className="quick-window__suggestions" role="list" data-qw-suggestions="true">
              {(['explain', 'summarize', 'brainstorm'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  role="listitem"
                  className="quick-window__suggestion-chip"
                  onClick={() => onPickPrompt(t(`quickWindow.transcript.suggest.${key}.prompt` as MessageKey))}
                >
                  {t(`quickWindow.transcript.suggest.${key}` as MessageKey)}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        visibleTurns.map((turn) => (
          <div className="quick-window__turn" key={turn.id}>
            {turn.itemIds.map((itemId) => (
              <QuickWindowItemRow key={itemId} store={store} itemId={itemId} />
            ))}
          </div>
        ))
      )}

      {isRunning ? (
        <div className="quick-window__streaming-bar">
          <LoaderCircle className="quick-compose__spinner" size={13} aria-hidden="true" />
          <span>{t('quickWindow.transcript.streaming')}</span>
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={onInterrupt}
          >
            <Square size={11} aria-hidden="true" />
            {t('quickWindow.transcript.stop')}
          </button>
        </div>
      ) : null}
    </section>
  );
}
