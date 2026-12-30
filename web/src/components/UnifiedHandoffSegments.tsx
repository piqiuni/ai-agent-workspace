import * as React from 'react';
import { memo, useMemo, useState } from 'react';
import type { MediaRef, TurnLinkRecord, TurnLinkSegment } from '../lib/api';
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

  const activeIdx = segments.findIndex(
    (entry) => entry.active || (currentSessionId && entry.link.sessionId === currentSessionId),
  );
  if (activeIdx < 0) return null;

  if (position === 'before') {
    if (activeIdx === 0) return null;
    const activeSegment = segments[activeIdx]!;
    const activeTurnIds = new Set(activeSegment.turns.map((turn) => turn.id));
    const prior = segments.slice(0, activeIdx).map((seg, idx, arr) => {
      const nextCreatedAt = idx < arr.length - 1 ? arr[idx + 1]!.link.createdAt : activeSegment.link.createdAt;
      const dedupedTurns = seg.turns.filter((turn) => {
        if (activeTurnIds.has(turn.id)) return false;
        const turnTs = turn.completedAt ?? turn.startedAt ?? null;
        if (nextCreatedAt && turnTs && turnTs > nextCreatedAt && seg.link.sessionId === activeSegment.link.sessionId) {
          return false;
        }
        return true;
      });
      return { ...seg, turns: dedupedTurns };
    });
    let cumulativeTurns = 0;

    return (
      <div className="unified-handoff-segments unified-handoff-segments--before">
        {prior.map((segment, index) => {
          const prevSegment = index > 0 ? prior[index - 1]! : null;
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
          fromProvider={prior[prior.length - 1]!.link.provider}
          toProvider={activeSegment.link.provider}
          link={activeSegment.link}
          carriedTurns={cumulativeTurns}
          onSelectSegment={onSelectSegment}
        />
      </div>
    );
  }

  if (activeIdx >= segments.length - 1) return null;
  const trailing = segments.slice(activeIdx + 1);
  return (
    <div className="unified-handoff-segments unified-handoff-segments--after">
      {trailing.map((segment, index) => {
        const prevSegment = index === 0 ? segments[activeIdx]! : trailing[index - 1]!;
        const priorTotal = segments
          .slice(0, activeIdx + 1 + index)
          .reduce((acc, item) => acc + item.turns.length, 0);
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
