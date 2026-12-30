import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { History } from 'lucide-react';
import type {
  AcpUsage,
  ApprovalDecision,
  ApprovalEvent,
  MediaRef,
  TurnLinkRecord,
  TurnLinkSegment,
} from '../lib/api';
import type { TranscriptStore, TurnView } from '../lib/transcriptStore';
import { ApprovalRow } from './TranscriptItem';
import { UserInputRequestPanel } from './UserInputRequestPanel';
import { TurnSection } from './transcript/TurnSection';
import { UnifiedHandoffSegments } from './UnifiedHandoffSegments';
import { partitionHandoffTimeline } from '../lib/handoffTimeline';
import {
  TurnNavRail,
  resolveActiveTurnId,
  type TurnViewportRect,
} from './TurnNavRail';
import { EmptyState, Spinner } from './ui';
import { useT } from '../i18n/store';
import { OptimisticSendSection } from './composer/OptimisticSendCard';
import { useOptimisticSends } from '../lib/optimisticSend';
import { DEFAULT_TRANSCRIPT_TURN_WINDOW, MEMORY_TRIM_EVENT } from '../lib/transcriptWindow';
import { useTranscriptWindow } from '../views/console/useTranscriptWindow';
import { CHAT_SOURCE_LOCATE_EVENT } from '../views/plan/chatSourceNavigation';
import type { ChatSource } from '../views/plan/chatIntake';

export const TRANSCRIPT_PAGE_ROWS = 80;
export const AUTO_LOAD_SCROLL_THRESHOLD = 140;
export const PROGRAMMATIC_SCROLL_SUPPRESS_MS = 650;
const EAGER_MEDIA_TURNS = 4;
const RAIL_REVEAL_IDLE_MS = 1200;
const RAIL_EDGE_PROXIMITY_PX = 72;

export function shouldAutoLoadOlder(options: {
  scrollTop: number;
  hiddenOlder: number;
  hasServerOlder: boolean;
  loadingOlderHistory: boolean;
  suppressAutoLoad?: boolean;
}): 'window' | 'server' | null {
  if (options.suppressAutoLoad) return null;
  if (options.scrollTop >= AUTO_LOAD_SCROLL_THRESHOLD) return null;
  if (options.hiddenOlder > 0) return 'window';
  if (options.hasServerOlder && !options.loadingOlderHistory) return 'server';
  return null;
}

export interface TranscriptProps {
  hostId?: string | null;
  sessionId?: string | null;
  structure: TurnView[];
  store: TranscriptStore;
  approvals: ApprovalEvent[];
  approvalBusyId: string | null;
  focusApprovalId?: string | null;
  onApprovalDecision: (approval: ApprovalEvent, decision: ApprovalDecision) => void;
  showActivity: boolean;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
  onOpenSwarm?: () => void;
  onForkTurn?: (turnId: string) => void;
  latestUsage?: AcpUsage | null;
  hasServerOlder?: boolean;
  loadingOlderHistory?: boolean;
  onLoadServerHistory?: () => void;
  linkedSegments?: readonly TurnLinkSegment[];
  onSelectLinkedSegment?: (link: TurnLinkRecord) => void;
}

export const Transcript = memo(function Transcript({
  hostId = null,
  sessionId = null,
  structure,
  store,
  approvals,
  approvalBusyId,
  focusApprovalId = null,
  onApprovalDecision,
  showActivity,
  onOpenFile,
  onOpenMedia,
  onOpenSwarm,
  onForkTurn,
  latestUsage = null,
  hasServerOlder = false,
  loadingOlderHistory = false,
  onLoadServerHistory,
  linkedSegments,
  onSelectLinkedSegment,
}: TranscriptProps) {
  const { t } = useT();
  const optimisticSends = useOptimisticSends(hostId, sessionId);
  const [expandedTurns, setExpandedTurns] = useState<Set<string>>(() => new Set());
  const [collapsedTools, setCollapsedTools] = useState<Set<string>>(() => new Set());
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [railScrolling, setRailScrolling] = useState(false);
  const [railEdgeNear, setRailEdgeNear] = useState(false);

  const toggleTurn = useCallback((turnId: string) => {
    setExpandedTurns((current) => {
      const next = new Set(current);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  }, []);

  const toggleTools = useCallback((turnId: string) => {
    setCollapsedTools((current) => {
      const next = new Set(current);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  }, []);

  const frameRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const followBottom = useRef(true);
  const autoLoadLock = useRef(false);
  const programmaticScrollUntilRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  const railHideTimerRef = useRef<number | null>(null);
  const railScrollingRef = useRef(false);
  const pendingScrollTurnId = useRef<string | null>(null);
  const pendingAnchor = useRef<{ itemId: string; top: number } | null>(null);

  useEffect(() => {
    setExpandedTurns((current) => (current.size > 0 ? new Set() : current));
    setCollapsedTools((current) => (current.size > 0 ? new Set() : current));
    pendingScrollTurnId.current = null;
    programmaticScrollUntilRef.current = 0;
    autoLoadLock.current = false;
    followBottom.current = true;
    setActiveTurnId(null);
  }, [sessionId]);

  const excludedCurrentTurnIds = useMemo(
    () =>
      linkedSegments && linkedSegments.length > 1
        ? partitionHandoffTimeline(linkedSegments, sessionId).excludedCurrentTurnIds
        : null,
    [linkedSegments, sessionId],
  );
  const effectiveStructure = useMemo(
    () =>
      excludedCurrentTurnIds && excludedCurrentTurnIds.size > 0
        ? structure.filter((turn) => !excludedCurrentTurnIds.has(turn.id))
        : structure,
    [structure, excludedCurrentTurnIds],
  );

  const window = useTranscriptWindow(
    effectiveStructure,
    TRANSCRIPT_PAGE_ROWS,
    DEFAULT_TRANSCRIPT_TURN_WINDOW,
  );

  const windowStateRef = useRef({
    hiddenOlder: window.hiddenOlder,
    hasServerOlder,
    loadingOlderHistory,
    onLoadServerHistory,
    firstItemId: window.rows[0]?.itemId ?? null,
    loadOlderWindow: window.loadOlder,
  });
  windowStateRef.current = {
    hiddenOlder: window.hiddenOlder,
    hasServerOlder,
    loadingOlderHistory,
    onLoadServerHistory,
    firstItemId: window.rows[0]?.itemId ?? null,
    loadOlderWindow: window.loadOlder,
  };

  const findRow = useCallback((itemId: string): HTMLElement | null => {
    const node = scrollRef.current;
    if (!node) return null;
    for (const candidate of node.querySelectorAll<HTMLElement>('[data-transcript-item]')) {
      if (candidate.dataset.transcriptItem === itemId) return candidate;
    }
    return null;
  }, []);

  const captureVisualAnchor = useCallback(() => {
    const node = scrollRef.current;
    const first = windowStateRef.current.firstItemId;
    if (node && first) {
      const row = findRow(first);
      if (row) {
        pendingAnchor.current = {
          itemId: first,
          top: row.getBoundingClientRect().top,
        };
      }
    }
  }, [findRow]);

  const syncActiveTurn = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    const containerRect = node.getBoundingClientRect();
    const sections = node.querySelectorAll<HTMLElement>('section.turn[data-turn-id]');
    const rects: TurnViewportRect[] = [];
    for (const section of sections) {
      const id = section.dataset.turnId;
      if (!id) continue;
      const box = section.getBoundingClientRect();
      rects.push({ id, top: box.top, bottom: box.bottom });
    }
    const nextActive = resolveActiveTurnId(
      rects,
      containerRect.top,
      containerRect.height || node.clientHeight,
    );
    if (nextActive) {
      setActiveTurnId((current) => (current === nextActive ? current : nextActive));
    }
  }, []);

  const pulseRailReveal = useCallback(() => {
    if (!railScrollingRef.current) {
      railScrollingRef.current = true;
      setRailScrolling(true);
    }
    if (railHideTimerRef.current !== null && typeof globalThis.clearTimeout === 'function') {
      globalThis.clearTimeout(railHideTimerRef.current);
    }
    if (typeof globalThis.setTimeout === 'function') {
      railHideTimerRef.current = globalThis.setTimeout(() => {
        railHideTimerRef.current = null;
        railScrollingRef.current = false;
        setRailScrolling(false);
      }, RAIL_REVEAL_IDLE_MS) as unknown as number;
    }
  }, []);

  const processScrollFrame = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    syncActiveTurn();
    if (Date.now() >= programmaticScrollUntilRef.current) {
      followBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 260;
    }
    if (autoLoadLock.current) return;
    const state = windowStateRef.current;
    const action = shouldAutoLoadOlder({
      scrollTop: node.scrollTop,
      hiddenOlder: state.hiddenOlder,
      hasServerOlder: state.hasServerOlder,
      loadingOlderHistory: state.loadingOlderHistory,
      suppressAutoLoad: Date.now() < programmaticScrollUntilRef.current,
    });
    if (action === 'window') {
      autoLoadLock.current = true;
      captureVisualAnchor();
      followBottom.current = false;
      state.loadOlderWindow();
    } else if (action === 'server' && state.onLoadServerHistory) {
      autoLoadLock.current = true;
      captureVisualAnchor();
      followBottom.current = false;
      state.onLoadServerHistory();
    }
  }, [captureVisualAnchor, syncActiveTurn]);

  const handleScroll = useCallback(() => {
    pulseRailReveal();
    if (typeof globalThis.requestAnimationFrame !== 'function') {
      processScrollFrame();
      return;
    }
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = globalThis.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      processScrollFrame();
    });
  }, [processScrollFrame, pulseRailReveal]);

  const handleFrameMouseMove = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const frame = frameRef.current;
    if (!frame) return;
    const nearLeftEdge =
      event.clientX - frame.getBoundingClientRect().left <= RAIL_EDGE_PROXIMITY_PX;
    setRailEdgeNear((current) => (current === nearLeftEdge ? current : nearLeftEdge));
  }, []);

  const handleFrameMouseLeave = useCallback(() => {
    setRailEdgeNear(false);
  }, []);

  useEffect(() => {
    return () => {
      if (
        scrollRafRef.current !== null &&
        typeof globalThis.cancelAnimationFrame === 'function'
      ) {
        globalThis.cancelAnimationFrame(scrollRafRef.current);
      }
      if (
        railHideTimerRef.current !== null &&
        typeof globalThis.clearTimeout === 'function'
      ) {
        globalThis.clearTimeout(railHideTimerRef.current);
      }
    };
  }, []);

  const scrollToTurnElement = useCallback((turnId: string, instant = false): boolean => {
    const node = scrollRef.current;
    if (!node) return false;
    const target = Array.from(
      node.querySelectorAll<HTMLElement>('section.turn[data-turn-id]'),
    ).find((section) => section.dataset.turnId === turnId);
    if (!target) return false;
    programmaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_SUPPRESS_MS;
    const top = Math.max(
      0,
      node.scrollTop + target.getBoundingClientRect().top - node.getBoundingClientRect().top - 16,
    );
    if (typeof node.scrollTo === 'function') {
      node.scrollTo({ top, behavior: instant ? 'auto' : 'smooth' });
    } else {
      node.scrollTop = top;
    }
    setActiveTurnId(turnId);
    return true;
  }, []);

  const jumpToTurn = useCallback(
    (turnId: string) => {
      followBottom.current = false;
      programmaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_SUPPRESS_MS;
      if (scrollToTurnElement(turnId)) return;
      pendingScrollTurnId.current = turnId;
      const existsInStructure = effectiveStructure.some((turn) => turn.id === turnId);
      if (existsInStructure) {
        window.revealTurn(turnId);
      } else if (hasServerOlder && !loadingOlderHistory) {
        onLoadServerHistory?.();
      }
    },
    [hasServerOlder, loadingOlderHistory, onLoadServerHistory, scrollToTurnElement, effectiveStructure, window.revealTurn],
  );
  useEffect(() => {
    let attempted = false;
    const locate = (event: Event) => {
      const source = (event as CustomEvent<ChatSource>).detail;
      if (source.hostId !== hostId || source.sessionId !== sessionId) return;
      const surface = scrollRef.current?.closest('[data-source-provider]');
      if (surface?.getAttribute('data-source-provider') !== source.provider) return;
      if (!attempted) { attempted = true; jumpToTurn(source.turnId); }
    };
    globalThis.window.addEventListener(CHAT_SOURCE_LOCATE_EVENT, locate);
    return () => globalThis.window.removeEventListener(CHAT_SOURCE_LOCATE_EVENT, locate);
  }, [hostId, sessionId, structure, jumpToTurn]);

  useEffect(() => {
    if (typeof globalThis.window === 'undefined') return;
    const onTrimMemory = () => {
      setExpandedTurns((current) => (current.size > 0 ? new Set() : current));
      setCollapsedTools((current) => (current.size > 0 ? new Set() : current));
    };
    globalThis.window.addEventListener(MEMORY_TRIM_EVENT, onTrimMemory);
    return () => globalThis.window.removeEventListener(MEMORY_TRIM_EVENT, onTrimMemory);
  }, []);

  const loadOlder = useCallback(() => {
    captureVisualAnchor();
    followBottom.current = false;
    if (window.hiddenOlder > 0) {
      window.loadOlder();
    } else if (hasServerOlder && !loadingOlderHistory) {
      onLoadServerHistory?.();
    }
  }, [captureVisualAnchor, hasServerOlder, loadingOlderHistory, onLoadServerHistory, window.hiddenOlder, window.loadOlder]);

  const loadAllHistory = useCallback(() => {
    captureVisualAnchor();
    followBottom.current = false;
    window.loadAll();
    if (hasServerOlder && !loadingOlderHistory) {
      onLoadServerHistory?.();
    }
  }, [captureVisualAnchor, hasServerOlder, loadingOlderHistory, onLoadServerHistory, window.loadAll]);

  const firstRenderedId = window.rows[0]?.itemId ?? null;

  // Prepending older rows (from local window or server history) must not move
  // the row the reader was looking at.
  useLayoutEffect(() => {
    autoLoadLock.current = false;
    const pendingTurn = pendingScrollTurnId.current;
    if (pendingTurn && scrollToTurnElement(pendingTurn, true)) {
      pendingScrollTurnId.current = null;
      pendingAnchor.current = null;
      return;
    }
    const pending = pendingAnchor.current;
    if (!pending || !scrollRef.current) return;
    pendingAnchor.current = null;
    const row = findRow(pending.itemId);
    if (!row) return;
    scrollRef.current.scrollTop += row.getBoundingClientRect().top - pending.top;
  }, [window.start, window.end, window.total, firstRenderedId, findRow, scrollToTurnElement]);

  // Opening a session should land on the newest message, and replies that
  // stream in while the reader is already at the bottom keep following it.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    if (effectiveStructure.length === 0 && optimisticSends.length === 0) {
      followBottom.current = true;
      setActiveTurnId(null);
      return;
    }
    if (window.hiddenNewer > 0 && followBottom.current) window.latest();
    if (followBottom.current || optimisticSends.length > 0) {
      node.scrollTop = node.scrollHeight;
      setActiveTurnId(effectiveStructure[effectiveStructure.length - 1]?.id ?? null);
    } else if (typeof globalThis.requestAnimationFrame === 'function') {
      if (scrollRafRef.current === null) {
        scrollRafRef.current = globalThis.requestAnimationFrame(() => {
          scrollRafRef.current = null;
          syncActiveTurn();
        });
      }
    } else {
      syncActiveTurn();
    }
  }, [effectiveStructure, optimisticSends.length, window.hiddenNewer, window.latest, syncActiveTurn]);

  const eagerTurnThreshold = useMemo(
    () => Math.max(0, effectiveStructure.length - EAGER_MEDIA_TURNS),
    [effectiveStructure.length],
  );

  const hasLinkedTimeline = Boolean(linkedSegments && linkedSegments.length > 1);
  if (effectiveStructure.length === 0 && approvals.length === 0 && optimisticSends.length === 0 && !hasLinkedTimeline) {
    return (
      <div className="transcript-empty">
        <EmptyState>{t('console.transcript.empty')}</EmptyState>
      </div>
    );
  }

  const showOlderBar =
    window.hiddenOlder > 0 || hasServerOlder || loadingOlderHistory;
  const stepCount = Math.min(TRANSCRIPT_PAGE_ROWS, window.hiddenOlder);
  const lastTurnIndex = effectiveStructure.length - 1;

  return (
    <div
      ref={frameRef}
      className="transcript-frame"
      onMouseMove={handleFrameMouseMove}
      onMouseLeave={handleFrameMouseLeave}
    >
      <TurnNavRail
        structure={effectiveStructure}
        store={store}
        activeTurnId={activeTurnId}
        onJumpToTurn={jumpToTurn}
        revealed={railScrolling || railEdgeNear}
        paneKey={sessionId ?? null}
      />
      <div
        className="transcript-scroll"
        ref={scrollRef}
        onScroll={handleScroll}
      >
        <div className="transcript-body">
          {linkedSegments && linkedSegments.length > 1 ? (
            <UnifiedHandoffSegments
              position="before"
              segments={linkedSegments}
              currentSessionId={sessionId}
              showActivity={showActivity}
              onOpenFile={onOpenFile}
              onOpenMedia={onOpenMedia}
              onSelectSegment={onSelectLinkedSegment}
            />
          ) : null}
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
            <TurnSection
              key={turn.id}
              sessionId={sessionId}
              turnId={turn.id}
              turnView={turn.view}
              itemIds={turn.itemIds}
              store={store}
              showActivity={showActivity}
              isActivityExpanded={expandedTurns.has(turn.view.id)}
              isToolsCollapsed={collapsedTools.has(turn.view.id)}
              isEagerMediaTurn={turn.turnIndex >= eagerTurnThreshold}
              fallbackUsage={turn.turnIndex === lastTurnIndex ? latestUsage : null}
              onToggleActivity={toggleTurn}
              onToggleTools={toggleTools}
              onOpenFile={onOpenFile}
              onOpenMedia={onOpenMedia}
              onOpenSwarm={onOpenSwarm}
              onForkTurn={onForkTurn}
            />
          ))}

          {approvals.map((approval) => (
            <ApprovalRow
              key={approval.approvalId}
              approval={approval}
              busy={approvalBusyId === approval.approvalId}
              focused={approval.approvalId === focusApprovalId}
              onDecision={(decision) => onApprovalDecision(approval, decision)}
            />
          ))}
          <UserInputRequestPanel hostId={hostId} sessionId={sessionId} />
          <OptimisticSendSection
            hostId={hostId}
            sessionId={sessionId}
            structure={effectiveStructure}
            store={store}
            onOpenFile={onOpenFile}
          />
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
          {linkedSegments && linkedSegments.length > 1 ? (
            <UnifiedHandoffSegments
              position="after"
              segments={linkedSegments}
              currentSessionId={sessionId}
              showActivity={showActivity}
              onOpenFile={onOpenFile}
              onOpenMedia={onOpenMedia}
              onSelectSegment={onSelectLinkedSegment}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
});
