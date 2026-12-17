import { useEffect, type RefObject } from 'react';

/** Rail and inspector resizing can move the active tab outside its scrollport. */
export function useRevealWorkspaceTab(
  navRef: RefObject<HTMLElement | null>,
  activeId: string | null,
  compact: boolean,
  count: number,
) {
  useEffect(() => {
    const strip = navRef.current?.querySelector<HTMLElement>('.workspace-tabs__scroll');
    if (!strip || compact || !activeId) return;
    const reveal = () => {
      const active = strip.querySelector<HTMLElement>('.workspace-tab.is-active');
      if (!active || !strip.clientWidth) return;
      const bounds = strip.getBoundingClientRect();
      const tab = active.getBoundingClientRect();
      if (tab.left < bounds.left) strip.scrollLeft += tab.left - bounds.left;
      else if (tab.right > bounds.right) strip.scrollLeft += tab.right - bounds.right;
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [navRef, activeId, compact, count]);
}
