import { useEffect, useRef, useState } from 'react';
import type { ApprovalDecision, ApprovalEvent, MediaRef } from '../lib/api';
import type { TranscriptStore, TurnView } from '../lib/transcriptStore';
import { ApprovalRow, TranscriptItem } from './TranscriptItem';
import { EmptyState } from './ui';
import { useT } from '../i18n/store';

export function Transcript({
  structure,
  store,
  approvals,
  approvalBusyId,
  onApprovalDecision,
  showActivity,
  onOpenFile,
  onOpenMedia,
}: {
  structure: TurnView[];
  store: TranscriptStore;
  approvals: ApprovalEvent[];
  approvalBusyId: string | null;
  onApprovalDecision: (approval: ApprovalEvent, decision: ApprovalDecision) => void;
  showActivity: boolean;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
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

  // Opening a session should land on the newest message, and replies that
  // stream in while the reader is already at the bottom keep following it.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    if (structure.length === 0) {
      followBottom.current = true;
      return;
    }
    if (followBottom.current) node.scrollTop = node.scrollHeight;
  }, [structure]);

  if (structure.length === 0 && approvals.length === 0) {
    return (
      <div className="transcript-empty">
        <EmptyState>{t('console.transcript.empty')}</EmptyState>
      </div>
    );
  }

  return (
    <div className="transcript-frame">
      {structure.length > 3 ? (
        <div className="transcript-jump">
          {structure.map((turn, index) => (
            <button
              type="button"
              key={turn.id}
              aria-label={t('console.transcript.jump', { index: index + 1 })}
              title={t('console.transcript.turn', { index: index + 1 })}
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
        {structure.map((turn) => (
          <section className="turn" id={`turn-${turn.id}`} key={turn.id}>
            {(() => {
              const expanded = showActivity || expandedTurns.has(turn.id);
              const hidden = turn.itemIds.filter((itemId) => {
                const item = store.getItem(itemId);
                return item && isActivityItem(item.type) && !isToolUsageItem(item.type);
              });
              const toolCount = turn.itemIds.filter((itemId) => {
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
                      onClick={() => toggleTurn(turn.id)}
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
                      aria-pressed={!collapsedTools.has(turn.id)}
                      onClick={() => toggleTools(turn.id)}
                    >
                      {t('console.transcript.toolCount', { count: toolCount })}
                      <span aria-hidden="true">·</span>
                      {collapsedTools.has(turn.id)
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
                  if (isToolUsageItem(item.type)) return !collapsedTools.has(turn.id);
                  if (showActivity || expandedTurns.has(turn.id)) return true;
                  return !isActivityItem(item.type);
                })
                .map((itemId) => (
                  <TranscriptItem
                    key={itemId}
                    id={itemId}
                    store={store}
                    onOpenFile={onOpenFile}
                    onOpenMedia={onOpenMedia}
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
