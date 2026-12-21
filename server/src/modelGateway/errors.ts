export type ModelGatewayErrorCode =
  | "invalid_request"
  | "invalid_user_id"
  | "invalid_endpoint_id"
  | "invalid_display_name"
  | "invalid_protocol"
  | "invalid_auth_mode"
  | "invalid_network_class"
  | "invalid_base_url"
  | "unsafe_base_url"
  | "network_policy_mismatch"
  | "network_verification_timeout"
  | "request_canceled"
  | "protocol_auth_mismatch"
  | "credential_required"
  | "credential_present"
  | "invalid_credential"
  | "credential_clear_confirmation_required"
  | "credential_not_found"
  | "credential_unavailable"
  | "credential_corrupt"
  | "credential_revision_conflict"
  | "credential_rotation_required"
  | "model_endpoint_not_found"
  | "model_endpoint_revision_conflict"
  | "invalid_models"
  | "invalid_timeout"
  | "invalid_list_options"
  | "endpoint_id_collision"
  | "model_endpoint_corrupt"
  | "internal_error";

/** Stable, content-free API error. Messages must never include a credential. */
export class ModelGatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: ModelGatewayErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ModelGatewayError";
  }
}

export function isModelGatewayError(value: unknown): value is ModelGatewayError {
  return value instanceof ModelGatewayError;
}
