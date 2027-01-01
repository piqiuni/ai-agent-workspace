const MAX_DISPATCHES_PER_SESSION = 32;
const MAX_PENDING_DISPATCHES = 256;
const MAX_DISPATCH_AGE_MS = 5 * 60_000;

interface PendingDispatch {
  hostId: string;
  sessionId: string;
  acceptedAtMonotonicMs: number;
}

const pending: PendingDispatch[] = [];

function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function prune(now: number): void {
  for (let index = pending.length - 1; index >= 0; index -= 1) {
    const entry = pending[index]!;
    if (now - entry.acceptedAtMonotonicMs > MAX_DISPATCH_AGE_MS) pending.splice(index, 1);
  }
  while (pending.length > MAX_PENDING_DISPATCHES) pending.shift();
}

export interface SessionDispatchToken {
  hostId: string;
  sessionId: string;
  acceptedAtMonotonicMs: number;
}

export function beginSessionDispatch(
  hostId: string,
  sessionId: string,
  nowMonotonicMs: number = monotonicNow(),
): SessionDispatchToken | null {
  if (!hostId || !sessionId || !Number.isFinite(nowMonotonicMs)) return null;
  prune(nowMonotonicMs);
  const sessionCount = pending.filter(
    (entry) => entry.hostId === hostId && entry.sessionId === sessionId,
  ).length;
  if (sessionCount >= MAX_DISPATCHES_PER_SESSION) return null;
  const token = { hostId, sessionId, acceptedAtMonotonicMs: nowMonotonicMs };
  pending.push(token);
  prune(nowMonotonicMs);
  return token;
}

export function cancelSessionDispatch(token: SessionDispatchToken | null): void {
  if (!token) return;
  const index = pending.findIndex(
    (entry) =>
      entry.hostId === token.hostId
      && entry.sessionId === token.sessionId
      && entry.acceptedAtMonotonicMs === token.acceptedAtMonotonicMs,
  );
  if (index >= 0) pending.splice(index, 1);
}

export function consumeSessionDispatch(
  hostId: string,
  sessionId: string,
  nowMonotonicMs: number = monotonicNow(),
): number | null {
  prune(nowMonotonicMs);
  const index = pending.findIndex(
    (entry) => entry.hostId === hostId && entry.sessionId === sessionId,
  );
  if (index < 0) return null;
  const [entry] = pending.splice(index, 1);
  return entry?.acceptedAtMonotonicMs ?? null;
}

export function clearSessionDispatchesForTests(): void {
  pending.length = 0;
}
