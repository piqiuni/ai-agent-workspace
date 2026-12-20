import { randomBytes } from "node:crypto";
import type {
  AccessMetadataRecord,
  AuditActor,
  AuditEntry,
  AuditResult,
  AuditAction,
  PushPlatform,
} from "./types.js";
import type { RelayPeerRole } from "../protocol.js";

export interface AuditAppendInput {
  readonly timestamp: number;
  readonly accountId: string | null;
  readonly actor: AuditActor;
  readonly action: AuditAction;
  readonly result: AuditResult;
  readonly resourceType: string;
  readonly resourceRef: string | null;
  readonly role?: RelayPeerRole | null;
  readonly platform?: PushPlatform | null;
  readonly reason?: string | null;
}

function cloneAuditEntry(entry: AuditEntry): AuditEntry {
  return Object.freeze({ ...entry });
}

export class AuditTrail {
  readonly #retentionMs: number;
  readonly #maxEntries: number;
  #entries: AuditEntry[];

  constructor(
    retentionMs: number,
    maxEntries: number,
    initial: readonly AuditEntry[] = [],
  ) {
    this.#retentionMs = retentionMs;
    this.#maxEntries = maxEntries;
    this.#entries = initial.map(cloneAuditEntry);
    this.#trimCapacity();
  }

  append(input: AuditAppendInput): AuditEntry {
    const entry: AuditEntry = Object.freeze({
      id: `aud_${randomBytes(12).toString("base64url")}`,
      timestamp: input.timestamp,
      accountId: input.accountId,
      actor: input.actor,
      action: input.action,
      result: input.result,
      resourceType: input.resourceType,
      resourceRef: input.resourceRef,
      role: input.role ?? null,
      platform: input.platform ?? null,
      reason: input.reason ?? null,
    });
    this.#entries.push(entry);
    if (this.#entries.length > this.#maxEntries) {
      this.#entries.splice(0, this.#entries.length - this.#maxEntries);
    }
    return cloneAuditEntry(entry);
  }

  prune(now: number): number {
    const cutoff = now - this.#retentionMs;
    const kept = this.#entries.filter((entry) => entry.timestamp >= cutoff);
    const pruned = this.#entries.length - kept.length;
    this.#entries = kept;
    return pruned;
  }

  queryForAccount(accountId: string, limit: number): readonly AuditEntry[] {
    const matched: AuditEntry[] = [];
    for (const entry of this.#entries) {
      if (entry.accountId === accountId) matched.push(cloneAuditEntry(entry));
    }
    return Object.freeze(matched.slice(-limit).reverse());
  }

  queryRecent(limit: number): readonly AuditEntry[] {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError("limit must be a positive integer");
    }
    return Object.freeze(this.#entries.slice(-limit).reverse().map(cloneAuditEntry));
  }

  exportEntries(): readonly AuditEntry[] {
    return Object.freeze(this.#entries.map(cloneAuditEntry));
  }

  size(): number {
    return this.#entries.length;
  }

  #trimCapacity(): void {
    if (this.#entries.length > this.#maxEntries) {
      this.#entries.splice(0, this.#entries.length - this.#maxEntries);
    }
  }
}

function cloneAccessRecord(record: AccessMetadataRecord): AccessMetadataRecord {
  return Object.freeze({ ...record });
}

export class AccessMetadataTrail {
  readonly #maxEntries: number;
  #entries: AccessMetadataRecord[];

  constructor(maxEntries: number, initial: readonly AccessMetadataRecord[] = []) {
    this.#maxEntries = maxEntries;
    this.#entries = initial.map(cloneAccessRecord);
    if (this.#entries.length > this.#maxEntries) {
      this.#entries.splice(0, this.#entries.length - this.#maxEntries);
    }
  }

  record(record: AccessMetadataRecord): void {
    this.#entries.push(cloneAccessRecord(record));
    if (this.#entries.length > this.#maxEntries) {
      this.#entries.splice(0, this.#entries.length - this.#maxEntries);
    }
  }

  prune(now: number): number {
    const kept = this.#entries.filter((entry) => entry.expiresAt > now);
    const pruned = this.#entries.length - kept.length;
    this.#entries = kept;
    return pruned;
  }

  exportEntries(): readonly AccessMetadataRecord[] {
    return Object.freeze(this.#entries.map(cloneAccessRecord));
  }

  size(): number {
    return this.#entries.length;
  }
}
