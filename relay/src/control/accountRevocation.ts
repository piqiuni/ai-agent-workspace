import type { AuditAppendInput } from "./audit.js";
import type { CredentialService } from "./credentialService.js";
import type { PushCredentialStore } from "./pushStore.js";
import type { StoredDevice, StoredRoute } from "./types.js";

export interface AccountRevocationState {
  readonly devices: Map<string, StoredDevice>;
  readonly routes: Map<string, StoredRoute>;
  readonly deviceIdsByAccount: Map<string, Set<string>>;
  readonly routeIdsByAccount: Map<string, Set<string>>;
  readonly credentialService: CredentialService;
  readonly pushStore: PushCredentialStore;
  readonly appendAudit: (input: AuditAppendInput) => void;
  readonly reference: (domain: "device" | "route", value: string) => string;
}

export function cascadeAccountRevocation(
  state: AccountRevocationState,
  accountId: string,
  now: number,
): void {
  for (const routeId of [...(state.routeIdsByAccount.get(accountId) ?? [])]) {
    const route = state.routes.get(routeId);
    if (!route || route.accountId !== accountId || route.status !== "active") continue;
    state.routes.set(
      routeId,
      Object.freeze({ ...route, status: "revoked", revokedAt: now, updatedAt: now }),
    );
    state.appendAudit({
      timestamp: now,
      accountId,
      actor: "system",
      action: "route_revoked",
      result: "success",
      resourceType: "route",
      resourceRef: state.reference("route", routeId),
      reason: "account_action",
    });
    state.credentialService.revokeActiveForRoute(routeId, "account_action", now);
    state.pushStore.invalidateActiveForRoute(routeId, "account_action", now);
  }
  for (const deviceId of [...(state.deviceIdsByAccount.get(accountId) ?? [])]) {
    const device = state.devices.get(deviceId);
    if (!device || device.accountId !== accountId || device.status === "revoked") continue;
    state.devices.set(
      deviceId,
      Object.freeze({ ...device, status: "revoked", revokedAt: now, updatedAt: now }),
    );
    state.appendAudit({
      timestamp: now,
      accountId,
      actor: "system",
      action: "device_revoked",
      result: "success",
      resourceType: "device",
      resourceRef: state.reference("device", deviceId),
      reason: "account_action",
    });
    state.credentialService.revokeActiveForDevice(deviceId, "account_action", now);
    state.pushStore.invalidateActiveForDevice(accountId, deviceId, "account_action", now);
  }
}
