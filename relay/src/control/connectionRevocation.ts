import type { PublicConnectionRevocation, PublicConnectionRevocationReason } from "./types.js";

export function notifyConnectionRevoked(
  callback: ((event: PublicConnectionRevocation) => void) | undefined,
  routeIds: Iterable<string>,
  reason: PublicConnectionRevocationReason,
): void {
  if (!callback) return;
  callback(
    Object.freeze({
      routeIds: Object.freeze([...new Set(routeIds)].sort()),
      reason,
    }),
  );
}
