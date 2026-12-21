import { randomBytes as nodeRandomBytes } from "node:crypto";
import type { AttentionSource, AttentionTargetRef } from "./contracts.js";
import {
  isDomainIdentifier,
  isResourceIdentifier,
} from "./contracts.js";

const HANDLE_RE = /^[A-Za-z0-9_-]{32,96}$/;
const DEFAULT_HANDLE_BYTES = 24;
const DEFAULT_HANDLE_TTL_MS = 24 * 60 * 60_000;
const MAX_HANDLES = 50_000;

export interface OpaqueTargetBindingInput {
  readonly userId: string;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly source: AttentionSource;
  readonly target: AttentionTargetRef;
  readonly now: number;
  readonly ttlMs?: number;
}

export interface OpaqueTargetBinding {
  readonly handle: string;
  readonly userId: string;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly source: AttentionSource;
  readonly target: AttentionTargetRef;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface TargetResolutionContext {
  readonly userId: string;
  readonly gatewayId: string;
  readonly deviceId: string;
}

export type OpaqueTargetResolution =
  | { readonly status: "resolved"; readonly target: AttentionTargetRef }
  | { readonly status: "expired" }
  | { readonly status: "not_found" };

export class OpaqueTargetHandleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpaqueTargetHandleError";
  }
}

function validTarget(target: AttentionTargetRef): boolean {
  return (
    (target.kind === "inbox_item" || target.kind === "session") &&
    isResourceIdentifier(target.id)
  );
}

export class OpaqueTargetHandleRegistry {
  private readonly bindings = new Map<string, OpaqueTargetBinding>();

  constructor(
    private readonly makeToken: (size: number) => string = (size) =>
      nodeRandomBytes(size).toString("base64url"),
    private readonly maxHandles = MAX_HANDLES,
  ) {
    if (!Number.isSafeInteger(maxHandles) || maxHandles < 1) {
      throw new RangeError("maxHandles must be a positive integer");
    }
  }

  create(input: OpaqueTargetBindingInput): string {
    if (
      !isDomainIdentifier(input.userId) ||
      !isDomainIdentifier(input.gatewayId) ||
      !isDomainIdentifier(input.deviceId) ||
      !validTarget(input.target) ||
      !Number.isSafeInteger(input.now)
    ) {
      throw new OpaqueTargetHandleError("Opaque target binding is invalid");
    }
    const ttlMs = input.ttlMs ?? DEFAULT_HANDLE_TTL_MS;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > DEFAULT_HANDLE_TTL_MS) {
      throw new OpaqueTargetHandleError("Opaque target TTL is invalid");
    }
    this.prune(input.now);
    if (this.bindings.size >= this.maxHandles) {
      throw new OpaqueTargetHandleError("Opaque target capacity is exhausted");
    }

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const handle = this.makeToken(DEFAULT_HANDLE_BYTES);
      if (!HANDLE_RE.test(handle) || this.bindings.has(handle)) continue;
      const binding: OpaqueTargetBinding = Object.freeze({
        handle,
        userId: input.userId,
        gatewayId: input.gatewayId,
        deviceId: input.deviceId,
        source: Object.freeze({ ...input.source }),
        target: Object.freeze({ ...input.target }),
        createdAt: input.now,
        expiresAt: input.now + ttlMs,
      });
      this.bindings.set(handle, binding);
      return handle;
    }
    throw new OpaqueTargetHandleError("Could not allocate an opaque target handle");
  }

  resolve(
    handle: string,
    context: TargetResolutionContext,
    now: number,
  ): OpaqueTargetResolution {
    if (
      !HANDLE_RE.test(handle) ||
      !isDomainIdentifier(context.userId) ||
      !isDomainIdentifier(context.gatewayId) ||
      !isDomainIdentifier(context.deviceId)
    ) {
      return { status: "not_found" };
    }
    const binding = this.bindings.get(handle);
    if (
      !binding ||
      binding.userId !== context.userId ||
      binding.gatewayId !== context.gatewayId ||
      binding.deviceId !== context.deviceId
    ) {
      return { status: "not_found" };
    }
    if (binding.expiresAt <= now) {
      this.bindings.delete(handle);
      return { status: "expired" };
    }
    return { status: "resolved", target: binding.target };
  }

  revoke(handle: string): boolean {
    return this.bindings.delete(handle);
  }

  revokeDevice(deviceId: string): number {
    let removed = 0;
    for (const [handle, binding] of this.bindings) {
      if (binding.deviceId !== deviceId) continue;
      this.bindings.delete(handle);
      removed += 1;
    }
    return removed;
  }

  prune(now: number): number {
    let removed = 0;
    for (const [handle, binding] of this.bindings) {
      if (binding.expiresAt > now) continue;
      this.bindings.delete(handle);
      removed += 1;
    }
    return removed;
  }

  size(): number {
    return this.bindings.size;
  }

  /** Binding inspection is for tests/authorized server code only. */
  inspect(handle: string): OpaqueTargetBinding | null {
    const binding = this.bindings.get(handle);
    return binding ? Object.freeze({ ...binding }) : null;
  }
}
