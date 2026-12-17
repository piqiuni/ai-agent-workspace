export interface PopoutSessionRoute {
  hostId: string;
  sessionId: string;
}

export type PopoutRouteErrorCode =
  | 'not_requested'
  | 'missing_host'
  | 'missing_session'
  | 'invalid_host'
  | 'invalid_session';

export interface PopoutRouteParseResult {
  requested: boolean;
  route: PopoutSessionRoute | null;
  error: PopoutRouteErrorCode | null;
}

function validIdentityPart(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

export function parsePopoutRequest(search: string): PopoutRouteParseResult {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  if (params.get('mode') !== 'popout') {
    return { requested: false, route: null, error: null };
  }
  const hostId = params.get('host')?.trim() ?? '';
  const sessionId = params.get('session')?.trim() ?? '';
  if (!hostId) return { requested: true, route: null, error: 'missing_host' };
  if (!sessionId) return { requested: true, route: null, error: 'missing_session' };
  if (!validIdentityPart(hostId)) {
    return { requested: true, route: null, error: 'invalid_host' };
  }
  if (!validIdentityPart(sessionId)) {
    return { requested: true, route: null, error: 'invalid_session' };
  }
  return {
    requested: true,
    route: { hostId, sessionId },
    error: null,
  };
}

export function parsePopoutRoute(search: string): PopoutSessionRoute | null {
  return parsePopoutRequest(search).route;
}

export function buildPopoutUrl(hostId: string, sessionId: string): string {
  const params = new URLSearchParams({
    mode: 'popout',
    host: hostId,
    session: sessionId,
  });
  return `/?${params.toString()}`;
}
