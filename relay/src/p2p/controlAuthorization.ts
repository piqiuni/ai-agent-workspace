import { isValidRelayRouteId } from "../protocol.js";
import type {
  PublicP2PSignalingAuthorization,
  StoredAccount,
  StoredDevice,
  StoredRoute,
} from "../control/types.js";

export function authorizeControlPlaneP2PSignaling(
  routes: ReadonlyMap<string, StoredRoute>,
  accounts: ReadonlyMap<string, StoredAccount>,
  devices: ReadonlyMap<string, StoredDevice>,
  now: number,
  routeId: unknown,
  role: unknown,
): PublicP2PSignalingAuthorization {
  if (
    typeof routeId !== "string" ||
    !isValidRelayRouteId(routeId) ||
    (role !== "gateway" && role !== "mobile")
  ) {
    return Object.freeze({ allowed: false, reason: "invalid_request" as const });
  }
  const route = routes.get(routeId);
  if (!route) return Object.freeze({ allowed: false, reason: "unknown_route" as const });
  const account = accounts.get(route.accountId);
  if (!account || account.status !== "active") {
    return Object.freeze({ allowed: false, reason: "account_inactive" as const });
  }
  if (route.status !== "active" || (route.expiresAt !== null && route.expiresAt <= now)) {
    return Object.freeze({ allowed: false, reason: "route_inactive" as const });
  }
  const gateway = devices.get(route.gatewayDeviceId);
  const mobile = devices.get(route.mobileDeviceId);
  if (
    !gateway ||
    !mobile ||
    gateway.kind !== "gateway" ||
    mobile.kind !== "mobile" ||
    gateway.status !== "active" ||
    mobile.status !== "active" ||
    gateway.accountId !== route.accountId ||
    mobile.accountId !== route.accountId
  ) {
    return Object.freeze({ allowed: false, reason: "device_inactive" as const });
  }
  return Object.freeze({
    allowed: true,
    accountId: route.accountId,
    routeId: route.routeId,
    gatewayDeviceId: gateway.deviceId,
    mobileDeviceId: mobile.deviceId,
    gatewayKeyEpoch: gateway.keyEpoch,
    mobileKeyEpoch: mobile.keyEpoch,
  });
}
