import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ApprovalDecision, ApprovalEvent, MediaRef } from '../lib/api';
import type { TranscriptStore, TurnView } from '../lib/transcriptStore';
import { ApprovalRow, TranscriptItem } from './TranscriptItem';
import { EmptyState } from './ui';
import { useT } from '../i18n/store';
import { DEFAULT_TRANSCRIPT_TURN_WINDOW, MEMORY_TRIM_EVENT } from '../lib/transcriptWindow';
import { useTranscriptWindow } from '../views/console/useTranscriptWindow';

const TRANSCRIPT_PAGE_ROWS = 80;
const EAGER_MEDIA_ROWS = 12;

function isLiveTurn(status: string): boolean {
  return /in[\s_-]?progress|running|wait|pending|active/i.test(status);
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

  const loadOlder = () => {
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
    followBottom.current = false;
    window.loadOlder();
  };

  // Prepending older rows must not move the row the reader was looking at.
  useLayoutEffect(() => {
    const pending = pendingAnchor.current;
    if (!pending || !scrollRef.current) return;
    pendingAnchor.current = null;
    const row = findRow(pending.itemId);
    if (!row) return;
    scrollRef.current.scrollTop += row.getBoundingClientRect().top - pending.top;
  }, [window.start, window.end]);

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
        }}
      >
        <div className="transcript-body">
        {window.hiddenOlder > 0 ? (
          <div className="transcript-window-bar" data-hidden-turns={window.hiddenOlderTurns}>
            <button
              type="button"
              className="show-more"
              onClick={loadOlder}
              title={t('console.transcript.loadOlder', {
                count: Math.min(TRANSCRIPT_PAGE_ROWS, window.hiddenOlder),
                hidden: window.hiddenOlder,
              })}
            >
              <span>{t('console.transcript.loadOlder', {
                count: Math.min(TRANSCRIPT_PAGE_ROWS, window.hiddenOlder),
                hidden: window.hiddenOlder,
              })}</span>
            </button>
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
              className="show-more"
              onClick={() => {
                followBottom.current = false;
                window.loadNewer();
              }}
              title={t('console.transcript.loadNewer', { count: window.hiddenNewer })}
            >
              <span>{t('console.transcript.loadNewer', { count: window.hiddenNewer })}</span>
            </button>
            <button type="button" className="show-more" onClick={window.latest}>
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
