import type {
  CapabilitySupport,
  DelegationAcceptanceProfileId,
  DelegationPermission,
  ProviderId,
} from "./contracts.js";
import { DELEGATION_ACCEPTANCE_PROFILE_REGISTRY } from "./contracts.js";
import { redactAbsolutePaths } from "./probe.js";

/**
 * Internal runtime contract for delegated execution.
 *
 * A ProviderAdapter owns Provider semantics; a HostExecutor owns Host,
 * Workspace and Worktree boundaries. The Hub store is the only authority for
 * persisted state. Nothing in this module starts a process, contacts a model,
 * or grants a permission. See docs/adr/0012-delegation-provider-executor-boundaries.md.
 */

export const DELEGATION_RUNTIME_STATES = [
  "queued",
  "dispatching",
  "running",
  "cancel_requested",
  "succeeded",
  "failed",
  "canceled",
  "outcome_unknown",
] as const;
export type DelegationRuntimeState = (typeof DELEGATION_RUNTIME_STATES)[number];

export const DELEGATION_RUNTIME_TERMINAL_STATES = [
  "succeeded",
  "failed",
  "canceled",
  "outcome_unknown",
] as const;
export type DelegationRuntimeTerminalState =
  (typeof DELEGATION_RUNTIME_TERMINAL_STATES)[number];

const RUNTIME_TRANSITIONS: Record<
  DelegationRuntimeState,
  readonly DelegationRuntimeState[]
> = {
  queued: ["dispatching", "canceled", "failed"],
  dispatching: ["running", "failed", "cancel_requested", "outcome_unknown"],
  running: ["succeeded", "failed", "canceled", "cancel_requested", "outcome_unknown"],
  cancel_requested: ["canceled", "outcome_unknown"],
  succeeded: [],
  failed: [],
  canceled: [],
  outcome_unknown: [],
};

export function isTerminalRuntimeState(state: DelegationRuntimeState): boolean {
  return (DELEGATION_RUNTIME_TERMINAL_STATES as readonly string[]).includes(state);
}

export function canTransitionRuntime(
  from: DelegationRuntimeState,
  to: DelegationRuntimeState,
): boolean {
  return RUNTIME_TRANSITIONS[from].includes(to);
}

export class DelegationRuntimeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationRuntimeError";
  }
}

function fail(status: number, code: string, message: string): never {
  throw new DelegationRuntimeError(status, code, message);
}

export const RUNTIME_RESULT_SUMMARY_LIMIT = 16_000;
export const RUNTIME_RESULT_ERROR_LIMIT = 2_000;
export const RUNTIME_RESULT_FILES_LIMIT = 512;
export const RUNTIME_RESULT_ARTIFACT_LIMIT = 32;
export const RUNTIME_TASK_PROMPT_LIMIT = 32_000;

/**
 * The persisted result is deliberately smaller than a Provider response. It
 * carries display-safe summary text, repo-relative changed files and opaque
 * artifact identifiers, never a raw transcript, stdout, environment or path.
 */
export interface DelegationRuntimeResult {
  summary: string | null;
  changedFiles: string[];
  artifactRefs: string[];
  errorCode: string | null;
  error: string | null;
  collectedAt: number;
}

export interface ProviderAdapterResult {
  summary?: string | null;
  changedFiles?: string[];
  artifactRefs?: string[];
  errorCode?: string | null;
  error?: string | null;
}

function boundedText(value: string | null | undefined, limit: number): string | null {
  if (typeof value !== "string") return null;
  const redacted = redactAbsolutePaths(value.trim()) ?? "";
  return redacted ? redacted.slice(0, limit) : null;
}

function repoRelativeFile(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 1_024) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return null;
  }
  if (trimmed.split(/[\\/]/).includes("..")) return null;
  return trimmed;
}

export function boundRuntimeResult(
  input: ProviderAdapterResult,
  now = Date.now(),
): DelegationRuntimeResult {
  const changedFiles = Array.isArray(input.changedFiles)
    ? input.changedFiles
        .filter((entry): entry is string => typeof entry === "string")
        .map(repoRelativeFile)
        .filter((entry): entry is string => entry !== null)
        .slice(0, RUNTIME_RESULT_FILES_LIMIT)
    : [];
  const artifactRefs = Array.isArray(input.artifactRefs)
    ? input.artifactRefs
        .filter(
          (entry) =>
            typeof entry === "string"
            && /^[A-Za-z0-9._:@-]{1,200}$/.test(entry.trim()),
        )
        .map((entry) => entry.trim())
        .slice(0, RUNTIME_RESULT_ARTIFACT_LIMIT)
    : [];
  const errorCode =
    typeof input.errorCode === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(input.errorCode)
      ? input.errorCode
      : null;
  return {
    summary: boundedText(input.summary, RUNTIME_RESULT_SUMMARY_LIMIT),
    changedFiles,
    artifactRefs,
    errorCode,
    error: boundedText(input.error, RUNTIME_RESULT_ERROR_LIMIT),
    collectedAt: now,
  };
}

export type ProviderAdapterMode = "native-structured" | "acp" | "pty-opaque";

export interface ProviderAdapterCapabilities {
  start: CapabilitySupport;
  events: CapabilitySupport;
  cancel: CapabilitySupport;
  collect: CapabilitySupport;
}

export interface ProviderAdapterDescriptor {
  providerId: ProviderId;
  adapterId: string;
  version: string;
  mode: ProviderAdapterMode;
  capabilities: ProviderAdapterCapabilities;
  /** Human-reviewable evidence for the declared capabilities, never a grant. */
  evidence: string | null;
  observedAt: number | null;
}

export interface ProviderStartRequest {
  executionId: string;
  delegationId: string;
  providerId: ProviderId;
  permission: DelegationPermission;
}

export interface ProviderStartAccepted {
  accepted: true;
  nativeRunId: string;
}

export interface ProviderStartRejected {
  accepted: false;
  code: string;
  message: string;
}

export type ProviderStartOutcome = ProviderStartAccepted | ProviderStartRejected;

export interface ProviderAdapterEvent {
  kind: "terminal" | "progress" | "approval_required" | "disconnected";
  nativeRunId: string;
  status?: "succeeded" | "failed" | "canceled";
  errorCode?: string;
  error?: string;
  occurredAt?: number;
}

export interface ProviderAdapterEventBatch {
  cursor: string | null;
  events: ProviderAdapterEvent[];
}

export type ProviderCancelOutcome = "acknowledged" | "unsupported" | "unknown";

export interface ProviderAdapter {
  readonly descriptor: ProviderAdapterDescriptor;
  start(request: ProviderStartRequest): Promise<ProviderStartOutcome>;
  events(nativeRunId: string, cursor?: string): Promise<ProviderAdapterEventBatch>;
  cancel(nativeRunId: string): Promise<ProviderCancelOutcome>;
  collect(nativeRunId: string): Promise<ProviderAdapterResult>;
}

/**
 * Fail closed unless this adapter may be used for automatic dispatch. A PTY
 * adapter stays an explicit human-compatibility channel and is never selected
 * as an automatic execution backend.
 */
export function assertUsableProviderAdapter(
  descriptor: ProviderAdapterDescriptor,
  providerId: ProviderId,
): void {
  if (descriptor.providerId !== providerId) {
    fail(
      409,
      "provider_adapter_mismatch",
      `adapter is for ${descriptor.providerId}, not ${providerId}`,
    );
  }
  if (!descriptor.adapterId || !descriptor.version) {
    fail(409, "provider_adapter_unverified", "adapter identity or version is missing");
  }
  if (descriptor.mode === "pty-opaque") {
    fail(
      409,
      "provider_adapter_pty_opaque",
      "PTY is a human-compatibility path, not an automatic dispatch backend",
    );
  }
  if (descriptor.capabilities.start !== "supported") {
    fail(
      409,
      "provider_adapter_unsupported",
      `adapter start capability is ${descriptor.capabilities.start}`,
    );
  }
  for (const capability of ["events", "collect"] as const) {
    if (descriptor.capabilities[capability] !== "supported") {
      fail(
        409,
        "provider_adapter_unsupported",
        `adapter ${capability} capability is ${descriptor.capabilities[capability]}`,
      );
    }
  }
}

export const HOST_EXECUTOR_REQUEST_VERSION = "host-executor-v1";

export interface HostExecutorRequestV1 {
  version: typeof HOST_EXECUTOR_REQUEST_VERSION;
  executionId: string;
  delegationId: string;
  hostId: string;
  providerId: ProviderId;
  workspace: {
    id: string;
    /** SHA-256 of the verified Workspace identity, not a caller path. */
    rootDigest: string;
  };
  worktree: {
    branch: string;
    directoryId: string;
  };
  policy: {
    permission: DelegationPermission;
    taskPrompt: string;
    /** Controlled profile IDs only; execution remains a separate approval. */
    acceptanceProfileIds: DelegationAcceptanceProfileId[];
    deadline: number;
    cancelEpoch: number;
  };
}

export interface HostExecutorValidation {
  ok: boolean;
  code: string | null;
  message: string | null;
}

const HOST_EXECUTOR_KEYS = new Set([
  "version",
  "executionId",
  "delegationId",
  "hostId",
  "providerId",
  "workspace",
  "worktree",
  "policy",
]);
const WORKSPACE_KEYS = new Set(["id", "rootDigest"]);
const WORKTREE_KEYS = new Set(["branch", "directoryId"]);
const POLICY_KEYS = new Set([
  "permission",
  "taskPrompt",
  "acceptanceProfileIds",
  "deadline",
  "cancelEpoch",
]);

const HOST_EXECUTOR_IDS = ["executionId", "delegationId", "hostId", "providerId"];

function objectOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extraKeys(value: Record<string, unknown>, allowed: Set<string>): string[] {
  return Object.keys(value).filter((key) => !allowed.has(key));
}

function validId(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 200
    && !/[\u0000-\u001f]/.test(value);
}

/**
 * Validate the versioned HostExecutor payload without executing anything.
 * Unknown keys such as `command`, `cwd`, `env` or `shell` are rejected: the
 * Gateway never forwards caller-selected process authority.
 */
export function validateHostExecutorRequest(value: unknown): HostExecutorValidation {
  const invalid = (message: string): HostExecutorValidation => ({
    ok: false,
    code: "invalid_host_executor_request",
    message,
  });
  const request = objectOf(value);
  if (!request) return invalid("request must be an object");
  const extras = extraKeys(request, HOST_EXECUTOR_KEYS);
  if (extras.length) return invalid(`unsupported fields: ${extras.join(", ")}`);
  if (request.version !== HOST_EXECUTOR_REQUEST_VERSION) {
    return invalid(`version must be ${HOST_EXECUTOR_REQUEST_VERSION}`);
  }
  for (const key of HOST_EXECUTOR_IDS) {
    if (!validId(request[key])) return invalid(`${key} is invalid`);
  }
  if (request.providerId !== "codex" && request.providerId !== "agy") {
    return invalid("providerId must be codex or agy");
  }

  const workspace = objectOf(request.workspace);
  if (!workspace) return invalid("workspace is missing");
  const workspaceExtras = extraKeys(workspace, WORKSPACE_KEYS);
  if (workspaceExtras.length) {
    return invalid(`unsupported workspace fields: ${workspaceExtras.join(", ")}`);
  }
  if (!validId(workspace.id)) return invalid("workspace.id is invalid");
  if (typeof workspace.rootDigest !== "string" || !/^[a-f0-9]{64}$/.test(workspace.rootDigest)) {
    return invalid("workspace.rootDigest must be a SHA-256 hex digest");
  }

  const worktree = objectOf(request.worktree);
  if (!worktree) return invalid("worktree is missing");
  const worktreeExtras = extraKeys(worktree, WORKTREE_KEYS);
  if (worktreeExtras.length) {
    return invalid(`unsupported worktree fields: ${worktreeExtras.join(", ")}`);
  }
  if (
    typeof worktree.branch !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(worktree.branch)
    || worktree.branch.includes("..")
    || worktree.branch.endsWith("/")
  ) {
    return invalid("worktree.branch is invalid");
  }
  if (
    typeof worktree.directoryId !== "string"
    || !/^[A-Za-z0-9._-]{1,120}$/.test(worktree.directoryId)
    || worktree.directoryId === "."
    || worktree.directoryId === ".."
  ) {
    return invalid("worktree.directoryId is invalid");
  }

  const policy = objectOf(request.policy);
  if (!policy) return invalid("policy is missing");
  const policyExtras = extraKeys(policy, POLICY_KEYS);
  if (policyExtras.length) {
    return invalid(`unsupported policy fields: ${policyExtras.join(", ")}`);
  }
  if (policy.permission !== "readonly" && policy.permission !== "workspace"
    && policy.permission !== "full") {
    return invalid("policy.permission is invalid");
  }
  if (
    typeof policy.taskPrompt !== "string"
    || !policy.taskPrompt.trim()
    || policy.taskPrompt.length > RUNTIME_TASK_PROMPT_LIMIT
  ) {
    return invalid("policy.taskPrompt is empty or too long");
  }
  if (!Array.isArray(policy.acceptanceProfileIds)
    || policy.acceptanceProfileIds.length > 4
    || !policy.acceptanceProfileIds.every((entry) =>
      typeof entry === "string"
      && DELEGATION_ACCEPTANCE_PROFILE_REGISTRY.some((profile) => profile.id === entry))) {
    return invalid("policy.acceptanceProfileIds contains an unknown profile");
  }
  if (typeof policy.deadline !== "number" || !Number.isSafeInteger(policy.deadline)
    || policy.deadline <= 0) {
    return invalid("policy.deadline must be a positive integer timestamp");
  }
  if (typeof policy.cancelEpoch !== "number" || !Number.isSafeInteger(policy.cancelEpoch)
    || policy.cancelEpoch < 0) {
    return invalid("policy.cancelEpoch must be a non-negative integer");
  }
  return { ok: true, code: null, message: null };
}

export interface DelegationRuntimeRun {
  executionId: string;
  userId: string;
  delegationId: string;
  providerId: ProviderId;
  hostId: string;
  workspaceId: string;
  state: DelegationRuntimeState;
  revision: number;
  cancelEpoch: number;
  nativeRunId: string | null;
  adapterVersion: string | null;
  result: DelegationRuntimeResult | null;
  errorCode: string | null;
  error: string | null;
  startedAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DelegationRuntimeInsert {
  executionId: string;
  userId: string;
  delegationId: string;
  providerId: ProviderId;
  hostId: string;
  workspaceId: string;
  adapterVersion: string | null;
  now?: number;
}

export interface DelegationRuntimeTransitionPatch {
  nativeRunId?: string | null;
  adapterVersion?: string | null;
  result?: DelegationRuntimeResult | null;
  errorCode?: string | null;
  error?: string | null;
  cancelEpoch?: number;
  startedAt?: number | null;
  endedAt?: number | null;
}

export interface DelegationRuntimeTransition {
  userId: string;
  executionId: string;
  expectedRevision: number;
  expectedStates: DelegationRuntimeState[];
  nextState: DelegationRuntimeState;
  patch?: DelegationRuntimeTransitionPatch;
  now?: number;
}

/**
 * The store must implement CAS transitions: a transition applies only when the
 * persisted revision and state still match the caller's observation. A `null`
 * result means "lost the race", never "retry harder".
 */
export interface DelegationRuntimeStore {
  insert(input: DelegationRuntimeInsert): DelegationRuntimeRun | null;
  get(userId: string, executionId: string): DelegationRuntimeRun | null;
  transition(input: DelegationRuntimeTransition): DelegationRuntimeRun | null;
}

export interface StartRuntimeInput {
  userId: string;
  executionId: string;
  delegationId: string;
  providerId: ProviderId;
  hostId: string;
  workspaceId: string;
  permission: DelegationPermission;
}

function settleUnknown(
  store: DelegationRuntimeStore,
  run: DelegationRuntimeRun,
  errorCode: string,
  message: string,
  now: number,
): DelegationRuntimeRun {
  const bounded = boundedText(message, RUNTIME_RESULT_ERROR_LIMIT);
  const next = store.transition({
    userId: run.userId,
    executionId: run.executionId,
    expectedRevision: run.revision,
    expectedStates: [run.state],
    nextState: "outcome_unknown",
    patch: { errorCode, error: bounded, endedAt: now },
    now,
  });
  if (!next) {
    fail(
      409,
      "runtime_state_conflict",
      "runtime state changed before the unknown outcome could be recorded",
    );
  }
  return next;
}

export async function startRuntimeExecution(
  store: DelegationRuntimeStore,
  adapter: ProviderAdapter,
  input: StartRuntimeInput,
  now = Date.now(),
): Promise<DelegationRuntimeRun> {
  assertUsableProviderAdapter(adapter.descriptor, input.providerId);

  const created = store.insert({
    executionId: input.executionId,
    userId: input.userId,
    delegationId: input.delegationId,
    providerId: input.providerId,
    hostId: input.hostId,
    workspaceId: input.workspaceId,
    adapterVersion: adapter.descriptor.version,
    now,
  });
  if (!created) {
    fail(
      409,
      "runtime_execution_exists",
      "this delegation already has a runtime execution; it was not replayed",
    );
  }

  const dispatching = store.transition({
    userId: input.userId,
    executionId: input.executionId,
    expectedRevision: created.revision,
    expectedStates: ["queued"],
    nextState: "dispatching",
    now,
  });
  if (!dispatching) {
    fail(409, "runtime_state_conflict", "runtime execution was claimed by another transition");
  }

  let start: ProviderStartOutcome;
  try {
    start = await adapter.start({
      executionId: input.executionId,
      delegationId: input.delegationId,
      providerId: input.providerId,
      permission: input.permission,
    });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : "adapter start threw";
    return settleUnknown(
      store,
      dispatching,
      "adapter_start_outcome_unknown",
      `Provider adapter did not return a start result: ${detail}`,
      now,
    );
  }

  if (!start.accepted) {
    const current = store.get(input.userId, input.executionId);
    if (current?.state === "cancel_requested") {
      return settleUnknown(
        store,
        current,
        "cancel_race_during_start",
        "Cancellation raced with a rejected start; the Provider outcome is unknown",
        now,
      );
    }
    const rejected = store.transition({
      userId: input.userId,
      executionId: input.executionId,
      expectedRevision: dispatching.revision,
      expectedStates: ["dispatching"],
      nextState: "failed",
      patch: {
        errorCode: boundedText(start.code, 128),
        error: boundedText(start.message, RUNTIME_RESULT_ERROR_LIMIT),
        endedAt: now,
      },
      now,
    });
    if (!rejected) {
      fail(409, "runtime_state_conflict", "runtime state changed before start rejection was recorded");
    }
    return rejected;
  }

  const running = store.transition({
    userId: input.userId,
    executionId: input.executionId,
    expectedRevision: dispatching.revision,
    expectedStates: ["dispatching"],
    nextState: "running",
    patch: {
      nativeRunId: start.nativeRunId,
      adapterVersion: adapter.descriptor.version,
      startedAt: now,
    },
    now,
  });
  if (!running) {
    const current = store.get(input.userId, input.executionId);
    if (current?.state === "cancel_requested") {
      try {
        await adapter.cancel(start.nativeRunId);
      } catch {
        /* the unknown outcome below is authoritative */
      }
      return settleUnknown(
        store,
        current,
        "cancel_race_after_start",
        "Cancellation was requested while the adapter accepted a run; outcome is unknown and will not be replayed",
        now,
      );
    }
    fail(409, "runtime_state_conflict", "runtime state changed before the accepted run was recorded");
  }
  return running;
}

export async function requestRuntimeCancellation(
  store: DelegationRuntimeStore,
  adapter: ProviderAdapter,
  userId: string,
  executionId: string,
  now = Date.now(),
): Promise<DelegationRuntimeRun> {
  const run = store.get(userId, executionId);
  if (!run) fail(404, "runtime_execution_not_found", "runtime execution not found");
  if (isTerminalRuntimeState(run.state)) {
    fail(409, "runtime_already_terminal", `runtime execution is already ${run.state}`);
  }

  if (run.state === "queued") {
    const canceled = store.transition({
      userId,
      executionId,
      expectedRevision: run.revision,
      expectedStates: ["queued"],
      nextState: "canceled",
      patch: { cancelEpoch: run.cancelEpoch + 1, endedAt: now },
      now,
    });
    if (!canceled) {
      fail(409, "runtime_state_conflict", "runtime execution was already claimed");
    }
    return canceled;
  }

  const requested = store.transition({
    userId,
    executionId,
    expectedRevision: run.revision,
    expectedStates: [run.state],
    nextState: "cancel_requested",
    patch: { cancelEpoch: run.cancelEpoch + 1 },
    now,
  });
  if (!requested) {
    fail(409, "runtime_state_conflict", "runtime execution was already claimed");
  }

  // Dispatching without a native run ID cannot be confirmed either way: the
  // adapter may still accept after the cancel request. Do not invent success.
  if (requested.state === "cancel_requested" && !requested.nativeRunId) {
    return settleUnknown(
      store,
      requested,
      "cancel_outcome_unknown",
      "Cancellation was requested before a native run ID existed; outcome is unknown",
      now,
    );
  }

  let outcome: ProviderCancelOutcome;
  try {
    outcome = await adapter.cancel(requested.nativeRunId!);
  } catch {
    outcome = "unknown";
  }
  if (outcome !== "acknowledged") {
    return settleUnknown(
      store,
      requested,
      "cancel_outcome_unknown",
      `Provider cancellation returned ${outcome}; the run must not be replayed`,
      now,
    );
  }
  return requested;
}

export async function applyRuntimeEvent(
  store: DelegationRuntimeStore,
  adapter: ProviderAdapter,
  userId: string,
  executionId: string,
  event: ProviderAdapterEvent,
  now = Date.now(),
): Promise<DelegationRuntimeRun> {
  const run = store.get(userId, executionId);
  if (!run) fail(404, "runtime_execution_not_found", "runtime execution not found");
  // Duplicate or late terminal notifications are not replayed into a new run.
  if (isTerminalRuntimeState(run.state)) return run;
  if (!run.nativeRunId || event.nativeRunId !== run.nativeRunId) {
    fail(409, "runtime_native_run_mismatch", "event does not belong to this native run");
  }

  if (event.kind === "disconnected") {
    return settleUnknown(
      store,
      run,
      "adapter_disconnected",
      "Provider adapter disconnected before a terminal outcome was observed",
      now,
    );
  }
  if (event.kind === "progress" || event.kind === "approval_required") {
    return run;
  }
  if (event.kind !== "terminal") {
    fail(400, "runtime_event_invalid", "unknown adapter event kind");
  }

  if (event.status === "canceled") {
    if (run.state !== "running" && run.state !== "cancel_requested") {
      fail(409, "runtime_state_conflict", `cancel event arrived while ${run.state}`);
    }
    const canceled = store.transition({
      userId,
      executionId,
      expectedRevision: run.revision,
      expectedStates: [run.state],
      nextState: "canceled",
      patch: { endedAt: now },
      now,
    });
    if (!canceled) fail(409, "runtime_state_conflict", "runtime execution was already claimed");
    return canceled;
  }

  if (run.state === "cancel_requested") {
    return settleUnknown(
      store,
      run,
      "cancel_race",
      `Provider reported ${event.status} while cancellation was pending; outcome is unknown`,
      now,
    );
  }
  if (run.state !== "running") {
    fail(409, "runtime_state_conflict", `terminal event arrived while ${run.state}`);
  }

  if (event.status === "failed") {
    const failed = store.transition({
      userId,
      executionId,
      expectedRevision: run.revision,
      expectedStates: ["running"],
      nextState: "failed",
      patch: {
        result: boundRuntimeResult(
          { errorCode: event.errorCode, error: event.error },
          now,
        ),
        errorCode: boundedText(event.errorCode, 128),
        error: boundedText(event.error, RUNTIME_RESULT_ERROR_LIMIT),
        endedAt: now,
      },
      now,
    });
    if (!failed) fail(409, "runtime_state_conflict", "runtime execution was already claimed");
    return failed;
  }

  if (event.status !== "succeeded") {
    fail(400, "runtime_event_invalid", "terminal event is missing a status");
  }

  let outcome: ProviderAdapterResult;
  try {
    outcome = await adapter.collect(event.nativeRunId);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : "adapter collect threw";
    return settleUnknown(
      store,
      run,
      "result_collection_outcome_unknown",
      `Provider reported success but its result could not be collected: ${detail}`,
      now,
    );
  }
  const result = boundRuntimeResult(outcome, now);
  const succeeded = store.transition({
    userId,
    executionId,
    expectedRevision: run.revision,
    expectedStates: ["running"],
    nextState: "succeeded",
    patch: { result, endedAt: now },
    now,
  });
  if (!succeeded) fail(409, "runtime_state_conflict", "runtime execution was already claimed");
  return succeeded;
}
