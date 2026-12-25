import type { TranscriptStore, TurnView } from './transcriptStore';

export interface TurnNavNode {
  id: string;
  turnIndex: number;
  displayIndex: number;
  preview: string;
  /** Exact original Markdown / source text preserved for copy fidelity. */
  rawPrompt?: string;
  isUserPrompt?: boolean;
}

export interface TurnTickGeometry {
  widthPx: number;
  heightPx: number;
  tone: 'active' | 'hover' | 'near' | 'base';
}

export interface TurnViewportRect {
  id: string;
  top: number;
  bottom: number;
}

export const TURN_NAV_MAX_VISIBLE = 20;

export interface TurnNavWindow {
  items: TurnNavNode[];
  startIndex: number;
  endIndex: number;
  hasBefore: boolean;
  hasAfter: boolean;
  hiddenBefore: number;
  hiddenAfter: number;
  total: number;
}

/**
 * Keep the floating turn navigator compact on long (50-600+ turn) sessions by
 * centering a sliding window of at most `maxVisible` (default 20) ticks around
 * the active viewport turn.
 */
export function computeTurnNavWindow(
  nodes: readonly TurnNavNode[],
  activeIndex: number,
  maxVisible = TURN_NAV_MAX_VISIBLE,
): TurnNavWindow {
  const total = nodes.length;
  const cap = Math.max(1, Math.trunc(maxVisible));
  if (total <= cap) {
    return {
      items: [...nodes],
      startIndex: 0,
      endIndex: total,
      hasBefore: false,
      hasAfter: false,
      hiddenBefore: 0,
      hiddenAfter: 0,
      total,
    };
  }
  const clampedActive = Math.max(0, Math.min(total - 1, Math.trunc(activeIndex)));
  const half = Math.floor(cap / 2);
  const startIndex = Math.max(0, Math.min(total - cap, clampedActive - half));
  const endIndex = startIndex + cap;
  return {
    items: nodes.slice(startIndex, endIndex),
    startIndex,
    endIndex,
    hasBefore: startIndex > 0,
    hasAfter: endIndex < total,
    hiddenBefore: startIndex,
    hiddenAfter: Math.max(0, total - endIndex),
    total,
  };
}

const PREVIEW_MAX_CHARS = 140;

export function sanitizeTurnPreview(raw: string): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[#>*\-\s]+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > PREVIEW_MAX_CHARS
    ? `${cleaned.slice(0, PREVIEW_MAX_CHARS - 1).trimEnd()}…`
    : cleaned;
}

/**
 * Computes a safe vertical anchor (`top` px) for the TurnNavRail hover preview
 * card so tall cards never clip above or below the rail/viewport container.
 */
export function computePreviewAnchorTop(
  centerY: number,
  containerHeight: number,
  cardHeight = 140,
  margin = 12,
): number {
  if (!Number.isFinite(containerHeight) || containerHeight <= 0) {
    return Math.max(margin, Math.round(centerY));
  }
  const half = Math.max(0, cardHeight) / 2;
  const minTop = Math.min(containerHeight / 2, half + margin);
  const maxTop = Math.max(minTop, containerHeight - half - margin);
  return Math.round(Math.max(minTop, Math.min(maxTop, centerY)));
}

export function extractTurnNavNodes(
  structure: readonly TurnView[],
  store: Pick<TranscriptStore, 'getItem'>,
  fallbackLabel: (index: number) => string,
): TurnNavNode[] {
  return structure.map((turn, turnIndex) => {
    let preview = '';
    let rawPrompt = '';
    let isUserPrompt = false;
    for (const itemId of turn.itemIds) {
      const item = store.getItem(itemId);
      if (!item || !item.text) continue;
      if (item.type === 'userMessage') {
        preview = sanitizeTurnPreview(item.text);
        rawPrompt = item.text;
        isUserPrompt = true;
        if (preview) break;
      }
    }
    if (!preview) {
      for (const itemId of turn.itemIds) {
        const item = store.getItem(itemId);
        if (!item || !item.text) continue;
        if (item.type === 'agentMessage') {
          preview = sanitizeTurnPreview(item.text);
          if (!rawPrompt) rawPrompt = item.text;
          if (preview) break;
        }
      }
    }
    const displayIndex = turnIndex + 1;
    return {
      id: turn.id,
      turnIndex,
      displayIndex,
      preview: preview || fallbackLabel(displayIndex),
      rawPrompt,
      isUserPrompt,
    };
  });
}

export function computeTurnTickGeometry(
  index: number,
  hoveredIndex: number | null,
  activeIndex: number,
): TurnTickGeometry {
  let widthPx = 10;
  let heightPx = 2;
  let tone: TurnTickGeometry['tone'] = 'base';

  if (hoveredIndex !== null) {
    const distance = Math.abs(index - hoveredIndex);
    if (distance === 0) {
      widthPx = 26;
      heightPx = 3;
      tone = 'hover';
    } else if (distance === 1) {
      widthPx = 20;
      heightPx = 2.5;
      tone = 'near';
    } else if (distance === 2) {
      widthPx = 15;
      heightPx = 2;
      tone = 'near';
    } else if (distance === 3) {
      widthPx = 12;
      heightPx = 2;
      tone = 'base';
    }
  }

  if (index === activeIndex) {
    widthPx = Math.max(widthPx, 22);
    heightPx = Math.max(heightPx, 3);
    tone = 'active';
  }

  return { widthPx, heightPx, tone };
}

export function resolveActiveTurnId(
  rects: readonly TurnViewportRect[],
  viewportTop: number,
  viewportHeight: number,
): string | null {
  if (rects.length === 0) return null;
  const anchorY = viewportTop + Math.max(24, Math.min(180, viewportHeight * 0.28));
  let candidate: string | null = null;
  for (const rect of rects) {
    if (rect.top <= anchorY) {
      candidate = rect.id;
    } else {
      break;
    }
  }
  if (candidate) return candidate;
  const viewportBottom = viewportTop + viewportHeight;
  const firstVisible = rects.find(
    (rect) => rect.bottom > viewportTop && rect.top < viewportBottom,
  );
  return firstVisible?.id ?? rects[0]!.id;
}
