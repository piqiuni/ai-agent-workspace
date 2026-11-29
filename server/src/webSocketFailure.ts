export const WEBSOCKET_AUTH_FAILURE_MESSAGE = "websocket authentication failed";

/**
 * The `ws` client reports an HTTP upgrade rejection as an ErrorEvent message.
 * Only 401 is authentication; 403 and generic network failures stay
 * unreachable so this classifier does not overclaim authorization semantics.
 */
export function classifyWebSocketFailure(text: string | null | undefined): string | null {
  if (!text) return null;
  if (
    /Unexpected server response:\s*401\b/i.test(text) ||
    /\b401\s+(?:Unauthorized|Authentication Required)\b/i.test(text)
  ) {
    return WEBSOCKET_AUTH_FAILURE_MESSAGE;
  }
  return null;
}
