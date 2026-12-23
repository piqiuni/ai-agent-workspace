import type { PublicRelayControlPlane } from "../control/controlPlane.js";
import type { P2PRole } from "./constants.js";

export interface P2PSignalingPrincipal {
  readonly connectionId: string;
  readonly routeId: string;
  readonly role: P2PRole;
}

export interface P2PSignalingAuthorizationBinding {
  readonly accountId: string;
  readonly routeId: string;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly routeGeneration: number;
}

export type P2PSignalingAuthorizationReason =
  | "invalid_request"
  | "not_found"
  | "revoked"
  | "stale_binding"
  | "unavailable";

export type P2PSignalingAuthorizationDecision =
  | { readonly allowed: true; readonly binding: P2PSignalingAuthorizationBinding }
  | { readonly allowed: false; readonly reason: P2PSignalingAuthorizationReason };

export interface P2PSignalingAuthorizationInput {
  readonly principal: P2PSignalingPrincipal;
  readonly now: number;
}

export type P2PSignalingAuthorizer = (
  input: P2PSignalingAuthorizationInput,
) => P2PSignalingAuthorizationDecision;

export interface P2PGatewayBindingState {
  readonly grantRevision: number;
  readonly routeGeneration: number;
}

export interface ControlPlaneP2PSignalingAuthorizerOptions {
  readonly verifyConnection?: (principal: P2PSignalingPrincipal) => boolean;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/**
 * Bridges live route/device/account/key-epoch state from the Relay control
 * plane with the Gateway's authoritative grant revision and route generation.
 * The callback must be synchronous and read current Gateway state, not client
 * supplied values.
 */
export function createControlPlaneP2PSignalingAuthorizer(
  controlPlane: PublicRelayControlPlane,
  getGatewayBindingState: (route: {
    readonly routeId: string;
    readonly gatewayId: string;
    readonly deviceId: string;
  }) => P2PGatewayBindingState | null,
  options: ControlPlaneP2PSignalingAuthorizerOptions = {},
): P2PSignalingAuthorizer {
  return ({ principal }) => {
    if (options.verifyConnection && !options.verifyConnection(principal)) {
      return { allowed: false, reason: "not_found" };
    }
    const authorization = controlPlane.authorizeP2PSignaling(
      principal.routeId,
      principal.role,
    );
    if (!authorization.allowed) {
      if (authorization.reason === "unknown_route" || authorization.reason === "invalid_request") {
        return {
          allowed: false,
          reason: authorization.reason === "unknown_route" ? "not_found" : "invalid_request",
        };
      }
      return { allowed: false, reason: "revoked" };
    }
    let gatewayState: P2PGatewayBindingState | null;
    try {
      gatewayState = getGatewayBindingState({
        routeId: authorization.routeId,
        gatewayId: authorization.gatewayDeviceId,
        deviceId: authorization.mobileDeviceId,
      });
    } catch {
      return { allowed: false, reason: "unavailable" };
    }
    if (
      !gatewayState ||
      !positiveInteger(gatewayState.grantRevision) ||
      !positiveInteger(gatewayState.routeGeneration)
    ) {
      return { allowed: false, reason: "unavailable" };
    }
    return {
      allowed: true,
      binding: Object.freeze({
        accountId: authorization.accountId,
        routeId: authorization.routeId,
        gatewayId: authorization.gatewayDeviceId,
        deviceId: authorization.mobileDeviceId,
        gatewayKeyEpoch: authorization.gatewayKeyEpoch,
        deviceKeyEpoch: authorization.mobileKeyEpoch,
        grantRevision: gatewayState.grantRevision,
        routeGeneration: gatewayState.routeGeneration,
      }),
    };
  };
}
