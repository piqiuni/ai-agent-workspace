const DEFAULT_AGENT_STAGED_TTL_MS = 30_000;

type ExpiringSession = { lastFrameAt: number };

export class StagedTransportExpiry {
  private readonly timers = new WeakMap<object, ReturnType<typeof setTimeout>>();
  private ttlMs: number;

  constructor(ttlMs = DEFAULT_AGENT_STAGED_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  isExpired(session: ExpiringSession, now = Date.now()): boolean {
    return now - session.lastFrameAt > this.ttlMs;
  }

  arm(session: ExpiringSession, onExpire: () => void): void {
    this.clear(session);
    const remaining = session.lastFrameAt + this.ttlMs - Date.now();
    const timer = setTimeout(() => {
      this.timers.delete(session);
      if (!this.isExpired(session)) {
        this.arm(session, onExpire);
        return;
      }
      onExpire();
    }, Math.min(this.ttlMs, Math.max(1, remaining)));
    timer.unref?.();
    this.timers.set(session, timer);
  }

  clear(session: object): void {
    const timer = this.timers.get(session);
    if (timer) clearTimeout(timer);
    this.timers.delete(session);
  }

  setTtlMsForTests(ttlMs?: number): void {
    this.ttlMs = Math.max(1, Math.round(ttlMs ?? DEFAULT_AGENT_STAGED_TTL_MS));
  }
}

export const stagedTransportExpiry = new StagedTransportExpiry();

export function setAgentStagedTransportTtlForTests(ttlMs?: number): void {
  stagedTransportExpiry.setTtlMsForTests(ttlMs);
}
