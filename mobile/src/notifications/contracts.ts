export const PUSH_ENVELOPE_VERSION = 1 as const;
const OPAQUE_ID = /^[A-Za-z0-9_-]{22,128}$/;
const SAFE_TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$/;

export interface OpaquePushEnvelope {
  readonly v: typeof PUSH_ENVELOPE_VERSION;
  readonly deliveryId: string;
  readonly targetHandle: string;
}

export type PushEnvelopeParseResult =
  | { readonly ok: true; readonly envelope: OpaquePushEnvelope }
  | { readonly ok: false; readonly reason: "invalid_envelope" };

export function isOpaquePushIdentifier(value: unknown): value is string {
  return typeof value === "string" && OPAQUE_ID.test(value);
}

export function isNotificationTargetId(value: unknown): value is string {
  return typeof value === "string" && SAFE_TARGET_ID.test(value);
}

export function parsePushEnvelope(value: unknown): PushEnvelopeParseResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "invalid_envelope" };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 3 ||
    !keys.includes("v") ||
    !keys.includes("deliveryId") ||
    !keys.includes("targetHandle") ||
    record.v !== PUSH_ENVELOPE_VERSION ||
    !isOpaquePushIdentifier(record.deliveryId) ||
    !isOpaquePushIdentifier(record.targetHandle)
  ) {
    return { ok: false, reason: "invalid_envelope" };
  }
  return {
    ok: true,
    envelope: Object.freeze({
      v: PUSH_ENVELOPE_VERSION,
      deliveryId: record.deliveryId,
      targetHandle: record.targetHandle,
    }),
  };
}
