import type { RelayPeerRole } from "./protocol.js";

export const RelayCloseCode = {
  Normal: 1000,
  GoingAway: 1001,
  ProtocolError: 1002,
  MessageTooLarge: 1009,
  InternalError: 1011,
  Shutdown: 1012,
  JoinRejected: 4001,
  RouteAlreadyExists: 4002,
  RouteNotFound: 4003,
  RoleAlreadyAttached: 4004,
  CounterpartOffline: 4005,
  SlowConsumer: 4008,
  HeartbeatTimeout: 4009,
  CapacityExceeded: 4010,
  ControlUnavailable: 4011,
  AccessRevoked: 4012,
} as const;

export type RelayCloseCodeValue = (typeof RelayCloseCode)[keyof typeof RelayCloseCode];

export interface RelayPeer {
  readonly id: string;
  isOpen(): boolean;
  close(code: number, reason: string): void;
}

export type RelayAttachResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | "route_exists"
        | "route_not_found"
        | "role_occupied"
        | "capacity_exceeded";
      readonly code: number;
    };

export type RelayForwardResult =
  | { readonly ok: true; readonly target: RelayPeer }
  | {
      readonly ok: false;
      readonly reason: "unattached" | "counterpart_offline";
      readonly code: number;
    };

export interface RelayDetachResult {
  readonly detached: boolean;
  readonly routeRemoved: boolean;
  readonly counterpart: RelayPeer | null;
}

export interface RelayRouterStats {
  readonly activeRoutes: number;
  readonly gatewayPeers: number;
  readonly mobilePeers: number;
  readonly pairedRoutes: number;
}

interface StoredPeer {
  readonly peer: RelayPeer;
  readonly role: RelayPeerRole;
  readonly routeId: string;
}

interface RelayRoute {
  gateway: StoredPeer;
  mobile: StoredPeer | null;
}

export interface RelayRouterOptions {
  readonly maxRoutes?: number;
}

const DEFAULT_MAX_ROUTES = 10_000;

/**
 * Route ownership is the only state kept by Relay. Application frames are
 * returned to the caller for immediate forwarding and are never queued here.
 */
export class RelayRouter {
  readonly #routes = new Map<string, RelayRoute>();
  readonly #peers = new Map<string, StoredPeer>();
  readonly #maxRoutes: number;

  constructor(options: RelayRouterOptions = {}) {
    const maxRoutes = options.maxRoutes ?? DEFAULT_MAX_ROUTES;
    if (!Number.isSafeInteger(maxRoutes) || maxRoutes < 1) {
      throw new RangeError("maxRoutes must be a positive integer");
    }
    this.#maxRoutes = maxRoutes;
  }

  attach(peer: RelayPeer, role: RelayPeerRole, routeId: string): RelayAttachResult {
    if (this.#peers.has(peer.id)) {
      return {
        ok: false,
        reason: "role_occupied",
        code: RelayCloseCode.RoleAlreadyAttached,
      };
    }

    const existing = this.#routes.get(routeId);
    if (role === "gateway") {
      if (existing) {
        return {
          ok: false,
          reason: "route_exists",
          code: RelayCloseCode.RouteAlreadyExists,
        };
      }
      if (this.#routes.size >= this.#maxRoutes) {
        return {
          ok: false,
          reason: "capacity_exceeded",
          code: RelayCloseCode.CapacityExceeded,
        };
      }
      const stored: StoredPeer = { peer, role, routeId };
      this.#routes.set(routeId, { gateway: stored, mobile: null });
      this.#peers.set(peer.id, stored);
      return { ok: true };
    }

    if (!existing) {
      return {
        ok: false,
        reason: "route_not_found",
        code: RelayCloseCode.RouteNotFound,
      };
    }
    if (existing.mobile) {
      return {
        ok: false,
        reason: "role_occupied",
        code: RelayCloseCode.RoleAlreadyAttached,
      };
    }
    const stored: StoredPeer = { peer, role, routeId };
    existing.mobile = stored;
    this.#peers.set(peer.id, stored);
    return { ok: true };
  }

  forward(sender: RelayPeer, frame: Buffer): RelayForwardResult {
    const stored = this.#peers.get(sender.id);
    if (!stored || stored.peer !== sender) {
      return {
        ok: false,
        reason: "unattached",
        code: RelayCloseCode.ProtocolError,
      };
    }
    const route = this.#routes.get(stored.routeId);
    if (!route) {
      return {
        ok: false,
        reason: "unattached",
        code: RelayCloseCode.ProtocolError,
      };
    }
    const target = stored.role === "gateway" ? route.mobile?.peer : route.gateway.peer;
    if (!target || !target.isOpen()) {
      return {
        ok: false,
        reason: "counterpart_offline",
        code: RelayCloseCode.CounterpartOffline,
      };
    }
    // The Buffer is handed off unchanged. The core never parses, copies into
    // persistent storage, retries, or replays application frames.
    return { ok: true, target };
  }

  detach(peer: RelayPeer): RelayDetachResult {
    const stored = this.#peers.get(peer.id);
    if (!stored || stored.peer !== peer) {
      return { detached: false, routeRemoved: false, counterpart: null };
    }
    this.#peers.delete(peer.id);
    const route = this.#routes.get(stored.routeId);
    if (!route) {
      return { detached: true, routeRemoved: false, counterpart: null };
    }
    if (stored.role === "mobile") {
      if (route.mobile === stored) route.mobile = null;
      return { detached: true, routeRemoved: false, counterpart: null };
    }

    this.#routes.delete(stored.routeId);
    const counterpart = route.mobile?.peer ?? null;
    if (counterpart) {
      const mobileRecord = this.#peers.get(counterpart.id);
      if (mobileRecord?.routeId === stored.routeId) this.#peers.delete(counterpart.id);
    }
    return { detached: true, routeRemoved: true, counterpart };
  }

  peerFor(routeId: string, role: RelayPeerRole): RelayPeer | null {
    const route = this.#routes.get(routeId);
    if (!route) return null;
    return role === "gateway" ? route.gateway.peer : route.mobile?.peer ?? null;
  }

  stats(): RelayRouterStats {
    let pairedRoutes = 0;
    for (const route of this.#routes.values()) {
      if (route.mobile) pairedRoutes += 1;
    }
    return {
      activeRoutes: this.#routes.size,
      gatewayPeers: this.#routes.size,
      mobilePeers: pairedRoutes,
      pairedRoutes,
    };
  }
}
