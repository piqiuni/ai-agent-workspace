import type {
  GatewayP2pProductionPolicy,
  GatewayP2pRoutePolicyProvider,
} from "./types.js";

const SAFE_ROUTE_SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface GatewayP2pRelayRouteSession {
  readonly relayRouteId: string;
  readonly relaySessionId: string;
  readonly routeGeneration: number;
  readonly sessionStartedAt: number;
  readonly userId: string;
  readonly deviceId: string;
  readonly relayHealthy: true;
}

export interface GatewayP2pRelayRouteInspector {
  inspectP2pRoute(
    routeId: string,
    deviceId: string,
    connectionId: string,
  ): GatewayP2pRelayRouteSession | null;
}

export interface GatewayP2pProductionRoutePolicyProvider
  extends GatewayP2pRoutePolicyProvider {
  inspect(
    input: Parameters<GatewayP2pRoutePolicyProvider["inspect"]>[0],
  ): import("./types.js").GatewayP2pRoutePolicy | null;
}

export function createGatewayP2pProductionRoutePolicyProvider(
  inspector: GatewayP2pRelayRouteInspector,
  policy: GatewayP2pProductionPolicy,
  now: () => number,
): GatewayP2pProductionRoutePolicyProvider {
  if (
    !Number.isSafeInteger(policy.p2pPolicyRevision) ||
    policy.p2pPolicyRevision < 1 ||
    !Number.isSafeInteger(policy.killGeneration) ||
    policy.killGeneration < 0 ||
    !Number.isSafeInteger(policy.leaseDurationMs) ||
    policy.leaseDurationMs < 1_000 ||
    policy.leaseDurationMs > 60_000 ||
    !Number.isSafeInteger(policy.maxSessionDurationMs) ||
    policy.maxSessionDurationMs < policy.leaseDurationMs ||
    policy.maxSessionDurationMs > 8 * 60 * 60 * 1_000
  ) {
    throw new Error("gateway_p2p_policy_invalid");
  }
  const frozenPolicy = Object.freeze({ ...policy });
  const provider: GatewayP2pProductionRoutePolicyProvider = {
    inspect(input) {
      const route = inspector.inspectP2pRoute(
        input.routeId,
        input.deviceId,
        input.connectionId,
      );
      if (
        !route ||
        route.relayRouteId !== input.routeId ||
        route.relaySessionId !== input.connectionId ||
        route.deviceId !== input.deviceId ||
        route.userId !== input.userId ||
        route.relayHealthy !== true ||
        !SAFE_ROUTE_SESSION_ID.test(route.relaySessionId) ||
        !Number.isSafeInteger(route.routeGeneration) ||
        route.routeGeneration < 1 ||
        !Number.isSafeInteger(route.sessionStartedAt) ||
        route.sessionStartedAt < 0
      ) {
        return null;
      }
      const issuedAt = now();
      const ticketIssuedAt = input.ticketIssuedAt ?? route.sessionStartedAt;
      if (
        !Number.isSafeInteger(ticketIssuedAt) ||
        ticketIssuedAt < 0 ||
        !Number.isSafeInteger(route.sessionStartedAt)
      ) {
        return null;
      }
      const sessionStartedAt = Math.max(route.sessionStartedAt, ticketIssuedAt);
      const absoluteExpiresAt =
        sessionStartedAt + frozenPolicy.maxSessionDurationMs;
      const expiresAt = Math.min(
        issuedAt + frozenPolicy.leaseDurationMs,
        absoluteExpiresAt,
      );
      if (
        !Number.isSafeInteger(issuedAt) ||
        issuedAt < sessionStartedAt ||
        expiresAt <= issuedAt
      ) {
        return null;
      }
      return Object.freeze({
        relayRouteId: input.routeId,
        relaySessionId: route.relaySessionId,
        routeGeneration: route.routeGeneration,
        p2pPolicyRevision: frozenPolicy.p2pPolicyRevision,
        killGeneration: frozenPolicy.killGeneration,
        relayHealthy: true,
        lease: Object.freeze({
          sessionStartedAt,
          issuedAt,
          expiresAt,
          absoluteExpiresAt,
        }),
      });
    },
  };
  return Object.freeze(provider);
}
