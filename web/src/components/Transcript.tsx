import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { History } from 'lucide-react';
import type { ApprovalDecision, ApprovalEvent, MediaRef } from '../lib/api';
import {
  formatOutputSpeed,
  formatTurnDuration,
  resolveTurnOutputMetrics,
} from '../lib/sessionUsage';
import type { TranscriptStore, TurnView } from '../lib/transcriptStore';
import { ApprovalRow, TranscriptItem } from './TranscriptItem';
import { EmptyState, Spinner } from './ui';
import { useT } from '../i18n/store';
import { DEFAULT_TRANSCRIPT_TURN_WINDOW, MEMORY_TRIM_EVENT } from '../lib/transcriptWindow';
import { useTranscriptWindow } from '../views/console/useTranscriptWindow';

export const TRANSCRIPT_PAGE_ROWS = 80;
export const AUTO_LOAD_SCROLL_THRESHOLD = 140;
const EAGER_MEDIA_ROWS = 12;

export function shouldAutoLoadOlder(options: {
  scrollTop: number;
  hiddenOlder: number;
  hasServerOlder: boolean;
  loadingOlderHistory: boolean;
}): 'window' | 'server' | null {
  if (options.scrollTop >= AUTO_LOAD_SCROLL_THRESHOLD) return null;
  if (options.hiddenOlder > 0) return 'window';
  if (options.hasServerOlder && !options.loadingOlderHistory) return 'server';
  return null;
}

function isLiveTurn(status: string): boolean {
  return /in[\s_-]?progress|running|wait|pending|active/i.test(status);
}

function TurnFooterMeta({
  turn,
  store,
}: {
  turn: TurnView;
  store: TranscriptStore;
}) {
  const { t } = useT();
  const hasAssistantReply = turn.itemIds.some((itemId) => {
    const item = store.getItem(itemId);
    return item && item.type.toLowerCase().replace(/[_\s-]/g, '') === 'agentmessage';
  });
  if (!hasAssistantReply || isLiveTurn(turn.status)) return null;

  const metrics = resolveTurnOutputMetrics(turn);
  const speedText = formatOutputSpeed(metrics.tokensPerSecond);
  const durationText = formatTurnDuration(metrics.durationMs);
  if (metrics.outputTokens === null && speedText === null && durationText === null) {
    return null;
  }

  return (
    <div className="turn-footer-meta" data-turn-meta={turn.id}>
      {metrics.outputTokens !== null ? (
        <span className="turn-footer-meta__item" data-turn-output-tokens={metrics.outputTokens}>
          {t('console.transcript.turnOutputTokens', {
            tokens: metrics.outputTokens.toLocaleString(),
          })}
        </span>
      ) : null}
      {speedText !== null ? (
        <span className="turn-footer-meta__item" data-turn-tps={speedText}>
          {t('console.acp.speed', { tps: speedText })}
        </span>
      ) : null}
      {durationText !== null ? (
        <span className="turn-footer-meta__item" data-turn-duration={durationText}>
          {durationText}
        </span>
      ) : null}
    </div>
  );
}

export function Transcript({
  structure,
  store,
  approvals,
  approvalBusyId,
  onApprovalDecision,
  showActivity,
  onOpenFile,
  onOpenMedia,
  onOpenSwarm,
  hasServerOlder = false,
  loadingOlderHistory = false,
  onLoadServerHistory,
}: {
  structure: TurnView[];
  store: TranscriptStore;
  approvals: ApprovalEvent[];
  approvalBusyId: string | null;
  onApprovalDecision: (approval: ApprovalEvent, decision: ApprovalDecision) => void;
  showActivity: boolean;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
  onOpenSwarm?: () => void;
  hasServerOlder?: boolean;
  loadingOlderHistory?: boolean;
  onLoadServerHistory?: () => void;
}) {
  const { t } = useT();
  const [expandedTurns, setExpandedTurns] = useState<Set<string>>(() => new Set());
  const [collapsedTools, setCollapsedTools] = useState<Set<string>>(() => new Set());
  const toggleTurn = (turnId: string) => {
    setExpandedTurns((current) => {
      const next = new Set(current);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  };
  const toggleTools = (turnId: string) => {
    setCollapsedTools((current) => {
      const next = new Set(current);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  };
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const followBottom = useRef(true);
  const autoLoadLock = useRef(false);
  const window = useTranscriptWindow(
    structure,
    TRANSCRIPT_PAGE_ROWS,
    DEFAULT_TRANSCRIPT_TURN_WINDOW,
  );

  useEffect(() => {
    if (typeof globalThis.window === 'undefined') return;
    const onTrimMemory = () => {
      setExpandedTurns((current) => (current.size > 0 ? new Set() : current));
      setCollapsedTools((current) => (current.size > 0 ? new Set() : current));
    };
    globalThis.window.addEventListener(MEMORY_TRIM_EVENT, onTrimMemory);
    return () => globalThis.window.removeEventListener(MEMORY_TRIM_EVENT, onTrimMemory);
  }, []);

  const eagerMediaIds = new Set(
    window.rows
      .filter((_, index) => window.start + index >= window.total - EAGER_MEDIA_ROWS)
      .map((row) => row.itemId),
  );
  const pendingAnchor = useRef<{ itemId: string; top: number } | null>(null);

  const findRow = (itemId: string): HTMLElement | null => {
    const node = scrollRef.current;
    if (!node) return null;
    for (const candidate of node.querySelectorAll<HTMLElement>('[data-transcript-item]')) {
      if (candidate.dataset.transcriptItem === itemId) return candidate;
    }
    return null;
  };

  const captureVisualAnchor = () => {
    const node = scrollRef.current;
    const first = window.rows[0]?.itemId;
    if (node && first) {
      const row = findRow(first);
      if (row) {
        pendingAnchor.current = {
          itemId: first,
          top: row.getBoundingClientRect().top,
        };
      }
    }
  };

  const loadOlder = () => {
    captureVisualAnchor();
    followBottom.current = false;
    if (window.hiddenOlder > 0) {
      window.loadOlder();
    } else if (hasServerOlder && !loadingOlderHistory) {
      onLoadServerHistory?.();
    }
  };

  const loadAllHistory = () => {
    captureVisualAnchor();
    followBottom.current = false;
    window.loadAll();
    if (hasServerOlder && !loadingOlderHistory) {
      onLoadServerHistory?.();
    }
  };

  const firstRenderedId = window.rows[0]?.itemId ?? null;

  // Prepending older rows (from local window or server history) must not move
  // the row the reader was looking at.
  useLayoutEffect(() => {
    autoLoadLock.current = false;
    const pending = pendingAnchor.current;
    if (!pending || !scrollRef.current) return;
    pendingAnchor.current = null;
    const row = findRow(pending.itemId);
    if (!row) return;
    scrollRef.current.scrollTop += row.getBoundingClientRect().top - pending.top;
  }, [window.start, window.end, window.total, firstRenderedId]);

  // Opening a session should land on the newest message, and replies that
  // stream in while the reader is already at the bottom keep following it.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    if (structure.length === 0) {
      followBottom.current = true;
      return;
    }
    if (window.hiddenNewer > 0 && followBottom.current) window.latest();
    if (followBottom.current) node.scrollTop = node.scrollHeight;
  }, [structure, window.hiddenNewer]);

  if (structure.length === 0 && approvals.length === 0) {
    return (
      <div className="transcript-empty">
        <EmptyState>{t('console.transcript.empty')}</EmptyState>
      </div>
    );
  }

  const showOlderBar =
    window.hiddenOlder > 0 || hasServerOlder || loadingOlderHistory;
  const stepCount = Math.min(TRANSCRIPT_PAGE_ROWS, window.hiddenOlder);

  return (
    <div className="transcript-frame">
      {window.turns.length > 3 ? (
        <div className="transcript-jump">
          {window.turns.map((turn) => (
            <button
              type="button"
              key={turn.id}
              aria-label={t('console.transcript.jump', { index: turn.turnIndex + 1 })}
              title={t('console.transcript.turn', { index: turn.turnIndex + 1 })}
              onClick={() => {
                const target = document.getElementById(`turn-${turn.id}`);
                target?.scrollIntoView({ block: 'start', behavior: 'smooth' });
              }}
            />
          ))}
        </div>
      ) : null}
      <div
        className="transcript-scroll"
        ref={scrollRef}
        onScroll={() => {
          const node = scrollRef.current;
          if (!node) return;
          followBottom.current =
            node.scrollHeight - node.scrollTop - node.clientHeight < 260;
          if (autoLoadLock.current) return;
          const action = shouldAutoLoadOlder({
            scrollTop: node.scrollTop,
            hiddenOlder: window.hiddenOlder,
            hasServerOlder,
            loadingOlderHistory,
          });
          if (action === 'window') {
            autoLoadLock.current = true;
            loadOlder();
          } else if (action === 'server' && onLoadServerHistory) {
            autoLoadLock.current = true;
            captureVisualAnchor();
            followBottom.current = false;
            onLoadServerHistory();
          }
        }}
      >
        <div className="transcript-body">
          {showOlderBar ? (
            <div
              className="transcript-window-bar transcript-window-bar--older"
              data-hidden-turns={window.hiddenOlderTurns}
              data-hidden-rows={window.hiddenOlder}
              data-server-older={hasServerOlder ? 'true' : 'false'}
            >
              <button
                type="button"
                className="transcript-history-btn transcript-history-btn--primary"
                disabled={loadingOlderHistory}
                onClick={loadOlder}
              >
                {loadingOlderHistory ? (
                  <Spinner />
                ) : (
                  <History size={13} aria-hidden="true" />
                )}
                <span>
                  {loadingOlderHistory
                    ? t('console.transcript.loadingOlder')
                    : window.hiddenOlder > 0
                      ? t('console.transcript.loadOlderRemaining', {
                          count: stepCount,
                          remaining: window.hiddenOlder,
                        })
                      : t('console.transcript.loadOlderHistory')}
                </span>
              </button>
              {!loadingOlderHistory ? (
                <button
                  type="button"
                  className="transcript-history-btn"
                  data-load-all-history="true"
                  onClick={loadAllHistory}
                >
                  <span>{t('console.transcript.loadAllHistory')}</span>
                </button>
              ) : null}
            </div>
          ) : null}

          {window.turns.map((turn) => (
            <section className="turn" id={`turn-${turn.id}`} key={turn.id}>
              {(() => {
                const expanded = showActivity || expandedTurns.has(turn.view.id);
                const hidden = turn.view.itemIds.filter((itemId) => {
                  const item = store.getItem(itemId);
                  return item && isActivityItem(item.type) && !isToolUsageItem(item.type);
                });
                const toolCount = turn.view.itemIds.filter((itemId) => {
                  const item = store.getItem(itemId);
                  return item && isToolUsageItem(item.type);
                }).length;
                if (hidden.length === 0 && toolCount === 0) return null;
                return (
                  <div className="turn-activity">
                    {hidden.length > 0 && !showActivity ? (
                      <button
                        type="button"
                        className="activity-fold"
                        onClick={() => toggleTurn(turn.view.id)}
                      >
                        {t('console.transcript.activityCount', { count: hidden.length })}
                        <span aria-hidden="true">·</span>
                        {expanded
                          ? t('console.transcript.hideActivity')
                          : t('console.transcript.showActivity')}
                      </button>
                    ) : null}
                    {toolCount > 0 ? (
                      <button
                        type="button"
                        className="activity-fold turn-tools-fold"
                        aria-pressed={!collapsedTools.has(turn.view.id)}
                        onClick={() => toggleTools(turn.view.id)}
                      >
                        {t('console.transcript.toolCount', { count: toolCount })}
                        <span aria-hidden="true">·</span>
                        {collapsedTools.has(turn.view.id)
                          ? t('console.transcript.showTools')
                          : t('console.transcript.hideTools')}
                      </button>
                    ) : null}
                  </div>
                );
              })()}
              <div className="turn-items">
                {turn.itemIds
                  .filter((itemId) => {
                    const item = store.getItem(itemId);
                    if (!item) return true;
                    if (isToolUsageItem(item.type)) return !collapsedTools.has(turn.view.id);
                    if (showActivity || expandedTurns.has(turn.view.id)) return true;
                    return !isActivityItem(item.type);
                  })
                  .map((itemId) => (
                    <TranscriptItem
                      key={itemId}
                      id={itemId}
                      store={store}
                      onOpenFile={onOpenFile}
                      onOpenMedia={onOpenMedia}
                      onOpenSwarm={onOpenSwarm}
                      eagerMedia={
                        isLiveTurn(turn.view.status) ||
                        eagerMediaIds.has(itemId)
                      }
                    />
                  ))}
              </div>
              <TurnFooterMeta turn={turn.view} store={store} />
            </section>
          ))}

          {approvals.map((approval) => (
            <ApprovalRow
              key={approval.approvalId}
              approval={approval}
              busy={approvalBusyId === approval.approvalId}
              onDecision={(decision) => onApprovalDecision(approval, decision)}
            />
          ))}
          {window.hiddenNewer > 0 ? (
            <div className="transcript-window-bar transcript-window-bar--newer">
              <button
                type="button"
                className="transcript-history-btn"
                onClick={() => {
                  followBottom.current = false;
                  window.loadNewer();
                }}
                title={t('console.transcript.loadNewer', { count: window.hiddenNewer })}
              >
                <span>{t('console.transcript.loadNewer', { count: window.hiddenNewer })}</span>
              </button>
              <button
                type="button"
                className="transcript-history-btn transcript-history-btn--primary"
                onClick={window.latest}
              >
                <span>{t('console.transcript.latest')}</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function isActivityItem(type: string): boolean {
  // Everything that is not an actual user/agent reply is activity: reasoning,
  // commands, tool calls, diffs, images produced by tools, plan updates, ...
  return type !== 'userMessage' && type !== 'agentMessage';
}

function isToolUsageItem(type: string): boolean {
  const normalized = type.toLowerCase().replace(/[_\s-]/g, '');
  return (
    normalized === 'functioncall' ||
    normalized === 'customtoolcall' ||
    normalized === 'websearchcall' ||
    normalized === 'websearch' ||
    normalized === 'toolsearchcall' ||
    normalized === 'functioncalloutput' ||
    normalized === 'customtoolcalloutput' ||
    normalized === 'toolsearchoutput' ||
    normalized === 'commandexecution' ||
    normalized === 'mcptoolcall'
  );
}
