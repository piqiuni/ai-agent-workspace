import type {
  PublicDeviceView,
  PublicRouteView,
  StoredDevice,
  StoredRoute,
} from "./types.js";

export function deviceView(device: StoredDevice): PublicDeviceView {
  return Object.freeze({ ...device });
}

export function routeView(route: StoredRoute): PublicRouteView {
  return Object.freeze({ ...route });
}
