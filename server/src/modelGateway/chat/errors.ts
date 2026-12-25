export type ModelChatErrorCode =
  | "invalid_request"
  | "assistant_not_found"
  | "chat_not_found"
  | "attempt_not_found"
  | "citation_not_found"
  | "assistant_revision_conflict"
  | "operation_payload_conflict"
  | "chat_busy"
  | "chat_has_active_attempt"
  | "model_endpoint_unavailable"
  | "model_protocol_unsupported"
  | "model_not_available"
  | "streaming_unsupported"
  | "attempt_not_cancelable"
  | "loopback_required"
  | "internal_error";

export class ModelChatError extends Error {
  constructor(
    readonly status: number,
    readonly code: ModelChatErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ModelChatError";
  }
}

export function isModelChatError(value: unknown): value is ModelChatError {
  return value instanceof ModelChatError;
}
