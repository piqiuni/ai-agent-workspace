export type RootTab = 'work' | 'inbox' | 'runs' | 'more';

export interface TabDefinition {
  id: RootTab;
  route: '/' | '/inbox' | '/runs' | '/more';
  labelKey: RootTab;
}

export const rootTabs: readonly TabDefinition[] = [
  { id: 'work', route: '/', labelKey: 'work' },
  { id: 'inbox', route: '/inbox', labelKey: 'inbox' },
  { id: 'runs', route: '/runs', labelKey: 'runs' },
  { id: 'more', route: '/more', labelKey: 'more' },
] as const;

export function sessionRoute(sessionId: string): `/session/${string}` {
  return `/session/${encodeURIComponent(sessionId)}` as `/session/${string}`;
}

export function decodeSessionId(param: string | string[] | undefined): string | null {
  const raw = Array.isArray(param) ? param[0] : param;
  if (!raw) return null;
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 && decoded.length <= 256 ? decoded : null;
  } catch {
    return null;
  }
}

export function isRootTabRoute(pathname: string): boolean {
  return rootTabs.some((tab) => tab.route === pathname);
}
