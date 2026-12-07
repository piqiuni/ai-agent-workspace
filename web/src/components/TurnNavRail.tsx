import { memo, useMemo, useRef, useState } from 'react';
import type { TranscriptStore, TurnView } from '../lib/transcriptStore';
import {
  TURN_NAV_MAX_VISIBLE,
  computeTurnNavWindow,
  computeTurnTickGeometry,
  extractTurnNavNodes,
  resolveActiveTurnId,
  sanitizeTurnPreview,
  type TurnNavNode,
  type TurnNavWindow,
  type TurnTickGeometry,
  type TurnViewportRect,
} from '../lib/turnNavRail';
import { useT } from '../i18n/store';

export {
  TURN_NAV_MAX_VISIBLE,
  computeTurnNavWindow,
  computeTurnTickGeometry,
  extractTurnNavNodes,
  resolveActiveTurnId,
  sanitizeTurnPreview,
  type TurnNavNode,
  type TurnNavWindow,
  type TurnTickGeometry,
  type TurnViewportRect,
};

export interface TurnNavRailProps {
  structure: readonly TurnView[];
  store: Pick<TranscriptStore, 'getItem'>;
  activeTurnId: string | null;
  onJumpToTurn: (turnId: string) => void;
  revealed?: boolean;
  maxVisible?: number;
}

export const TurnNavRail = memo(function TurnNavRail({
  structure,
  store,
  activeTurnId,
  onJumpToTurn,
  revealed = false,
  maxVisible = TURN_NAV_MAX_VISIBLE,
}: TurnNavRailProps) {
  const { t } = useT();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [pointerInside, setPointerInside] = useState(false);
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

  const foundIndex = activeTurnId
    ? nodes.findIndex((node) => node.id === activeTurnId)
    : nodes.length - 1;
  const activeIndex = foundIndex >= 0 ? foundIndex : nodes.length - 1;
  const navWindow = computeTurnNavWindow(nodes, activeIndex, maxVisible);
  const hoveredNode =
    hoveredIndex === null ? null : (nodes[hoveredIndex] ?? null);
  const isVisible = revealed || pointerInside || hoveredIndex !== null;

  const updatePreviewAnchor = (globalIndex: number, button: HTMLButtonElement | null) => {
    setHoveredIndex(globalIndex);
    const rail = railRef.current;
    if (!rail || !button) return;
    const railRect = rail.getBoundingClientRect();
    const btnRect = button.getBoundingClientRect();
    const centerY = btnRect.top - railRect.top + btnRect.height / 2;
    const maxY = Math.max(24, railRect.height - 24);
    setPreviewTop(Math.max(20, Math.min(maxY, centerY)));
  };

  const listClassName = [
    'turn-nav-rail__list',
    navWindow.hasBefore ? 'has-before' : '',
    navWindow.hasAfter ? 'has-after' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <nav
      ref={railRef}
      className={`turn-nav-rail${isVisible ? ' is-visible' : ''}`}
      aria-label={t('console.transcript.turnNavRail')}
      data-testid="turn-nav-rail"
      data-rail-visible={isVisible ? 'true' : 'false'}
      data-window-start={navWindow.startIndex}
      data-window-end={navWindow.endIndex}
      data-total-turns={navWindow.total}
      data-has-before={navWindow.hasBefore ? 'true' : 'false'}
      data-has-after={navWindow.hasAfter ? 'true' : 'false'}
      onMouseEnter={() => setPointerInside(true)}
      onMouseLeave={() => {
        setPointerInside(false);
        setHoveredIndex(null);
      }}
    >
      <div ref={listRef} className={listClassName}>
        {navWindow.hasBefore ? (
          <span
            className="turn-nav-rail__edge-hint"
            data-turn-nav-edge="top"
            title={t('console.transcript.turnNavMoreAbove', {
              count: navWindow.hiddenBefore,
            })}
            aria-hidden="true"
          />
        ) : null}
        {navWindow.items.map((node) => {
          const globalIndex = node.turnIndex;
          const geometry = computeTurnTickGeometry(globalIndex, hoveredIndex, activeIndex);
          const isActive = globalIndex === activeIndex;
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
              onMouseEnter={(event) => updatePreviewAnchor(globalIndex, event.currentTarget)}
              onFocus={(event) => {
                setPointerInside(true);
                updatePreviewAnchor(globalIndex, event.currentTarget);
              }}
              onBlur={() => {
                setPointerInside(false);
                setHoveredIndex(null);
              }}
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
        {navWindow.hasAfter ? (
          <span
            className="turn-nav-rail__edge-hint"
            data-turn-nav-edge="bottom"
            title={t('console.transcript.turnNavMoreBelow', {
              count: navWindow.hiddenAfter,
            })}
            aria-hidden="true"
          />
        ) : null}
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
});
