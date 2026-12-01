/**
 * Messages for a cached app shell that cannot reach its Gateway. The shell can
 * boot offline, but it must never pretend the sessions or approvals are live.
 */
export function unreachableGatewayMessage(cause: unknown, online: boolean): string | null {
  if (!online) return 'You are offline. Reconnect to the Gateway, then retry.';
  if (cause instanceof TypeError) {
    return 'The Gateway is unreachable. Check the connection, then retry.';
  }
  return null;
}
