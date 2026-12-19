export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterMs: number;
}

const DEFAULT_MAX_DEVICES = 10_000;

/**
 * Deterministic sliding-window limiter keyed by device. It bounds map growth by
 * evicting the least-recently-used device, not by delaying the active device.
 */
export class PushRateLimiter {
  private readonly windows = new Map<string, number[]>();

  constructor(
    readonly maxDeliveriesPerWindow = 20,
    readonly windowMs = 60_000,
    private readonly maxDevices = DEFAULT_MAX_DEVICES,
  ) {
    if (!Number.isSafeInteger(maxDeliveriesPerWindow) || maxDeliveriesPerWindow < 1) {
      throw new RangeError("maxDeliveriesPerWindow must be a positive integer");
    }
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) {
      throw new RangeError("windowMs must be a positive integer");
    }
    if (!Number.isSafeInteger(maxDevices) || maxDevices < 1) {
      throw new RangeError("maxDevices must be a positive integer");
    }
  }

  consume(deviceId: string, now: number): RateLimitDecision {
    if (!Number.isSafeInteger(now)) throw new RangeError("now must be an integer");
    const cutoff = now - this.windowMs;
    const existing = this.windows.get(deviceId) ?? [];
    const recent = existing.filter((timestamp) => timestamp > cutoff);
    if (recent.length >= this.maxDeliveriesPerWindow) {
      this.windows.delete(deviceId);
      this.windows.set(deviceId, recent);
      return {
        allowed: false,
        retryAfterMs: Math.max(1, recent[0]! + this.windowMs - now),
      };
    }
    if (!this.windows.has(deviceId) && this.windows.size >= this.maxDevices) {
      const oldestDevice = this.windows.keys().next().value;
      if (oldestDevice !== undefined) this.windows.delete(oldestDevice);
    }
    this.windows.delete(deviceId);
    recent.push(now);
    this.windows.set(deviceId, recent);
    return { allowed: true, retryAfterMs: 0 };
  }

  removeDevice(deviceId: string): void {
    this.windows.delete(deviceId);
  }

  size(): number {
    return this.windows.size;
  }
}
