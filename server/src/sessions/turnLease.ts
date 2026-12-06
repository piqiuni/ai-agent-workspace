import crypto from "node:crypto";

export type TurnLeaseOwnerKind = "hub" | "external";

export interface TurnLeaseOwner {
  kind: TurnLeaseOwnerKind;
  label: string;
  provider?: string;
  userId?: string;
  metadata?: Record<string, unknown>;
}

export type TurnLeaseOwnerInput = string | Partial<TurnLeaseOwner>;

export interface TurnLeaseRecord {
  leaseId: string;
  key: string;
  owner: TurnLeaseOwner;
  ownerHint: string;
  acquiredAt: number;
}

export interface TurnLeaseBusyErrorOptions {
  message?: string;
  ownerHint?: string;
  key?: string;
  leaseId?: string | null;
}

export interface TurnLeaseBusyHttpBody {
  error: string;
  message: string;
  code: "session_busy_external";
  ownerHint: string;
}

/**
 * Standard structured conflict error for turn lease and external writer-lock
 * contention across Codex, AGY, and Claude providers.
 */
export class TurnLeaseBusyError extends Error {
  readonly status = 409 as const;
  readonly code = "session_busy_external" as const;
  readonly ownerHint: string;
  readonly key?: string;
  readonly leaseId?: string | null;

  constructor(options: TurnLeaseBusyErrorOptions = {}) {
    const ownerHint = (options.ownerHint ?? "external_client").trim() || "external_client";
    const message =
      options.message?.trim() ||
      `Session is currently busy (${ownerHint}); wait for the active turn to finish.`;
    super(message);
    this.name = "TurnLeaseBusyError";
    this.ownerHint = ownerHint;
    this.key = options.key;
    this.leaseId = options.leaseId ?? null;
  }

  toHttpBody(): TurnLeaseBusyHttpBody {
    return {
      error: this.message,
      message: this.message,
      code: this.code,
      ownerHint: this.ownerHint,
    };
  }
}

export function turnLeaseKey(hostId: string, sessionId: string): string {
  return `${hostId}\0${sessionId}`;
}

function normalizeOwner(owner: TurnLeaseOwnerInput): TurnLeaseOwner {
  if (typeof owner === "string") {
    const label = owner.trim() || "hub";
    return {
      kind: label.startsWith("external") ? "external" : "hub",
      label,
    };
  }
  const kind: TurnLeaseOwnerKind = owner.kind === "external" ? "external" : "hub";
  const label = owner.label?.trim() || (kind === "external" ? "external_client" : "hub");
  return {
    kind,
    label,
    ...(owner.provider ? { provider: owner.provider } : {}),
    ...(owner.userId ? { userId: owner.userId } : {}),
    ...(owner.metadata ? { metadata: owner.metadata } : {}),
  };
}

function deriveOwnerHint(owner: TurnLeaseOwner): string {
  if (owner.provider && owner.label && !owner.label.includes(owner.provider)) {
    return `${owner.provider}:${owner.label}`;
  }
  return owner.label || (owner.kind === "external" ? "external_client" : "hub");
}

/**
 * Process-level per-session active turn lease coordinator.
 *
 * Keys use `hostId + '\0' + sessionId` so leases are scoped per host and
 * canonical session ID while remaining reusable across Codex, AGY, and Claude.
 */
export class TurnLeaseCoordinator {
  private readonly leases = new Map<string, TurnLeaseRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  acquire(key: string, ownerInput: TurnLeaseOwnerInput): TurnLeaseRecord {
    const existing = this.leases.get(key);
    if (existing) {
      throw new TurnLeaseBusyError({
        key,
        leaseId: existing.leaseId,
        ownerHint: existing.ownerHint,
        message:
          existing.owner.kind === "external"
            ? `Session is currently busy in an external client (${existing.ownerHint}).`
            : `Session already has an active turn lease (${existing.ownerHint}).`,
      });
    }
    const owner = normalizeOwner(ownerInput);
    const record: TurnLeaseRecord = {
      leaseId: crypto.randomUUID(),
      key,
      owner,
      ownerHint: deriveOwnerHint(owner),
      acquiredAt: this.now(),
    };
    this.leases.set(key, record);
    return record;
  }

  release(key: string, leaseId: string): boolean {
    const existing = this.leases.get(key);
    if (!existing || existing.leaseId !== leaseId) return false;
    this.leases.delete(key);
    return true;
  }

  getActiveLease(key: string): TurnLeaseRecord | null {
    return this.leases.get(key) ?? null;
  }

  isHubLeased(key: string): boolean {
    const existing = this.leases.get(key);
    return existing !== undefined && existing.owner.kind === "hub";
  }

  listActiveLeases(): TurnLeaseRecord[] {
    return [...this.leases.values()];
  }

  clear(): void {
    this.leases.clear();
  }
}

export const turnLeaseCoordinator = new TurnLeaseCoordinator();
