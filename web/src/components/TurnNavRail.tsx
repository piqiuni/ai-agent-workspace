import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, List, X } from 'lucide-react';
import type { TranscriptStore, TurnView } from '../lib/transcriptStore';
import { desktopBridge } from '../lib/desktop';
import { extractExactPromptSource } from '../lib/copyFidelity';
import {
  TURN_NAV_MAX_VISIBLE,
  computePreviewAnchorTop,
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
  computePreviewAnchorTop,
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
  /** Changes when switching panes/sessions so floating previews dismiss immediately. */
  paneKey?: string | null;
}

export const TurnNavRail = memo(function TurnNavRail({
  structure,
  store,
  activeTurnId,
  onJumpToTurn,
  revealed = false,
  maxVisible = TURN_NAV_MAX_VISIBLE,
  paneKey = null,
}: TurnNavRailProps) {
  const { t } = useT();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [pointerInside, setPointerInside] = useState(false);
  const [previewTop, setPreviewTop] = useState<number>(0);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const dismissFloating = () => {
    setHoveredIndex(null);
    setPointerInside(false);
    setOutlineOpen(false);
  };

  useEffect(() => {
    dismissFloating();
  }, [paneKey]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onBlur = () => dismissFloating();
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.hidden) dismissFloating();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismissFloating();
    };
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKeyDown);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKeyDown);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, []);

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
  const isVisible = revealed || pointerInside || hoveredIndex !== null || outlineOpen;

  const updatePreviewAnchor = (globalIndex: number, button: HTMLButtonElement | null) => {
    setHoveredIndex(globalIndex);
    const rail = railRef.current;
    if (!rail || !button) return;
    const railRect = rail.getBoundingClientRect();
    const btnRect = button.getBoundingClientRect();
    const centerY = btnRect.top - railRect.top + btnRect.height / 2;
    setPreviewTop(computePreviewAnchorTop(centerY, railRect.height, 96, 12));
  };

  const copyPrompt = (node: TurnNavNode) => {
    const payload = extractExactPromptSource(node.rawPrompt ?? node.preview);
    if (!payload) return;
    void Promise.resolve(desktopBridge.copyText(payload))
      .then(() => {
        setCopiedTurnId(node.id);
        window.setTimeout(() => {
          setCopiedTurnId((cur) => (cur === node.id ? null : cur));
        }, 1400);
      })
      .catch(() => setCopiedTurnId(null));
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
        <button
          type="button"
          className={`turn-nav-rail__outline-btn${outlineOpen ? ' is-active' : ''}`}
          data-testid="turn-nav-outline-toggle"
          aria-expanded={outlineOpen}
          aria-label={t('workspace.turnNav.outlineToggle')}
          title={t('workspace.turnNav.outlineToggle')}
          onClick={() => {
            setHoveredIndex(null);
            setOutlineOpen((open) => !open);
          }}
        >
          <List size={11} aria-hidden="true" />
        </button>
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
              onMouseEnter={(event) => {
                if (!outlineOpen) updatePreviewAnchor(globalIndex, event.currentTarget);
              }}
              onFocus={(event) => {
                setPointerInside(true);
                if (!outlineOpen) updatePreviewAnchor(globalIndex, event.currentTarget);
              }}
              onBlur={() => {
                setHoveredIndex(null);
              }}
              onClick={() => {
                setOutlineOpen(false);
                onJumpToTurn(node.id);
              }}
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

      {outlineOpen ? (
        <div
          className="turn-nav-rail__outline"
          role="dialog"
          aria-label={t('workspace.turnNav.outlineTitle', { count: nodes.length })}
          data-testid="turn-nav-outline"
        >
          <div className="turn-nav-rail__outline-head">
            <span>{t('workspace.turnNav.outlineTitle', { count: nodes.length })}</span>
            <button
              type="button"
              className="turn-nav-rail__copy-btn"
              aria-label={t('common.action.close')}
              title={t('common.action.close')}
              onClick={() => setOutlineOpen(false)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
          <div className="turn-nav-rail__outline-list" role="list">
            {nodes.map((node) => {
              const isActive = node.turnIndex === activeIndex;
              const isCopied = copiedTurnId === node.id;
              return (
                <div
                  key={node.id}
                  role="listitem"
                  className={`turn-nav-rail__outline-row${isActive ? ' is-active' : ''}`}
                  data-outline-turn-id={node.id}
                >
                  <button
                    type="button"
                    className="turn-nav-rail__outline-jump"
                    onClick={() => {
                      setOutlineOpen(false);
                      onJumpToTurn(node.id);
                    }}
                  >
                    <span className="turn-nav-rail__outline-index">#{node.displayIndex}</span>
                    <span className="turn-nav-rail__outline-text">{node.preview}</span>
                  </button>
                  <button
                    type="button"
                    className="turn-nav-rail__copy-btn"
                    data-testid={`turn-nav-copy-${node.displayIndex}`}
                    aria-label={isCopied ? t('workspace.turnNav.copied') : t('workspace.turnNav.copyPrompt')}
                    title={isCopied ? t('workspace.turnNav.copied') : t('workspace.turnNav.copyPrompt')}
                    onClick={() => copyPrompt(node)}
                  >
                    {isCopied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ) : hoveredNode ? (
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
