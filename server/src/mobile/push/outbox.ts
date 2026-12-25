import { randomUUID } from "node:crypto";
import {
  attentionDedupeKey,
  buildProviderPushPayload,
  defaultCoalesceGroup,
  DEFAULT_ATTENTION_TTL_MS,
  DEFAULT_DELIVERY_RETENTION_MS,
  DEFAULT_MAX_OUTBOX_EVENTS,
  DEFAULT_MAX_PUSH_ATTEMPTS,
  DEFAULT_MAX_QUEUED_DELIVERIES_PER_DEVICE,
  isDomainIdentifier,
  isPushDirectoryTarget,
  isResourceIdentifier,
  MAX_ATTENTION_TTL_MS,
  type AttentionSource,
  type AttentionTargetRef,
  type GatewayPushDelivery,
  type ProviderPushPayload,
  type PushNotificationPreview,
  type PushProviderFormat,
  type PushTargetDirectory,
} from "./contracts.js";
import {
  OpaqueTargetHandleRegistry,
  type OpaqueTargetBindingInput,
} from "./opaqueTargetHandle.js";

export type OutboxDeliveryState =
  | "queued"
  | "claimed"
  | "delivered"
  | "failed_before_acceptance"
  | "outcome_unknown"
  | "expired";

export interface EnqueueAttentionInput {
  readonly userId: string;
  readonly gatewayId: string;
  readonly source: AttentionSource;
  readonly target: AttentionTargetRef;
  readonly ttlMs?: number;
  readonly coalesceGroup?: string | null;
  readonly hideNotificationPreviews?: boolean;
  readonly preview?: PushNotificationPreview;
}

export type EnqueueAttentionResult =
  | {
      readonly status: "enqueued";
      readonly dedupeKey: string;
      readonly deliveryIds: readonly string[];
      readonly coalescedDeliveries: number;
      readonly skippedRateLimitedTargets: number;
    }
  | {
      readonly status: "duplicate";
      readonly dedupeKey: string;
      readonly deliveryIds: readonly string[];
    }
  | { readonly status: "conflict"; readonly dedupeKey: string }
  | { readonly status: "no_targets"; readonly dedupeKey: string }
  | { readonly status: "rate_limited"; readonly dedupeKey: string }
  | { readonly status: "capacity_exhausted"; readonly dedupeKey: string }
  | { readonly status: "invalid_event" };

export type DeliveryAcknowledgement =
  | { readonly status: "accepted" }
  | {
      readonly status: "rejected_before_acceptance";
      readonly retryable: boolean;
      readonly retryAfterMs?: number;
    }
  | { readonly status: "outcome_unknown" };

export interface PushDeliveryView {
  readonly deliveryId: string;
  readonly deviceId: string;
  readonly gatewayId: string;
  readonly platform: "ios" | "android";
  readonly routeId: string;
  readonly targetHandle: string;
  readonly hideNotificationPreviews: boolean;
  readonly state: OutboxDeliveryState;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly nextAttemptAt: number;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly coalescedCount: number;
}

interface DeliveryRecord extends PushDeliveryView {
  readonly sourceDedupeKey: string;
  readonly coalesceGroup: string | null;
  claimedAt: number | null;
}

interface EventRecord {
  readonly dedupeKey: string;
  readonly fingerprint: string;
  readonly source: AttentionSource;
  readonly target: AttentionTargetRef;
  readonly gatewayId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly coalesceGroup: string | null;
  readonly preview: PushNotificationPreview | null;
  readonly deliveryIds: string[];
}

export interface PushOutboxOptions {
  readonly directory: PushTargetDirectory;
  readonly handles?: OpaqueTargetHandleRegistry;
  readonly now?: () => number;
  readonly makeDeliveryId?: () => string;
  readonly maxEvents?: number;
  readonly maxQueuedPerDevice?: number;
  readonly maxAttempts?: number;
  readonly retentionMs?: number;
  readonly defaultTtlMs?: number;
  readonly hideNotificationPreviews?: boolean;
}

function validTarget(target: AttentionTargetRef): boolean {
  return (
    (target.kind === "inbox_item" || target.kind === "session") &&
    isResourceIdentifier(target.id)
  );
}

function cloneView(record: DeliveryRecord): PushDeliveryView {
  return Object.freeze({
    deliveryId: record.deliveryId,
    deviceId: record.deviceId,
    gatewayId: record.gatewayId,
    platform: record.platform,
    routeId: record.routeId,
    targetHandle: record.targetHandle,
    hideNotificationPreviews: record.hideNotificationPreviews,
    state: record.state,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    nextAttemptAt: record.nextAttemptAt,
    attempts: record.attempts,
    maxAttempts: record.maxAttempts,
    coalescedCount: record.coalescedCount,
  });
}

function terminalState(state: OutboxDeliveryState): boolean {
  return (
    state === "delivered" ||
    state === "failed_before_acceptance" ||
    state === "outcome_unknown" ||
    state === "expired"
  );
}

export class AttentionPushOutbox {
  readonly handles: OpaqueTargetHandleRegistry;
  private readonly directory: PushTargetDirectory;
  private readonly now: () => number;
  private readonly makeDeliveryId: () => string;
  private readonly maxEvents: number;
  private readonly maxQueuedPerDevice: number;
  private readonly maxAttempts: number;
  private readonly retentionMs: number;
  private readonly defaultTtlMs: number;
  private readonly hideNotificationPreviews: boolean;
  private readonly events = new Map<string, EventRecord>();
  private readonly deliveries = new Map<string, DeliveryRecord>();

  constructor(options: PushOutboxOptions) {
    this.directory = options.directory;
    this.handles = options.handles ?? new OpaqueTargetHandleRegistry();
    this.now = options.now ?? Date.now;
    this.makeDeliveryId = options.makeDeliveryId ?? randomUUID;
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_OUTBOX_EVENTS;
    this.maxQueuedPerDevice =
      options.maxQueuedPerDevice ?? DEFAULT_MAX_QUEUED_DELIVERIES_PER_DEVICE;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_PUSH_ATTEMPTS;
    this.retentionMs = options.retentionMs ?? DEFAULT_DELIVERY_RETENTION_MS;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_ATTENTION_TTL_MS;
    if (
      options.hideNotificationPreviews !== undefined &&
      typeof options.hideNotificationPreviews !== "boolean"
    ) {
      throw new TypeError("hideNotificationPreviews must be a boolean");
    }
    this.hideNotificationPreviews = options.hideNotificationPreviews ?? false;
    for (const value of [
      this.maxEvents,
      this.maxQueuedPerDevice,
      this.maxAttempts,
      this.retentionMs,
      this.defaultTtlMs,
    ]) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new RangeError("Push outbox limits must be positive integers");
      }
    }
  }

  enqueue(input: EnqueueAttentionInput, now = this.now()): EnqueueAttentionResult {
    if (
      !isDomainIdentifier(input.userId) ||
      !isDomainIdentifier(input.gatewayId) ||
      !validTarget(input.target) ||
      !Number.isSafeInteger(now) ||
      (input.hideNotificationPreviews !== undefined &&
        typeof input.hideNotificationPreviews !== "boolean")
    ) {
      return { status: "invalid_event" };
    }
    this.prune(now);

    let dedupeKey: string;
    try {
      dedupeKey = attentionDedupeKey(input.source);
    } catch {
      return { status: "invalid_event" };
    }
    const fingerprint = `${dedupeKey}\0${input.target.kind}\0${input.target.id}`;
    const previous = this.events.get(dedupeKey);
    if (previous) {
      if (previous.fingerprint !== fingerprint) return { status: "conflict", dedupeKey };
      return {
        status: "duplicate",
        dedupeKey,
        deliveryIds: Object.freeze([...previous.deliveryIds]),
      };
    }
    if (this.events.size >= this.maxEvents) {
      return { status: "capacity_exhausted", dedupeKey };
    }

    const ttl = input.ttlMs ?? this.defaultTtlMs;
    if (!Number.isSafeInteger(ttl) || ttl < 1_000 || ttl > MAX_ATTENTION_TTL_MS) {
      return { status: "invalid_event" };
    }
    const coalesceGroup =
      input.coalesceGroup === undefined ? defaultCoalesceGroup(input.source) : input.coalesceGroup;
    if (
      coalesceGroup !== null &&
      (typeof coalesceGroup !== "string" || !isResourceIdentifier(coalesceGroup))
    ) {
      return { status: "invalid_event" };
    }

    const targets = this.directory
      .listTargets(input.gatewayId)
      .filter((target) => isPushDirectoryTarget(target) && target.userId === input.userId);
    const eventHidesPreviews =
      this.hideNotificationPreviews || input.hideNotificationPreviews === true;
    const storedPreview: PushNotificationPreview | null =
      !eventHidesPreviews && input.preview
        ? Object.freeze({ ...input.preview })
        : null;
    const event: EventRecord = {
      dedupeKey,
      fingerprint,
      source: Object.freeze({ ...input.source }),
      target: Object.freeze({ ...input.target }),
      gatewayId: input.gatewayId,
      createdAt: now,
      expiresAt: now + ttl,
      coalesceGroup,
      preview: storedPreview,
      deliveryIds: [],
    };
    if (targets.length === 0) {
      this.events.set(dedupeKey, event);
      return { status: "no_targets", dedupeKey };
    }

    let coalescedDeliveries = 0;
    let skippedRateLimitedTargets = 0;
    for (const target of targets) {
      const targetHidesPreviews =
        eventHidesPreviews || target.hideNotificationPreviews === true;
      const existing = [...this.deliveries.values()]
        .filter(
          (record) =>
            record.state === "queued" &&
            record.attempts === 0 &&
            record.deviceId === target.deviceId &&
            record.expiresAt > now &&
            coalesceGroup !== null &&
            record.coalesceGroup === coalesceGroup,
        )
        .sort((left, right) => right.createdAt - left.createdAt)[0];
      if (existing) {
        const oldHandle = existing.targetHandle;
        const newHandle = this.createHandle(input, target.deviceId, now, ttl, event);
        const replacement: DeliveryRecord = {
          ...existing,
          targetHandle: newHandle,
          hideNotificationPreviews:
            existing.hideNotificationPreviews || targetHidesPreviews,
          sourceDedupeKey: dedupeKey,
          nextAttemptAt: now,
          expiresAt: event.expiresAt,
          coalescedCount: existing.coalescedCount + 1,
        };
        this.handles.revoke(oldHandle);
        this.deliveries.set(replacement.deliveryId, replacement);
        event.deliveryIds.push(replacement.deliveryId);
        coalescedDeliveries += 1;
        continue;
      }

      const pendingForDevice = [...this.deliveries.values()].filter(
        (record) =>
          record.deviceId === target.deviceId &&
          !terminalState(record.state) &&
          record.expiresAt > now,
      ).length;
      if (pendingForDevice >= this.maxQueuedPerDevice) {
        skippedRateLimitedTargets += 1;
        continue;
      }

      const deliveryId = this.makeDeliveryId();
      if (!isDomainIdentifier(deliveryId) || this.deliveries.has(deliveryId)) {
        throw new Error("Delivery ID generator returned an invalid or duplicate ID");
      }
      const targetHandle = this.createHandle(input, target.deviceId, now, ttl, event);
      const record: DeliveryRecord = Object.freeze({
        deliveryId,
        deviceId: target.deviceId,
        gatewayId: input.gatewayId,
        platform: target.platform,
        routeId: target.routeId,
        targetHandle,
        hideNotificationPreviews: targetHidesPreviews,
        state: "queued",
        createdAt: now,
        expiresAt: event.expiresAt,
        nextAttemptAt: now,
        attempts: 0,
        maxAttempts: this.maxAttempts,
        coalescedCount: 0,
        sourceDedupeKey: dedupeKey,
        coalesceGroup,
        claimedAt: null,
      });
      this.deliveries.set(deliveryId, record);
      event.deliveryIds.push(deliveryId);
    }
    this.events.set(dedupeKey, event);

    if (event.deliveryIds.length === 0) {
      return { status: "rate_limited", dedupeKey };
    }
    return {
      status: "enqueued",
      dedupeKey,
      deliveryIds: Object.freeze([...event.deliveryIds]),
      coalescedDeliveries,
      skippedRateLimitedTargets,
    };
  }

  claimDue(limit = 100, now = this.now()): GatewayPushDelivery[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
      throw new RangeError("claim limit must be an integer from 1 to 1000");
    }
    this.prune(now);
    const candidates = [...this.deliveries.values()]
      .filter(
        (record) =>
          record.state === "queued" &&
          record.nextAttemptAt <= now &&
          record.expiresAt > now &&
          record.attempts < record.maxAttempts,
      )
      .sort(
        (left, right) =>
          left.nextAttemptAt - right.nextAttemptAt ||
          left.createdAt - right.createdAt ||
          left.deliveryId.localeCompare(right.deliveryId),
      )
      .slice(0, limit);
    const claimed: GatewayPushDelivery[] = [];
    for (const record of candidates) {
      const next: DeliveryRecord = {
        ...record,
        state: "claimed",
        attempts: record.attempts + 1,
        claimedAt: now,
      };
      this.deliveries.set(record.deliveryId, next);
      claimed.push(
        Object.freeze({
          deviceId: next.deviceId,
          gatewayId: next.gatewayId,
          platform: next.platform,
          routeId: next.routeId,
          deliveryId: next.deliveryId,
          targetHandle: next.targetHandle,
          expiresAt: next.expiresAt,
          hideNotificationPreviews: next.hideNotificationPreviews,
        }),
      );
    }
    return claimed;
  }

  acknowledge(
    deliveryId: string,
    outcome: DeliveryAcknowledgement,
    now = this.now(),
  ): PushDeliveryView | null {
    const current = this.deliveries.get(deliveryId);
    if (!current || current.state !== "claimed") return null;
    let next: DeliveryRecord;
    if (outcome.status === "accepted") {
      next = { ...current, state: "delivered" };
    } else if (outcome.status === "outcome_unknown") {
      next = { ...current, state: "outcome_unknown" };
    } else if (
      outcome.retryable &&
      current.attempts < current.maxAttempts &&
      current.expiresAt > now
    ) {
      const delay = outcome.retryAfterMs ?? 0;
      if (!Number.isSafeInteger(delay) || delay < 0 || delay > 24 * 60 * 60_000) {
        return null;
      }
      next = {
        ...current,
        state: "queued",
        nextAttemptAt: now + delay,
        claimedAt: null,
      };
    } else {
      next = { ...current, state: "failed_before_acceptance" };
    }
    this.deliveries.set(deliveryId, next);
    return cloneView(next);
  }

  getDelivery(deliveryId: string): PushDeliveryView | null {
    const record = this.deliveries.get(deliveryId);
    return record ? cloneView(record) : null;
  }

  buildProviderPayload(
    deliveryId: string,
    provider: PushProviderFormat,
  ): ProviderPushPayload | null {
    const record = this.deliveries.get(deliveryId);
    if (!record || record.state === "expired") return null;
    const event = this.events.get(record.sourceDedupeKey);
    if (!event) return null;
    const delivery: GatewayPushDelivery = Object.freeze({
      deviceId: record.deviceId,
      gatewayId: record.gatewayId,
      platform: record.platform,
      routeId: record.routeId,
      deliveryId: record.deliveryId,
      targetHandle: record.targetHandle,
      expiresAt: record.expiresAt,
      hideNotificationPreviews: record.hideNotificationPreviews,
    });
    return buildProviderPushPayload({
      provider,
      delivery,
      eventCategory: event.source.kind,
      hideNotificationPreviews: record.hideNotificationPreviews,
      preview: record.hideNotificationPreviews
        ? undefined
        : (event.preview ?? undefined),
    });
  }

  prune(now: number): number {
    let removed = 0;
    for (const [deliveryId, record] of this.deliveries) {
      if (
        (record.state === "queued" || record.state === "claimed") &&
        record.expiresAt <= now
      ) {
        this.deliveries.set(
          deliveryId,
          Object.freeze({ ...record, state: "expired" as const, claimedAt: null }),
        );
      }
      if (record.expiresAt + this.retentionMs <= now) {
        this.deliveries.delete(deliveryId);
        removed += 1;
      }
    }
    for (const [key, event] of this.events) {
      if (event.expiresAt + this.retentionMs > now) continue;
      if (event.deliveryIds.every((id) => !this.deliveries.has(id))) {
        this.events.delete(key);
      }
    }
    this.handles.prune(now);
    return removed;
  }

  eventCount(): number {
    return this.events.size;
  }

  queuedDeliveryCount(): number {
    return [...this.deliveries.values()].filter((record) => record.state === "queued").length;
  }

  private createHandle(
    input: EnqueueAttentionInput,
    deviceId: string,
    now: number,
    ttlMs: number,
    event: EventRecord,
  ): string {
    const binding: OpaqueTargetBindingInput = {
      userId: input.userId,
      gatewayId: input.gatewayId,
      deviceId,
      source: event.source,
      target: event.target,
      now,
      ttlMs,
    };
    return this.handles.create(binding);
  }
}
