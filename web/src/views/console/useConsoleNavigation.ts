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
  railMode: 'projects' | 'sessions';
  setRailMode: Dispatch<SetStateAction<'projects' | 'sessions'>>;
  compactHeader: boolean;
}

export function useConsoleNavigation({
  onNarrowArtifact,
}: {
  onNarrowArtifact: () => void;
}): ConsoleNavigationController {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [railMode, setRailMode] = useState<'projects' | 'sessions'>('projects');
  const [compactHeader, setCompactHeader] = useState(() =>
    window.matchMedia('(max-width: 639px)').matches,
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
    const media = window.matchMedia('(max-width: 639px)');
    const sync = () => setCompactHeader(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  // One global owner for Ctrl/Cmd+K: focus the visible rail, or open the
  // drawer first when the rail is hidden at narrow and tablet widths.
  useEffect(() => {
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
        'input[aria-label="Search sessions"]',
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
  }, []);

  useEffect(() => {
    if (!focusDrawerSearch || !drawerOpen) return;
    const input = document.querySelector<HTMLInputElement>(
      'aside.rail--drawer input[aria-label="Search sessions"]',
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
    railMode,
    setRailMode,
    compactHeader,
  };
}
