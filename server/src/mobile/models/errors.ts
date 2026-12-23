export type MobileModelDomainErrorCode =
  | "stream_capacity"
  | "stream_listeners"
  | "prompt_capacity"
  | "prompt_conflict"
  | "prompt_invalid"
  | "prompt_missing"
  | "recovery_too_large"
  | "page_token_invalid";

export class MobileModelDomainError extends Error {
  constructor(
    readonly code: MobileModelDomainErrorCode,
    readonly messageKey: string,
  ) {
    super(code);
    this.name = "MobileModelDomainError";
  }
}
