import type {
  MobileAuditRecord,
  MobileDeviceRecord,
  MobileGrant,
  MobilePairingIntentDecisionRecord,
  MobilePairingIntentRecord,
  MobilePairingRequestRecord,
  MobileResourceRef,
  StoredMobileGrant,
} from "./types.js";

export interface MobileIdentityClock {
  now(): number;
}

export type MobileIdentityIdKind =
  | "intent"
  | "request"
  | "device-key"
  | "grant"
  | "audit";

export interface MobileIdentityIdFactory {
  next(kind: MobileIdentityIdKind): string;
}

export interface MobileResourceAuthorizer {
  isOwnedByUser(userId: string, resource: MobileResourceRef): boolean;
}

export class MobileIdentityRepositoryConflict extends Error {
  readonly conflictCode:
    | "pairing_replay_detected"
    | "device_already_registered"
    | "pairing_intent_active";

  constructor(
    conflictCode:
      | "pairing_replay_detected"
      | "device_already_registered"
      | "pairing_intent_active",
  ) {
    super("mobile identity repository conflict");
    this.name = "MobileIdentityRepositoryConflict";
    this.conflictCode = conflictCode;
  }
}

export interface MobileIdentityRepository {
  transaction<T>(operation: () => T): T;
  expirePairingState(now: number, userId?: string): number;

  findActiveIntentForUser(userId: string, now: number): MobilePairingIntentRecord | null;
  findIntentById(intentId: string): MobilePairingIntentRecord | null;
  findIntentDecisionById(intentId: string): MobilePairingIntentDecisionRecord | null;
  findIntentByCodeHash(codeHash: string): MobilePairingIntentRecord | null;
  insertPairingIntent(record: MobilePairingIntentRecord): void;
  markPairingIntentRedeemed(intentId: string, now: number): boolean;
  markPairingIntentBurned(intentId: string, now: number): boolean;
  markPairingIntentExpired(intentId: string, now: number): boolean;

  hasPairingNonceSince(nonce: string, since: number): boolean;
  hasPairingTranscriptSince(transcriptHash: string, since: number): boolean;
  insertPairingRequest(record: MobilePairingRequestRecord): void;
  findPairingRequestById(requestId: string): MobilePairingRequestRecord | null;
  listPendingPairingRequests(
    userId: string,
    now: number,
    limit: number,
  ): MobilePairingRequestRecord[];
  decidePairingRequest(
    requestId: string,
    userId: string,
    expected: "pending_owner_confirmation",
    next: "approved" | "denied" | "expired",
    decidedAt: number,
  ): boolean;

  insertDevice(record: MobileDeviceRecord): void;
  upsertApprovedDevice(record: MobileDeviceRecord): void;
  findActiveDeviceByFingerprint(
    userId: string,
    keyFingerprint: string,
  ): MobileDeviceRecord | null;
  findDeviceById(deviceId: string): MobileDeviceRecord | null;
  listDevicesForUser(userId: string): MobileDeviceRecord[];
  markDeviceRevoked(deviceId: string, userId: string, revokedAt: number): boolean;

  insertGrants(grants: readonly StoredMobileGrant[]): void;
  listActiveGrants(deviceId: string, userId: string): StoredMobileGrant[];
  revokeAllGrants(deviceId: string, userId: string, revokedAt: number): number;

  appendAudit(record: MobileAuditRecord): void;
  listAudit(userId: string, limit: number): MobileAuditRecord[];
}

export function isExactGrantMatch(
  grant: Pick<MobileGrant, "capability" | "resource" | "constraints">,
  capability: MobileGrant["capability"],
  resource: MobileResourceRef,
): boolean {
  return (
    grant.capability === capability &&
    grant.resource.kind === resource.kind &&
    grant.resource.id === resource.id
  );
}
