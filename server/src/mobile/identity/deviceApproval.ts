import {
  MobileIdentityRepositoryConflict,
  type MobileIdentityRepository,
} from "./repository.js";
import type {
  MobileDeviceRecord,
  MobilePairingRequestRecord,
} from "./types.js";

export function existingDeviceForApproval(
  repository: MobileIdentityRepository,
  request: MobilePairingRequestRecord,
  actorUserId: string,
): MobileDeviceRecord | null {
  const existing = repository.findDeviceById(request.deviceId);
  if (
    existing &&
    (existing.userId !== actorUserId ||
      existing.keyFingerprint !== request.deviceKeyFingerprint)
  ) {
    throw new MobileIdentityRepositoryConflict("device_already_registered");
  }
  return existing;
}

export function persistApprovedDevice(
  repository: MobileIdentityRepository,
  device: MobileDeviceRecord,
  existing: MobileDeviceRecord | null,
  now: number,
): void {
  if (!existing) {
    repository.insertDevice(device);
    return;
  }
  repository.revokeAllGrants(existing.id, device.userId, now);
  repository.upsertApprovedDevice({ ...device, createdAt: existing.createdAt });
}
