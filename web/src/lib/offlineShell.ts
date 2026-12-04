/**
 * Messages and guards for a cached app shell that cannot reach its Gateway.
 * The shell can boot offline, but it must never pretend sessions or approvals
 * are live, and it must never silently queue or replay write mutations.
 */
const WRITE_MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function unreachableGatewayMessage(cause: unknown, online: boolean): string | null {
  if (!online) return 'You are offline. Reconnect to the Gateway, then retry.';
  if (cause instanceof TypeError) {
    return 'The Gateway is unreachable. Check the connection, then retry.';
  }
  return null;
}

export function isWriteMutationMethod(method: string | null | undefined): boolean {
  if (!method) return false;
  return WRITE_MUTATION_METHODS.has(method.trim().toUpperCase());
}

/**
 * Guard against silent offline write replay: callers must keep user drafts
 * locally and require an explicit retry after connectivity returns.
 */
export function offlineWriteBlockedMessage(
  method: string | null | undefined,
  online: boolean,
): string | null {
  if (online || !isWriteMutationMethod(method)) return null;
  return 'You are offline. Your draft stays saved locally; reconnect and send explicitly.';
}
