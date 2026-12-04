/**
 * Internal runtime contract for delegated execution.
 *
 * A ProviderAdapter owns Provider semantics; a HostExecutor owns Host,
 * Workspace and Worktree boundaries. The Hub store is the only authority for
 * persisted state. Nothing in this module starts a process, contacts a model,
 * or grants a permission. See docs/adr/0012-delegation-provider-executor-boundaries.md.
 *
 * Composition root: implementation lives under ./delegation/runtime/.
 */

export {
  DELEGATION_RUNTIME_STATES,
  DELEGATION_RUNTIME_TERMINAL_STATES,
  DelegationRuntimeError,
  canTransitionRuntime,
  isTerminalRuntimeState,
} from "./delegation/runtime/lifecycle.js";
export type {
  DelegationRuntimeState,
  DelegationRuntimeTerminalState,
} from "./delegation/runtime/lifecycle.js";

export {
  RUNTIME_RESULT_ARTIFACT_LIMIT,
  RUNTIME_RESULT_ERROR_LIMIT,
  RUNTIME_RESULT_FILES_LIMIT,
  RUNTIME_RESULT_SERIALIZED_LIMIT,
  RUNTIME_RESULT_SUMMARY_LIMIT,
  boundRuntimeResult,
  redactRuntimeSecrets,
} from "./delegation/runtime/results.js";
export type {
  DelegationRuntimeResult,
  ProviderAdapterResult,
} from "./delegation/runtime/results.js";

export {
  PROVIDER_RUNTIME_ADAPTER_ID,
  PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS,
  PROVIDER_RUNTIME_CAPABILITY_REVISION,
  PROVIDER_RUNTIME_INVENTORY_REVISION,
  PROVIDER_RUNTIME_METHODS,
  PROVIDER_RUNTIME_OUTCOME,
  PROVIDER_RUNTIME_PRESENCE,
  PROVIDER_RUNTIME_PROTOCOL_VERSION,
  PROVIDER_RUNTIME_SCHEMA,
  PROVIDER_RUNTIME_TRANSPORTS,
  assertUsableProviderRuntimeCapabilities,
  parseProviderRuntimeCapabilityEvidence,
  providerRuntimeCapabilitiesFromMethods,
} from "./delegation/runtime/capabilities.js";
export type {
  ProviderAdapterCapabilities,
  ProviderAdapterMode,
  ProviderRuntimeCapabilityEvidenceV1,
  ProviderRuntimeCapabilityName,
  ProviderRuntimeMethodEvidence,
  ProviderRuntimeTransport,
} from "./delegation/runtime/capabilities.js";

export { assertUsableProviderAdapter } from "./delegation/runtime/adapter.js";
export type {
  ProviderAdapter,
  ProviderAdapterDescriptor,
  ProviderAdapterEvent,
  ProviderAdapterEventBatch,
  ProviderCancelOutcome,
  ProviderStartAccepted,
  ProviderStartOutcome,
  ProviderStartRejected,
  ProviderStartRequest,
} from "./delegation/runtime/adapter.js";

export {
  HOST_EXECUTOR_REQUEST_VERSION,
  RUNTIME_TASK_PROMPT_LIMIT,
  validateHostExecutorRequest,
} from "./delegation/runtime/hostExecutor.js";
export type {
  HostExecutorRequestV1,
  HostExecutorValidation,
} from "./delegation/runtime/hostExecutor.js";

export type {
  DelegationRuntimeInsert,
  DelegationRuntimeRun,
  DelegationRuntimeStore,
  DelegationRuntimeTransition,
  DelegationRuntimeTransitionPatch,
} from "./delegation/runtime/store.js";

export { startRuntimeExecution } from "./delegation/runtime/admission.js";
export type { StartRuntimeInput } from "./delegation/runtime/admission.js";
export { requestRuntimeCancellation } from "./delegation/runtime/cancellation.js";
export { applyRuntimeEvent } from "./delegation/runtime/events.js";
