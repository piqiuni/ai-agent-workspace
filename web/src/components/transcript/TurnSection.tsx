import { memo } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { AcpUsage, MediaRef } from '../../lib/api';
import type { TranscriptStore, TurnView } from '../../lib/transcriptStore';
import { TranscriptItem, collectMedia } from '../TranscriptItem';
import { TurnFooterBar, isLiveTurnStatus } from './TurnFooterBar';
import { useT } from '../../i18n/store';

function normalizeItemType(type: string): string {
  return type.toLowerCase().replace(/[_\s-]/g, '');
}

function isUserMessageItem(type: string): boolean {
  return normalizeItemType(type) === 'usermessage';
}

function isAgentMessageItem(type: string): boolean {
  return normalizeItemType(type) === 'agentmessage';
}

function isErrorItem(type: string): boolean {
  return normalizeItemType(type) === 'error';
}

function hasVisibleAgentMessage(item: { text?: string | null; media?: readonly unknown[]; raw?: unknown }): boolean {
  return Boolean((item.text ?? '').trim()) || collectMedia(item as Parameters<typeof collectMedia>[0]).length > 0;
}

function isActivityItem(type: string): boolean {
  // Everything that is not an actual user/agent reply or error banner is
  // intermediate activity: reasoning, commands, tool calls, diffs, media, plans.
  return !isUserMessageItem(type) && !isAgentMessageItem(type) && !isErrorItem(type);
}

function isToolUsageItem(type: string): boolean {
  const normalized = normalizeItemType(type);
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

export interface TurnSectionProps {
  sessionId?: string | null;
  turnId: string;
  turnView: TurnView;
  itemIds: readonly string[];
  store: TranscriptStore;
  showActivity: boolean;
  isActivityExpanded: boolean;
  isToolsCollapsed: boolean;
  isEagerMediaTurn: boolean;
  fallbackUsage: AcpUsage | null;
  onToggleActivity: (turnId: string) => void;
  onToggleTools: (turnId: string) => void;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
  onOpenSwarm?: () => void;
  onForkTurn?: (turnId: string) => void;
}

/**
 * Memoized single-turn transcript renderer so typing in Composer, scrolling
 * active-turn highlights, or SSE usage heartbeats never re-render hundreds of
 * historical turns or re-parse their Markdown trees.
 */
export const TurnSection = memo(function TurnSection({
  sessionId = null,
  turnId,
  turnView,
  itemIds,
  store,
  showActivity,
  isActivityExpanded,
  isToolsCollapsed,
  isEagerMediaTurn,
  fallbackUsage,
  onToggleActivity,
  onToggleTools,
  onOpenFile,
  onOpenMedia,
  onOpenSwarm,
  onForkTurn,
}: TurnSectionProps) {
  const { t } = useT();
  const isLive = isLiveTurnStatus(turnView.status);

  let hiddenActivityCount = 0;
  let toolCount = 0;
  let hasError = false;
  let finalAgentItemId: string | null = null;
  const visibleAgentIds: string[] = [];
  for (const itemId of turnView.itemIds) {
    const item = store.getItem(itemId);
    if (!item) continue;
    if (isAgentMessageItem(item.type)) {
      if (hasVisibleAgentMessage(item)) {
        visibleAgentIds.push(itemId);
        finalAgentItemId = itemId;
      }
    } else if (isErrorItem(item.type)) {
      hasError = true;
    } else if (isToolUsageItem(item.type)) {
      toolCount += 1;
    } else if (isActivityItem(item.type)) {
      hiddenActivityCount += 1;
    }
  }
  const hasFinalReply = finalAgentItemId !== null;
  // Option A (#3): in completed turns, treat earlier narration AgentMessages
  // before the final reply as intermediate process items so they fold cleanly.
  const intermediateAgentIds =
    !isLive && visibleAgentIds.length > 1
      ? new Set(visibleAgentIds.slice(0, -1))
      : new Set<string>();
  hiddenActivityCount += intermediateAgentIds.size;

  const totalProcessCount = hiddenActivityCount + toolCount;
  const shouldUnifiedFoldCompleted = !isLive && hasFinalReply && totalProcessCount > 0;
  const unifiedExpanded = showActivity || isActivityExpanded;
  const liveOrIncompleteExpanded = showActivity || isActivityExpanded;
  const windowedItemIds = new Set(itemIds);

  const visibleItemIds = shouldUnifiedFoldCompleted
    ? turnView.itemIds.filter((itemId) => {
        const item = store.getItem(itemId);
        if (!item) return false;
        if (isAgentMessageItem(item.type) && !hasVisibleAgentMessage(item)) {
          return false;
        }
        if (intermediateAgentIds.has(itemId)) {
          return unifiedExpanded;
        }
        if (
          isUserMessageItem(item.type) ||
          isAgentMessageItem(item.type) ||
          isErrorItem(item.type)
        ) {
          // A window boundary can cut a long turn before its final reply. Keep
          // every conversational message in the turn even when process rows are
          // outside the current slice.
          return true;
        }
        return (
          unifiedExpanded &&
          windowedItemIds.has(itemId) &&
          (isToolUsageItem(item.type) || isActivityItem(item.type))
        );
      })
    : itemIds.filter((itemId) => {
    const item = store.getItem(itemId);
    if (!item) return true;
    if (!isLive && isAgentMessageItem(item.type) && !hasVisibleAgentMessage(item)) {
      return false;
    }
    if (isLive) {
      // Stream intermediate thinking & tool steps live while the turn runs.
      if (isToolUsageItem(item.type) || isActivityItem(item.type)) {
        return !isToolsCollapsed;
      }
      return true;
    }
    if (isToolUsageItem(item.type)) return !isToolsCollapsed;
    if (liveOrIncompleteExpanded) return true;
    return !isActivityItem(item.type);
  });

  const eager = isLive || isEagerMediaTurn;

  let splitIndex = visibleItemIds.findIndex((itemId) => {
    const item = store.getItem(itemId);
    return !item || !isUserMessageItem(item.type);
  });
  if (splitIndex < 0) splitIndex = visibleItemIds.length;
  const leadingItems = visibleItemIds.slice(0, splitIndex);
  const trailingItems = visibleItemIds.slice(splitIndex);

  const processDetail =
    toolCount > 0 && hiddenActivityCount > 0
      ? t('console.transcript.processDetailBoth', {
          tools: toolCount,
          activity: hiddenActivityCount,
        })
      : toolCount > 0
        ? t('console.transcript.processDetailTools', { tools: toolCount })
        : t('console.transcript.processDetailActivity', {
            activity: hiddenActivityCount,
          });

  const renderItem = (itemId: string) => (
    <TranscriptItem
      key={itemId}
      id={itemId}
      store={store}
      sessionId={sessionId}
      timestampMs={turnView.startedAt ?? turnView.completedAt ?? null}
      showAgentHeader={false}
      onOpenFile={onOpenFile}
      onOpenMedia={onOpenMedia}
      onOpenSwarm={onOpenSwarm}
      eagerMedia={eager}
    />
  );

  const foldControls = shouldUnifiedFoldCompleted ? (
    !showActivity ? (
      <div className="turn-activity turn-activity--before-reply">
        <button
          type="button"
          className="activity-fold turn-process-fold"
          aria-expanded={unifiedExpanded}
          data-turn-process-fold={unifiedExpanded ? 'expanded' : 'collapsed'}
          onClick={() => onToggleActivity(turnView.id)}
        >
          {unifiedExpanded ? (
            <ChevronDown size={13} aria-hidden="true" className="turn-process-fold__icon" />
          ) : (
            <ChevronRight size={13} aria-hidden="true" className="turn-process-fold__icon" />
          )}
          <span>
            {unifiedExpanded
              ? t('console.transcript.processExpanded', {
                  total: totalProcessCount,
                  detail: processDetail,
                })
              : t('console.transcript.processFolded', {
                  total: totalProcessCount,
                  detail: processDetail,
                })}
          </span>
        </button>
      </div>
    ) : null
  ) : totalProcessCount > 0 ? (
    <div className="turn-activity">
      {!isLive && hiddenActivityCount > 0 && !showActivity ? (
        <button
          type="button"
          className="activity-fold"
          onClick={() => onToggleActivity(turnView.id)}
        >
          {t('console.transcript.activityCount', { count: hiddenActivityCount })}
          <span aria-hidden="true">·</span>
          {liveOrIncompleteExpanded
            ? t('console.transcript.hideActivity')
            : t('console.transcript.showActivity')}
        </button>
      ) : null}
      {toolCount > 0 ? (
        <button
          type="button"
          className="activity-fold turn-tools-fold"
          aria-pressed={!isToolsCollapsed}
          onClick={() => onToggleTools(turnView.id)}
        >
          {t('console.transcript.toolCount', { count: toolCount })}
          <span aria-hidden="true">·</span>
          {isToolsCollapsed
            ? t('console.transcript.showTools')
            : t('console.transcript.hideTools')}
        </button>
      ) : null}
    </div>
  ) : null;

  return (
    <section
      className="turn"
      id={`turn-${turnId}`}
      data-turn-id={turnId}
      data-source-session={sessionId ?? ''}
    >
      <div className="turn-items">
        {leadingItems.map(renderItem)}
        {foldControls}
        {trailingItems.map(renderItem)}
      </div>

      {hasFinalReply || hasError ? (
        <TurnFooterBar
          sessionId={sessionId}
          turn={turnView}
          store={store}
          fallbackUsage={fallbackUsage}
          onForkTurn={onForkTurn}
        />
      ) : null}
    </section>
  );
});
