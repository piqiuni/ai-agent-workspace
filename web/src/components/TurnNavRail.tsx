import { useMemo, useRef, useState } from 'react';
import type { TranscriptStore, TurnView } from '../lib/transcriptStore';
import {
  computeTurnTickGeometry,
  extractTurnNavNodes,
  resolveActiveTurnId,
  sanitizeTurnPreview,
  type TurnNavNode,
  type TurnTickGeometry,
  type TurnViewportRect,
} from '../lib/turnNavRail';
import { useT } from '../i18n/store';

export {
  computeTurnTickGeometry,
  extractTurnNavNodes,
  resolveActiveTurnId,
  sanitizeTurnPreview,
  type TurnNavNode,
  type TurnTickGeometry,
  type TurnViewportRect,
};

export interface TurnNavRailProps {
  structure: readonly TurnView[];
  store: Pick<TranscriptStore, 'getItem'>;
  activeTurnId: string | null;
  onJumpToTurn: (turnId: string) => void;
}

export function TurnNavRail({
  structure,
  store,
  activeTurnId,
  onJumpToTurn,
}: TurnNavRailProps) {
  const { t } = useT();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [previewTop, setPreviewTop] = useState<number>(0);
  const railRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const nodes = useMemo(
    () =>
      extractTurnNavNodes(structure, store, (index) =>
        t('console.transcript.turn', { index }),
      ),
    [structure, store, t],
  );

  if (nodes.length < 2) return null;

  const activeIndex = Math.max(
    0,
    activeTurnId ? nodes.findIndex((node) => node.id === activeTurnId) : nodes.length - 1,
  );
  const hoveredNode =
    hoveredIndex === null ? null : (nodes[hoveredIndex] ?? null);

  const updatePreviewAnchor = (index: number, button: HTMLButtonElement | null) => {
    setHoveredIndex(index);
    const rail = railRef.current;
    if (!rail || !button) return;
    const railRect = rail.getBoundingClientRect();
    const btnRect = button.getBoundingClientRect();
    const centerY = btnRect.top - railRect.top + btnRect.height / 2;
    const maxY = Math.max(24, railRect.height - 24);
    setPreviewTop(Math.max(20, Math.min(maxY, centerY)));
  };

  return (
    <nav
      ref={railRef}
      className="turn-nav-rail"
      aria-label={t('console.transcript.turnNavRail')}
      data-testid="turn-nav-rail"
      onMouseLeave={() => setHoveredIndex(null)}
    >
      <div ref={listRef} className="turn-nav-rail__list">
        {nodes.map((node, index) => {
          const geometry = computeTurnTickGeometry(index, hoveredIndex, activeIndex);
          const isActive = index === activeIndex;
          return (
            <button
              key={node.id}
              type="button"
              className={`turn-nav-rail__tick-btn${isActive ? ' is-active' : ''}`}
              data-turn-nav-id={node.id}
              data-turn-nav-index={node.displayIndex}
              data-tick-tone={geometry.tone}
              aria-label={t('console.transcript.jump', { index: node.displayIndex })}
              aria-current={isActive ? 'true' : undefined}
              onMouseEnter={(event) => updatePreviewAnchor(index, event.currentTarget)}
              onFocus={(event) => updatePreviewAnchor(index, event.currentTarget)}
              onBlur={() => setHoveredIndex(null)}
              onClick={() => onJumpToTurn(node.id)}
            >
              <span
                className={`turn-nav-rail__tick turn-nav-rail__tick--${geometry.tone}`}
                style={{
                  width: `${geometry.widthPx}px`,
                  height: `${geometry.heightPx}px`,
                }}
              />
            </button>
          );
        })}
      </div>

      {hoveredNode ? (
        <div
          className="turn-nav-rail__preview"
          role="tooltip"
          data-testid="turn-nav-preview"
          style={{ top: `${previewTop}px` }}
        >
          <div className="turn-nav-rail__preview-meta">
            <span className="turn-nav-rail__preview-index">
              #{hoveredNode.displayIndex}
            </span>
            <span className="turn-nav-rail__preview-total">
              {hoveredNode.displayIndex} / {nodes.length}
            </span>
          </div>
          <p className="turn-nav-rail__preview-text">{hoveredNode.preview}</p>
        </div>
      ) : null}
    </nav>
  );
}
