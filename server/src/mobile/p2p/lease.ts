import { validateGatewayP2pLease } from "./authority.js";
import { scheduleGatewayP2pTimeout } from "./timers.js";
import type {
  GatewayP2pLeaseState,
  GatewayP2pTimers,
} from "./types.js";

export class GatewayP2pLeaseController {
  readonly #timers: GatewayP2pTimers;
  readonly #now: () => number;
  readonly #onExpired: () => void;
  #current: GatewayP2pLeaseState | null = null;
  #cancelTimer: (() => void) | null = null;

  constructor(options: {
    readonly timers: GatewayP2pTimers;
    readonly now: () => number;
    readonly onExpired: () => void;
  }) {
    this.#timers = options.timers;
    this.#now = options.now;
    this.#onExpired = options.onExpired;
  }

  get current(): GatewayP2pLeaseState | null {
    return this.#current;
  }

  update(lease: GatewayP2pLeaseState): void {
    validateGatewayP2pLease(lease, this.#now());
    if (
      this.#current &&
      this.#current.sessionStartedAt === lease.sessionStartedAt &&
      this.#current.issuedAt === lease.issuedAt &&
      this.#current.expiresAt === lease.expiresAt &&
      this.#current.absoluteExpiresAt === lease.absoluteExpiresAt
    ) {
      return;
    }
    this.stop();
    this.#current = Object.freeze({ ...lease });
    this.#cancelTimer = scheduleGatewayP2pTimeout(
      this.#timers,
      Math.max(1, lease.expiresAt - this.#now()),
      () => {
        this.#cancelTimer = null;
        this.#onExpired();
      },
    );
  }

  stop(): void {
    this.#cancelTimer?.();
    this.#cancelTimer = null;
  }
}
