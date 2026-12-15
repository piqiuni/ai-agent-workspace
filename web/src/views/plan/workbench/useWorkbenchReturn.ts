import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { parseWorkbenchLocation } from './model';

/** Saves only the existing project route; it never selects an Activity or writes project data. */
export function useWorkbenchReturn(
  element: RefObject<HTMLDivElement | null>,
  userId: string,
  projectId: string,
  tab: string,
  loading: boolean,
) {
  const route = `${projectId}:${tab}`;
  const restored = useRef('');
  const storageKey = `pm:workbench-return:${userId}`;
  useLayoutEffect(() => {
    if (loading || !projectId || restored.current === route || !element.current) return;
    let saved = null;
    try { saved = parseWorkbenchLocation(sessionStorage.getItem(storageKey)); } catch { /* optional preference */ }
    if (saved?.projectId === projectId && saved.tab === tab) {
      element.current.scrollTop = saved.scrollTop;
    }
    restored.current = route;
  }, [element, loading, projectId, route, storageKey, tab]);

  useEffect(() => {
    const target = element.current;
    if (!target || !projectId || loading) return;
    const save = () => {
      try {
        sessionStorage.setItem(storageKey, JSON.stringify({
          projectId, tab, scrollTop: target.scrollTop,
        }));
      } catch { /* unavailable preferences must not block navigation */ }
    };
    target.addEventListener('scroll', save, { passive: true });
    return () => { target.removeEventListener('scroll', save); };
  }, [element, loading, projectId, storageKey, tab]);
}
