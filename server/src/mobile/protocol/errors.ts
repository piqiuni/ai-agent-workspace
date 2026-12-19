import { isProtocolErrorCode, type ProtocolError, type ProtocolErrorCode } from "@sovrel/mobile-contracts";

const DEFAULT_MESSAGE_KEYS: Readonly<Record<ProtocolErrorCode, string>> = Object.freeze({
  protocol_unsupported: "mobile.error.protocol_unsupported",
  protocol_violation: "mobile.error.protocol_violation",
  unexpected_message: "mobile.error.unexpected_message",
  not_ready: "mobile.error.not_ready",
  message_too_large: "mobile.error.message_too_large",
  unsupported_capability: "mobile.error.unsupported_capability",
  invalid_params: "mobile.error.invalid_params",
  unauthenticated: "mobile.error.unauthenticated",
  authorization_revoked: "mobile.error.authorization_revoked",
  forbidden: "mobile.error.forbidden",
  not_found: "mobile.error.not_found",
  conflict: "mobile.error.conflict",
  rate_limited: "mobile.error.rate_limited",
  busy: "mobile.error.busy",
  slow_consumer: "mobile.error.slow_consumer",
  resync_required: "mobile.error.resync_required",
  cursor_expired: "mobile.error.cursor_expired",
  page_token_expired: "mobile.error.page_token_expired",
  subscription_limit_reached: "mobile.error.subscription_limit_reached",
  operation_id_reused: "mobile.error.operation_id_reused",
  operation_in_progress: "mobile.error.operation_in_progress",
  operation_outcome_unknown: "mobile.error.operation_outcome_unknown",
  operation_history_expired: "mobile.error.operation_history_expired",
  deadline_exceeded: "mobile.error.deadline_exceeded",
  transport_unavailable: "mobile.error.transport_unavailable",
  upstream_failed: "mobile.error.upstream_failed",
  provider_unsupported: "mobile.error.provider_unsupported",
  internal_error: "mobile.error.internal_error",
});

const MESSAGE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_SAFE_DETAIL = 256;

export interface MobileProtocolErrorOptions {
  readonly code: ProtocolErrorCode;
  readonly messageKey?: string;
  readonly detail?: string;
  readonly operationId?: string;
  readonly resource?: { readonly kind: string; readonly id: string };
  readonly safeToRetrySameOperation?: boolean;
  readonly retryAfterMs?: number;
}

export class MobileProtocolError extends Error {
  readonly code: ProtocolErrorCode;
  readonly messageKey: string;
  readonly detail?: string;
  readonly operationId?: string;
  readonly resource?: { readonly kind: string; readonly id: string };
  readonly safeToRetrySameOperation: boolean;
  readonly retryAfterMs?: number;

  constructor(options: MobileProtocolErrorOptions) {
    const messageKey = options.messageKey ?? DEFAULT_MESSAGE_KEYS[options.code];
    super(messageKey);
    this.name = "MobileProtocolError";
    this.code = options.code;
    this.messageKey = MESSAGE_KEY_PATTERN.test(messageKey)
      ? messageKey
      : DEFAULT_MESSAGE_KEYS[options.code];
    this.detail = options.detail === undefined ? undefined : sanitizeProtocolDetail(options.detail);
    this.operationId = options.operationId;
    this.resource = options.resource;
    this.safeToRetrySameOperation = options.safeToRetrySameOperation === true;
    this.retryAfterMs = validRetryAfter(options.retryAfterMs);
  }

  toProtocolError(): ProtocolError {
    return normalizeProtocolError(this);
  }
}

export class MobileProtocolDisabledError extends Error {
  readonly rawValue: string | undefined;

  constructor(rawValue: string | undefined) {
    super("Mobile protocol is disabled");
    this.name = "MobileProtocolDisabledError";
    this.rawValue = rawValue;
  }
}

export function sanitizeProtocolDetail(value: string): string {
  const singleLine = String(value)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(Bearer\s+)[^\s,;]+/gi, "$1[redacted]")
    .replace(
      /((?:api[_-]?key|token|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*)[^\s,;]+/gi,
      "$1[redacted]",
    )
    .replace(/\bsk-[A-Za-z0-9._-]{6,}\b/g, "[redacted-key]")
    .replace(/(?:[A-Za-z]:\\|\/(?:Users|home|root|etc|var)\/)[^\s"']+/g, "[redacted-path]");
  return singleLine.slice(0, MAX_SAFE_DETAIL);
}

export function normalizeProtocolError(error: unknown): ProtocolError {
  if (!(error instanceof MobileProtocolError)) {
    return {
      code: "internal_error",
      messageKey: DEFAULT_MESSAGE_KEYS.internal_error,
      safeToRetrySameOperation: false,
    };
  }
  const code = isProtocolErrorCode(error.code) ? error.code : "internal_error";
  return {
    code,
    messageKey: MESSAGE_KEY_PATTERN.test(error.messageKey)
      ? error.messageKey
      : DEFAULT_MESSAGE_KEYS[code],
    ...(error.detail === undefined ? {} : { detail: sanitizeProtocolDetail(error.detail) }),
    ...(error.operationId === undefined ? {} : { operationId: error.operationId }),
    ...(error.resource === undefined
      ? {}
      : { resource: { kind: error.resource.kind, id: error.resource.id } }),
    safeToRetrySameOperation: error.safeToRetrySameOperation === true,
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
  };
}

export function protocolErrorFor(code: ProtocolErrorCode, options: Partial<MobileProtocolErrorOptions> = {}): ProtocolError {
  return new MobileProtocolError({ ...options, code }).toProtocolError();
}

function validRetryAfter(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(Math.round(value), 24 * 60 * 60 * 1000);
}
