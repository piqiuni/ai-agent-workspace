import { memo } from 'react';
import type { AcpUsage, MediaRef } from '../../lib/api';
import type { TranscriptStore, TurnView } from '../../lib/transcriptStore';
import { TranscriptItem } from '../TranscriptItem';
import { TurnFooterBar, isLiveTurnStatus } from './TurnFooterBar';
import { useT } from '../../i18n/store';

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
  const expanded = showActivity || isActivityExpanded;

  let hiddenActivityCount = 0;
  let toolCount = 0;
  for (const itemId of turnView.itemIds) {
    const item = store.getItem(itemId);
    if (!item) continue;
    if (isToolUsageItem(item.type)) {
      toolCount += 1;
    } else if (isActivityItem(item.type)) {
      hiddenActivityCount += 1;
    }
  }

  const visibleItemIds = itemIds.filter((itemId) => {
    const item = store.getItem(itemId);
    if (!item) return true;
    if (isToolUsageItem(item.type)) return !isToolsCollapsed;
    if (expanded) return true;
    return !isActivityItem(item.type);
  });

  const eager = isLiveTurnStatus(turnView.status) || isEagerMediaTurn;

  return (
    <section
      className="turn"
      id={`turn-${turnId}`}
      data-turn-id={turnId}
    >
      {hiddenActivityCount > 0 || toolCount > 0 ? (
        <div className="turn-activity">
          {hiddenActivityCount > 0 && !showActivity ? (
            <button
              type="button"
              className="activity-fold"
              onClick={() => onToggleActivity(turnView.id)}
            >
              {t('console.transcript.activityCount', { count: hiddenActivityCount })}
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
      ) : null}

      <div className="turn-items">
        {visibleItemIds.map((itemId) => (
          <TranscriptItem
            key={itemId}
            id={itemId}
            store={store}
            onOpenFile={onOpenFile}
            onOpenMedia={onOpenMedia}
            onOpenSwarm={onOpenSwarm}
            eagerMedia={eager}
          />
        ))}
      </div>

      <TurnFooterBar
        sessionId={sessionId}
        turn={turnView}
        store={store}
        fallbackUsage={fallbackUsage}
        onForkTurn={onForkTurn}
      />
    </section>
  );
});
