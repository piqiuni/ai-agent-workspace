export interface ActivityOpenSource {
  consumeActivityOpen(): Promise<boolean>;
}

export interface ActivityOpenLifecycleSource extends ActivityOpenSource {
  serveActivityOpen(handler: () => void): Promise<() => void>;
}

interface ActivityOpenOwner {
  onOpen: () => void;
  isClosed: () => boolean;
}

// Activity navigation is a single browser-side request. Only one view owns it
// at a time; a request consumed while that view tears down is either handed to
// the already-mounted next owner or held for the next subscription.
let activeOwner: ActivityOpenOwner | null = null;
let orphanedRequest = false;

function deliverOrphan(owner: ActivityOpenOwner): void {
  if (!orphanedRequest || owner.isClosed()) return;
  orphanedRequest = false;
  owner.onOpen();
}

function holdOrphan(): void {
  orphanedRequest = true;
  if (activeOwner) deliverOrphan(activeOwner);
}

/**
 * Consume at most one native Activity navigation request. Both the event
 * callback and the post-subscribe recovery call this helper, so a request that
 * arrived before React was listening is handled once and is never replayed.
 * A request consumed across teardown is replayed to the live owner, never lost.
 */
export async function consumeActivityOpenRequest(
  source: ActivityOpenSource,
  onOpen: () => void,
  isClosed: () => boolean = () => false,
): Promise<boolean> {
  if (isClosed()) return false;
  const pending = await source.consumeActivityOpen();
  if (!pending) return false;
  if (isClosed()) {
    holdOrphan();
    return false;
  }
  onOpen();
  return pending;
}

/**
 * Subscribe, then consume a request that may predate the listener. A closed
 * owner never consumes: a late subscription resolves only to unsubscribe, so a
 * torn-down view cannot drain pending navigation from the next view.
 */
export async function attachActivityOpen(
  source: ActivityOpenLifecycleSource,
  onOpen: () => void,
  isClosed: () => boolean,
): Promise<() => void> {
  const owner: ActivityOpenOwner = { onOpen, isClosed };
  activeOwner = owner;
  let unsubscribe: (() => void) | null = null;
  const consumePending = () => {
    if (owner.isClosed()) return;
    void consumeActivityOpenRequest(source, owner.onOpen, owner.isClosed);
  };
  const unlisten = await source.serveActivityOpen(consumePending);
  if (owner.isClosed()) {
    unlisten();
    if (activeOwner === owner) activeOwner = null;
    return () => {};
  }
  unsubscribe = unlisten;
  deliverOrphan(owner);
  consumePending();
  return () => {
    unsubscribe?.();
    unsubscribe = null;
    if (activeOwner === owner) activeOwner = null;
  };
}
