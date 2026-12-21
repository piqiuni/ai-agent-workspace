const MOBILE_PAIRING_REQUEST_ID_PATTERN =
  /^mpr:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isMobilePairingRequestId(value: unknown): value is string {
  return typeof value === "string" && MOBILE_PAIRING_REQUEST_ID_PATTERN.test(value);
}

export type MobilePairingRequestIdResolution =
  | { readonly ok: true; readonly requestId: string }
  | {
      readonly ok: false;
      readonly code: "invalid_pairing_request" | "pairing_replay_detected";
      readonly message: string;
      readonly status: 400 | 409;
    };

export function resolveMobilePairingRequestId(
  supplied: unknown,
  next: () => string,
  exists: (requestId: string) => unknown,
): MobilePairingRequestIdResolution {
  if (supplied !== undefined && !isMobilePairingRequestId(supplied)) {
    return {
      ok: false,
      code: "invalid_pairing_request",
      message: "pairing request id is invalid",
      status: 400,
    };
  }
  const requestId = supplied ?? next();
  if (supplied !== undefined && exists(requestId) !== null) {
    return {
      ok: false,
      code: "pairing_replay_detected",
      message: "pairing request id was already used",
      status: 409,
    };
  }
  return { ok: true, requestId };
}
