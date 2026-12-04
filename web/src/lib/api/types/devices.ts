import type { PairingScopeEntry } from '../../../../../server/src/deviceTranscript.js';

export interface DevicePairingRequest {
  id: string; deviceId: string; displayLabel: string; keyFingerprint: string;
  requestedScope: PairingScopeEntry[]; submittedAt: number; expiresAt: number; status: string;
}
export interface DevicePairingRequestsResponse { requests: DevicePairingRequest[] }
export interface DeviceGrant {
  id: string; scopeType?: 'profile' | 'provider' | 'host'; scopeId?: string;
  scope?: PairingScopeEntry; createdAt?: number; revokedAt?: number | null;
}
export interface DeviceRecord {
  id: string; keyFingerprint: string; displayLabel?: string | null; status: string;
  createdAt?: number; revokedAt?: number | null; grants?: DeviceGrant[];
  key?: { alg: string; keyEpoch: number; createdAt: number; revokedAt: number | null };
}
export interface DeviceAuditEntry {
  id: string; action: string; result: string; at: number;
  deviceId?: string | null; requestId?: string | null; scope?: PairingScopeEntry[];
}
export interface DeviceRegistryResponse {
  devices: DeviceRecord[]; audit?: DeviceAuditEntry[]; auditLimit?: number;
}
export interface DeviceMutationResult {
  requestId?: string; deviceId?: string; status?: string; decidedAt?: number;
  revokedAt?: number; grantsRevoked?: number;
}
