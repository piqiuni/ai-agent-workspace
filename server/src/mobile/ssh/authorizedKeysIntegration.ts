import {
  identityError,
  type MobileIdentityResult,
} from "../identity/types.js";
import type { MobilePairingRequestView } from "../identity/serviceSupport.js";
import type { MobileIdentityService } from "../identity/service.js";
import type { MobileIdentityRepository } from "../identity/repository.js";
import type { SshAuthorizedKeyProvisioner } from "./authorizedKeys.js";

export interface SshAuthorizedKeyRuntime {
  readonly identityService: MobileIdentityService;
  readonly identityRepository: Pick<
    MobileIdentityRepository,
    "findPairingRequestById" | "findIntentById"
  >;
}

const WRAPPED = new WeakSet<object>();
const ATTACHED = new WeakMap<object, SshAuthorizedKeyProvisioner>();

export function attachSshAuthorizedKeyProvisioner(
  runtime: SshAuthorizedKeyRuntime,
  provisioner: SshAuthorizedKeyProvisioner,
): void {
  const service = runtime.identityService;
  ATTACHED.set(service, provisioner);
  if (WRAPPED.has(service)) return;
  WRAPPED.add(service);

  const originalApprove = service.approvePairingRequest.bind(service);
  service.approvePairingRequest = ((input: Parameters<typeof originalApprove>[0]) => {
    const active = ATTACHED.get(service);
    if (!active) return originalApprove(input);
    const request = runtime.identityRepository.findPairingRequestById(input.requestId);
    let intent: ReturnType<typeof runtime.identityRepository.findIntentById> = null;
    if (request && request.userId === input.actorUserId) {
      intent = runtime.identityRepository.findIntentById(request.intentId);
      const hasSsh = Array.isArray(intent?.routes) &&
        intent.routes.some((route) => route.kind === "ssh");
      if (hasSsh && !active.assertApprovalReady(input.requestId, input.actorUserId)) {
        return identityError(
          "ssh_key_provisioning_required",
          "the requested SSH public key is not provisioned in authorized_keys",
          409,
          true,
        );
      }
    }
    const result = originalApprove(input);
    if (!result.ok || !request || !intent) return result;
    try {
      active.retireSupersededDeviceRoutes({
        deviceId: request.deviceId,
        userId: request.userId,
        keepIntentId: request.intentId,
        reason: "approval_superseded",
      });
    } catch {
      return identityError(
        "ssh_key_provisioning_failed",
        "device approval succeeded but superseded SSH authorized key cleanup is pending",
        503,
        true,
      );
    }
    return result;
  }) as typeof service.approvePairingRequest;

  const originalDeny = service.denyPairingRequest.bind(service);
  service.denyPairingRequest = ((input: Parameters<typeof originalDeny>[0]) => {
    const active = ATTACHED.get(service);
    const request = runtime.identityRepository.findPairingRequestById(input.requestId);
    const result = originalDeny(input);
    if (!active || !result.ok || !request) return result;
    try {
      active.removeIntent(request.intentId, request.userId, "pairing_denied");
    } catch {
      return identityError(
        "ssh_key_provisioning_failed",
        "pairing was denied but SSH authorized key cleanup is pending",
        503,
        true,
      );
    }
    return result;
  }) as typeof service.denyPairingRequest;

  const originalRevoke = service.revokeDevice.bind(service);
  service.revokeDevice = ((input: Parameters<typeof originalRevoke>[0]) => {
    const active = ATTACHED.get(service);
    const result = originalRevoke(input);
    if (!active || !result.ok) return result;
    try {
      active.removeDevice(input.deviceId, input.actorUserId, "device_revoked");
    } catch {
      return identityError(
        "ssh_key_provisioning_failed",
        "device was revoked but SSH authorized key cleanup is pending",
        503,
        true,
      );
    }
    return result;
  }) as typeof service.revokeDevice;

  const originalList = service.listPendingPairingRequests.bind(service);
  service.listPendingPairingRequests = ((
    userId: string,
    limit?: number,
  ): MobileIdentityResult<MobilePairingRequestView[]> => {
    const active = ATTACHED.get(service);
    if (!active) return originalList(userId, limit);
    try {
      active.reconcile();
    } catch {
      return identityError(
        "ssh_key_provisioning_failed",
        "pending SSH authorized key reconciliation failed",
        503,
        true,
      );
    }
    return originalList(userId, limit);
  }) as typeof service.listPendingPairingRequests;
}
