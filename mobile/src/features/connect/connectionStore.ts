import {
  isCanonicalHexDigest,
  isRecordWithoutSecrets,
} from '../../security/contracts';
import type { ApprovedGatewayRecord } from './types';

export interface ConnectionMetadataStore {
  list(): Promise<readonly ApprovedGatewayRecord[]>;
  get(recordId: string): Promise<ApprovedGatewayRecord | null>;
  save(record: ApprovedGatewayRecord): Promise<void>;
  updateLastConnectedAt(recordId: string, at: number): Promise<ApprovedGatewayRecord | null>;
  remove(recordId: string): Promise<void>;
}

function cloneRecord(record: ApprovedGatewayRecord): ApprovedGatewayRecord {
  return JSON.parse(JSON.stringify(record)) as ApprovedGatewayRecord;
}

function assertSafeRecord(record: ApprovedGatewayRecord): void {
  if (record.schemaVersion !== 'sovrel-mobile-gateway-v1') {
    throw new TypeError('invalid_connection_record');
  }
  if (
    !record.recordId.startsWith('mgw:v1:') ||
    !isCanonicalHexDigest(record.deviceKeyFingerprint) ||
    !isCanonicalHexDigest(record.bootstrapDigest) ||
    !isCanonicalHexDigest(record.capabilitySetDigest) ||
    !Number.isSafeInteger(record.deviceKeyEpoch) ||
    record.deviceKeyEpoch <= 0 ||
    !Number.isSafeInteger(record.grantRevision) ||
    record.grantRevision <= 0 ||
    !Number.isSafeInteger(record.approvedAt) ||
    record.approvedAt <= 0 ||
    !isRecordWithoutSecrets(record)
  ) {
    throw new TypeError('unsafe_connection_record');
  }
}

export class InMemoryConnectionMetadataStore implements ConnectionMetadataStore {
  readonly #records = new Map<string, ApprovedGatewayRecord>();

  async list(): Promise<readonly ApprovedGatewayRecord[]> {
    return [...this.#records.values()].map(cloneRecord);
  }

  async get(recordId: string): Promise<ApprovedGatewayRecord | null> {
    const record = this.#records.get(recordId);
    return record ? cloneRecord(record) : null;
  }

  async save(record: ApprovedGatewayRecord): Promise<void> {
    assertSafeRecord(record);
    this.#records.set(record.recordId, cloneRecord(record));
  }

  async updateLastConnectedAt(
    recordId: string,
    at: number,
  ): Promise<ApprovedGatewayRecord | null> {
    const current = this.#records.get(recordId);
    if (!current) return null;
    if (!Number.isSafeInteger(at) || at <= 0) {
      throw new TypeError('invalid_connection_timestamp');
    }
    const updated = Object.freeze({ ...current, lastConnectedAt: at });
    this.#records.set(recordId, cloneRecord(updated));
    return cloneRecord(updated);
  }

  async remove(recordId: string): Promise<void> {
    this.#records.delete(recordId);
  }
}
