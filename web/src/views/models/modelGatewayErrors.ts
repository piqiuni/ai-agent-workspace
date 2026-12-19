import type { MessageKey } from '../../i18n/types';

const ERROR_KEYS: Readonly<Record<string, MessageKey>> = Object.freeze({
  loopback_required: 'models.error.loopback_required',
  model_endpoint_unavailable: 'models.error.model_endpoint_unavailable',
  endpoint_unavailable: 'models.error.model_endpoint_unavailable',
  model_protocol_unsupported: 'models.error.model_protocol_unsupported',
  model_not_available: 'models.error.model_not_available',
  streaming_unsupported: 'models.error.streaming_unsupported',
  chat_busy: 'models.error.chat_busy',
  operation_payload_conflict: 'models.error.operation_payload_conflict',
  attempt_not_cancelable: 'models.error.attempt_not_cancelable',
  credential_unavailable: 'models.error.credential_unavailable',
  credential_corrupt: 'models.error.credential_corrupt',
  upstream_auth_failed: 'models.error.upstream_auth_failed',
  upstream_rate_limited: 'models.error.upstream_rate_limited',
  upstream_failed: 'models.error.upstream_failed',
  unauthenticated: 'models.error.unauthorized',
  unauthorized: 'models.error.unauthorized',
});

export function modelErrorKey(code: string | null | undefined): MessageKey {
  if (!code) return 'models.error.generic';
  return ERROR_KEYS[code] ?? 'models.error.generic';
}
