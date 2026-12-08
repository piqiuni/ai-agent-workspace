export interface PopoutSessionRoute {
  hostId: string;
  sessionId: string;
}

export function parsePopoutRoute(search: string): PopoutSessionRoute | null {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  if (params.get('mode') !== 'popout') return null;
  const hostId = params.get('host')?.trim() ?? '';
  const sessionId = params.get('session')?.trim() ?? '';
  if (!hostId || !sessionId || hostId.length > 256 || sessionId.length > 256) {
    return null;
  }
  return { hostId, sessionId };
}

export function buildPopoutUrl(hostId: string, sessionId: string): string {
  const params = new URLSearchParams({
    mode: 'popout',
    host: hostId,
    session: sessionId,
  });
  return `/?${params.toString()}`;
}
