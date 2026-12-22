import type { StoredDevice, StoredRoute } from "./types.js";
import { PublicRelayError } from "./validation.js";

export function requireOwnedDevice(
  devices: ReadonlyMap<string, StoredDevice>,
  accountId: string,
  deviceId: string,
): StoredDevice {
  const device = devices.get(deviceId);
  if (!device || device.accountId !== accountId) {
    throw new PublicRelayError("not_found", "device was not found");
  }
  return device;
}

export function requireOwnedRoute(
  routes: ReadonlyMap<string, StoredRoute>,
  accountId: string,
  routeId: unknown,
): StoredRoute {
  if (typeof routeId !== "string") {
    throw new PublicRelayError("not_found", "route was not found");
  }
  const route = routes.get(routeId);
  if (!route || route.accountId !== accountId) {
    throw new PublicRelayError("not_found", "route was not found");
  }
  return route;
}

export function countActiveRoutesForDevice(
  routes: ReadonlyMap<string, StoredRoute>,
  routeIdsByDevice: ReadonlyMap<string, ReadonlySet<string>>,
  deviceId: string,
  now: number,
): number {
  let count = 0;
  for (const routeId of routeIdsByDevice.get(deviceId) ?? []) {
    const route = routes.get(routeId);
    if (
      route &&
      route.status === "active" &&
      (route.expiresAt === null || route.expiresAt > now)
    ) {
      count += 1;
    }
  }
  return count;
}
