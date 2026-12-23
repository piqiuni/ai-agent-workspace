import type { GatewayP2pTimers } from "./types.js";

export const systemGatewayP2pTimers: GatewayP2pTimers = Object.freeze({
  setTimeout(handler: () => void, delayMs: number): unknown {
    const timer = setTimeout(handler, delayMs);
    timer.unref?.();
    return timer;
  },
  clearTimeout(handle: unknown): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
});

export function scheduleGatewayP2pTimeout(
  timers: GatewayP2pTimers,
  delayMs: number,
  handler: () => void,
): () => void {
  let active = true;
  const handle = timers.setTimeout(() => {
    if (!active) return;
    active = false;
    handler();
  }, delayMs);
  return () => {
    if (!active) return;
    active = false;
    timers.clearTimeout(handle);
  };
}

