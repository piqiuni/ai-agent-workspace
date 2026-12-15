import {
  useEffect,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';

export interface ConsoleNavigationController {
  drawerOpen: boolean;
  setDrawerOpen: Dispatch<SetStateAction<boolean>>;
  railCollapsed: boolean;
  setRailCollapsed: Dispatch<SetStateAction<boolean>>;
  compactHeader: boolean;
}

export const COMPACT_HEADER_MAX_WIDTH = 1023;
const COMPACT_HEADER_QUERY = `(max-width: ${COMPACT_HEADER_MAX_WIDTH}px)`;

export function useConsoleNavigation({
  onNarrowArtifact,
  enableCtrlKSearch = true,
}: {
  onNarrowArtifact: () => void;
  enableCtrlKSearch?: boolean;
}): ConsoleNavigationController {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [compactHeader, setCompactHeader] = useState(() =>
    window.matchMedia(COMPACT_HEADER_QUERY).matches,
  );
  const [focusDrawerSearch, setFocusDrawerSearch] = useState(false);

  useEffect(() => {
    const media = window.matchMedia('(min-width: 1024px)');
    const onChange = () => {
      if (!media.matches) onNarrowArtifact();
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const media = window.matchMedia(COMPACT_HEADER_QUERY);
    const sync = () => setCompactHeader(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  // Legacy Ctrl/Cmd+K rail-search fallback when Command Palette is not owning Ctrl/Cmd+K.
  useEffect(() => {
    if (!enableCtrlKSearch) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.shiftKey ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'k'
      ) {
        return;
      }
      event.preventDefault();
      const rail = document.querySelector<HTMLElement>(
        'aside.rail:not(.rail--drawer)',
      );
      const visibleRail = rail && rail.getClientRects().length ? rail : null;
      const drawer = document.querySelector<HTMLElement>('aside.rail--drawer');
      const input = (visibleRail ?? drawer)?.querySelector<HTMLInputElement>(
        'input[data-rail-search="true"], input[type="search"]',
      );
      if (input) {
        input.focus();
        input.select();
        return;
      }
      if (!visibleRail) {
        setDrawerOpen(true);
        setFocusDrawerSearch(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enableCtrlKSearch]);

  useEffect(() => {
    if (!focusDrawerSearch || !drawerOpen) return;
    const input = document.querySelector<HTMLInputElement>(
      'aside.rail--drawer input[data-rail-search="true"], aside.rail--drawer input[type="search"]',
    );
    input?.focus();
    input?.select();
    setFocusDrawerSearch(false);
  }, [drawerOpen, focusDrawerSearch]);

  return {
    drawerOpen,
    setDrawerOpen,
    railCollapsed,
    setRailCollapsed,
    compactHeader,
  };
}
