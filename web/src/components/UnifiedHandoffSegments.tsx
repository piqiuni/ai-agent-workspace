import * as React from 'react';
import { memo, useMemo, useState } from 'react';
import type { MediaRef, TurnLinkRecord, TurnLinkSegment } from '../lib/api';
import { partitionHandoffTimeline } from '../lib/handoffTimeline';
import { TranscriptStore } from '../lib/transcriptStore';
import { ProviderSwitchMarker } from './ProviderSwitchMarker';
import { TurnSection } from './transcript/TurnSection';

export interface UnifiedHandoffSegmentsProps {
  position: 'before' | 'after';
  segments: readonly TurnLinkSegment[];
  currentSessionId?: string | null;
  showActivity: boolean;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
  onSelectSegment?: (link: TurnLinkRecord) => void;
}

const SegmentTurnList = memo(function SegmentTurnList({
  segment,
  showActivity,
  onOpenFile,
  onOpenMedia,
}: {
  segment: TurnLinkSegment;
  showActivity: boolean;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
}) {
  const [expandedTurns, setExpandedTurns] = useState<Set<string>>(() => new Set());
  const [collapsedTools, setCollapsedTools] = useState<Set<string>>(() => new Set());

  const { store, structure } = useMemo(() => {
    const nextStore = new TranscriptStore();
    nextStore.reset(segment.turns);
    return { store: nextStore, structure: nextStore.getStructure() };
  }, [segment.turns]);

  const toggleTurn = (turnId: string) => {
    setExpandedTurns((prev) => {
      const next = new Set(prev);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  };

  const toggleTools = (turnId: string) => {
    setCollapsedTools((prev) => {
      const next = new Set(prev);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  };

  if (structure.length === 0) return null;

  return (
    <div
      className="unified-handoff-segment__turns"
      data-segment-session={segment.link.sessionId}
      data-segment-provider={segment.link.provider}
      data-source-host={segment.link.hostId}
    >
      {structure.map((turnView) => (
        <TurnSection
          key={`${segment.link.id}:${turnView.id}`}
          sessionId={segment.link.sessionId}
          turnId={turnView.id}
          turnView={turnView}
          itemIds={turnView.itemIds}
          store={store}
          showActivity={showActivity}
          isActivityExpanded={expandedTurns.has(turnView.id)}
          isToolsCollapsed={collapsedTools.has(turnView.id)}
          isEagerMediaTurn={false}
          fallbackUsage={null}
          onToggleActivity={toggleTurn}
          onToggleTools={toggleTools}
          onOpenFile={onOpenFile}
          onOpenMedia={onOpenMedia}
        />
      ))}
    </div>
  );
});

export function UnifiedHandoffSegments({
  position,
  segments,
  currentSessionId = null,
  showActivity,
  onOpenFile,
  onOpenMedia,
  onSelectSegment,
}: UnifiedHandoffSegmentsProps) {
  if (segments.length <= 1) return null;

  const { activeIdx, beforeSegments, afterSegments } = partitionHandoffTimeline(
    segments,
    currentSessionId,
  );
  if (activeIdx < 0) return null;
  const activeSegment = segments[activeIdx]!;

  if (position === 'before') {
    if (beforeSegments.length === 0) return null;
    let cumulativeTurns = 0;

    return (
      <div className="unified-handoff-segments unified-handoff-segments--before">
        {beforeSegments.map((segment, index) => {
          const prevSegment = index > 0 ? beforeSegments[index - 1]! : null;
          const carriedBeforeThis = cumulativeTurns;
          cumulativeTurns += segment.turns.length;
          return (
            <React.Fragment key={segment.link.id}>
              {prevSegment ? (
                <ProviderSwitchMarker
                  fromProvider={prevSegment.link.provider}
                  toProvider={segment.link.provider}
                  link={segment.link}
                  carriedTurns={carriedBeforeThis}
                  onSelectSegment={onSelectSegment}
                />
              ) : null}
              <SegmentTurnList
                segment={segment}
                showActivity={showActivity}
                onOpenFile={onOpenFile}
                onOpenMedia={onOpenMedia}
              />
            </React.Fragment>
          );
        })}
        <ProviderSwitchMarker
          fromProvider={beforeSegments[beforeSegments.length - 1]!.link.provider}
          toProvider={activeSegment.link.provider}
          link={activeSegment.link}
          carriedTurns={cumulativeTurns}
          onSelectSegment={onSelectSegment}
        />
      </div>
    );
  }

  if (afterSegments.length === 0) return null;
  let runningTotal = beforeSegments.reduce((acc, item) => acc + item.turns.length, 0) + activeSegment.turns.length;
  return (
    <div className="unified-handoff-segments unified-handoff-segments--after">
      {afterSegments.map((segment, index) => {
        const prevSegment = index === 0 ? activeSegment : afterSegments[index - 1]!;
        const priorTotal = runningTotal;
        runningTotal += segment.turns.length;
        return (
          <React.Fragment key={segment.link.id}>
            <ProviderSwitchMarker
              fromProvider={prevSegment.link.provider}
              toProvider={segment.link.provider}
              link={segment.link}
              carriedTurns={priorTotal}
              onSelectSegment={onSelectSegment}
            />
            <SegmentTurnList
              segment={segment}
              showActivity={showActivity}
              onOpenFile={onOpenFile}
              onOpenMedia={onOpenMedia}
            />
          </React.Fragment>
        );
      })}
    </div>
  );
}
