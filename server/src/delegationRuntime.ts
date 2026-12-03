import type {
  CapabilitySupport,
  DelegationAcceptanceProfileId,
  DelegationPermission,
  ProviderId,
} from "./contracts.js";
import {
  DELEGATION_ACCEPTANCE_PROFILE_REGISTRY,
  MAX_DELEGATION_TASK_PROMPT_LENGTH,
} from "./contracts.js";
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
  cancel_requested: ["cancel_requested", "canceled", "outcome_unknown"],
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

function validNativeRunId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 512
    && !/[\u0000-\u001f\u007f]/.test(value);
}

export const RUNTIME_RESULT_SUMMARY_LIMIT = 16_000;
export const RUNTIME_RESULT_ERROR_LIMIT = 2_000;
export const RUNTIME_RESULT_FILES_LIMIT = 512;
export const RUNTIME_RESULT_ARTIFACT_LIMIT = 32;
export const RUNTIME_RESULT_SERIALIZED_LIMIT = 256 * 1024;
export const RUNTIME_TASK_PROMPT_LIMIT = MAX_DELEGATION_TASK_PROMPT_LENGTH;
const RUNTIME_RESULT_FILE_TEXT_LIMIT = 16_000;
const RUNTIME_RESULT_ARTIFACT_TEXT_LIMIT = 2_000;
const RUNTIME_RESULT_SCAN_MULTIPLIER = 4;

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

function truncateUtf16(value: string, limit: number): string {
  if (value.length <= limit) return value;
  let end = limit;
  const last = end > 0 ? value.charCodeAt(end - 1) : 0;
  const next = end < value.length ? value.charCodeAt(end) : 0;
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function redactRuntimeSecrets(value: string): string {
  return value
    .replace(/\bBearer\s+\S+/gi, "Bearer <redacted>")
    .replace(
      /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|secret)["']?\s*[:=]\s*["']?)[^"'\s,&;]+/gi,
      "$1<redacted>",
    )
    .replace(
      /([?&](?:access_token|refresh_token|token|api_key|key|secret|password)=)[^&#\s]*/gi,
      "$1<redacted>",
    )
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g, "<redacted>")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "<redacted>")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "<redacted>")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "<redacted>")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "<redacted>");
}

function boundedText(value: string | null | undefined, limit: number): string | null {
  if (typeof value !== "string") return null;
  const redacted = redactRuntimeSecrets(redactAbsolutePaths(value.trim()) ?? "");
  const bounded = truncateUtf16(redacted, limit);
  return bounded || null;
}

function boundedErrorCode(value: string | null | undefined): string | null {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value)
    ? value
    : null;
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
  const changedFiles: string[] = [];
  let changedFileTextLength = 0;
  if (Array.isArray(input.changedFiles)) {
    const scanLimit = Math.min(
      input.changedFiles.length,
      RUNTIME_RESULT_FILES_LIMIT * RUNTIME_RESULT_SCAN_MULTIPLIER,
    );
    for (
      let index = 0;
      index < scanLimit && changedFiles.length < RUNTIME_RESULT_FILES_LIMIT;
      index += 1
    ) {
      const entry: unknown = input.changedFiles[index];
      if (typeof entry !== "string") continue;
      const file = repoRelativeFile(entry);
      if (
        file === null
        || changedFileTextLength + file.length > RUNTIME_RESULT_FILE_TEXT_LIMIT
      ) continue;
      changedFiles.push(file);
      changedFileTextLength += file.length;
    }
  }

  const artifactRefs: string[] = [];
  let artifactTextLength = 0;
  if (Array.isArray(input.artifactRefs)) {
    const scanLimit = Math.min(
      input.artifactRefs.length,
      RUNTIME_RESULT_ARTIFACT_LIMIT * RUNTIME_RESULT_SCAN_MULTIPLIER,
    );
    for (
      let index = 0;
      index < scanLimit && artifactRefs.length < RUNTIME_RESULT_ARTIFACT_LIMIT;
      index += 1
    ) {
      const entry: unknown = input.artifactRefs[index];
      if (typeof entry !== "string" || entry.length > 200) continue;
      const artifactRef = entry.trim();
      if (
        !/^[A-Za-z0-9._:@-]{1,200}$/.test(artifactRef)
        || artifactTextLength + artifactRef.length > RUNTIME_RESULT_ARTIFACT_TEXT_LIMIT
      ) continue;
      artifactRefs.push(artifactRef);
      artifactTextLength += artifactRef.length;
    }
  }

  const result: DelegationRuntimeResult = {
    summary: boundedText(input.summary, RUNTIME_RESULT_SUMMARY_LIMIT),
    changedFiles,
    artifactRefs,
    errorCode: boundedErrorCode(input.errorCode),
    error: boundedText(input.error, RUNTIME_RESULT_ERROR_LIMIT),
    collectedAt: now,
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") <= RUNTIME_RESULT_SERIALIZED_LIMIT) {
    return result;
  }

  // The component bounds above normally guarantee this; retain a final guard
  // at the persistence boundary if a future field changes those assumptions.
  result.changedFiles = [];
  result.artifactRefs = [];
  result.summary = truncateUtf16(result.summary ?? "", 8_000) || null;
  result.error = truncateUtf16(result.error ?? "", 1_000) || null;
  return result;
}

export type ProviderAdapterMode = "native-structured" | "acp" | "pty-opaque";

export interface ProviderAdapterCapabilities {
  start: CapabilitySupport;
  events: CapabilitySupport;
  cancel: CapabilitySupport;
  collect: CapabilitySupport;
}

export const PROVIDER_RUNTIME_CAPABILITY_REVISION =
  "provider-runtime-capabilities-v1" as const;
export const PROVIDER_RUNTIME_PROTOCOL_VERSION = "codex-app-server.v2" as const;
export const PROVIDER_RUNTIME_INVENTORY_REVISION =
  "codex-native-structured.v1" as const;
export const PROVIDER_RUNTIME_ADAPTER_ID = "codex-native-structured" as const;
export const PROVIDER_RUNTIME_TRANSPORTS = [
  "app-server-stdio",
  "app-server-websocket",
  "unknown",
] as const;
export type ProviderRuntimeTransport = (typeof PROVIDER_RUNTIME_TRANSPORTS)[number];
export const PROVIDER_RUNTIME_PRESENCE = ["present", "missing", "unknown"] as const;
export const PROVIDER_RUNTIME_SCHEMA = ["v1", "invalid", "unknown"] as const;
export const PROVIDER_RUNTIME_OUTCOME = ["supported", "unsupported", "unknown"] as const;
export type ProviderRuntimeCapabilityName = "start" | "events" | "cancel" | "collect";
export const PROVIDER_RUNTIME_METHODS: Readonly<Record<ProviderRuntimeCapabilityName, string>> =
  Object.freeze({
    start: "codex/native/start",
    events: "codex/native/events",
    cancel: "codex/native/cancel",
    collect: "codex/native/collect",
  });

export interface ProviderRuntimeMethodEvidence {
  method: string;
  presence: (typeof PROVIDER_RUNTIME_PRESENCE)[number];
  schema: (typeof PROVIDER_RUNTIME_SCHEMA)[number];
  outcome: (typeof PROVIDER_RUNTIME_OUTCOME)[number];
}

export interface ProviderRuntimeCapabilityEvidenceV1 {
  revision: typeof PROVIDER_RUNTIME_CAPABILITY_REVISION;
  providerId: ProviderId;
  hostId: string;
  hostUpdatedAt: number;
  /** Protocol descriptor the adapter actually implemented while observing. */
  protocolVersion: string;
  adapterId: string;
  adapterVersion: string;
  /** Pinned method/schema inventory, never inferred from a CLI version. */
  inventoryRevision: string;
  transport: ProviderRuntimeTransport;
  methods: Record<ProviderRuntimeCapabilityName, ProviderRuntimeMethodEvidence>;
  capabilities: ProviderAdapterCapabilities;
  source: "host-report" | "test-fixture";
  observedAt: number;
}

export const PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS = 5 * 60_000;

function evidenceString(value: unknown, limit = 200): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= limit
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function parseMethodEvidence(value: unknown): ProviderRuntimeMethodEvidence | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const observation = value as Record<string, unknown>;
  const keys = Object.keys(observation);
  if (
    keys.length !== 4 ||
    keys.some((key) => !["method", "presence", "schema", "outcome"].includes(key)) ||
    !evidenceString(observation.method) ||
    !(PROVIDER_RUNTIME_PRESENCE as readonly string[]).includes(String(observation.presence)) ||
    !(PROVIDER_RUNTIME_SCHEMA as readonly string[]).includes(String(observation.schema)) ||
    !(PROVIDER_RUNTIME_OUTCOME as readonly string[]).includes(String(observation.outcome))
  ) {
    return null;
  }
  return {
    method: observation.method as string,
    presence: observation.presence as ProviderRuntimeMethodEvidence["presence"],
    schema: observation.schema as ProviderRuntimeMethodEvidence["schema"],
    outcome: observation.outcome as ProviderRuntimeMethodEvidence["outcome"],
  };
}

function capabilitySupportFor(method: ProviderRuntimeMethodEvidence): CapabilitySupport {
  if (method.presence === "missing" || method.outcome === "unsupported") return "unsupported";
  if (method.presence === "present" && method.schema === "v1" && method.outcome === "supported") {
    return "supported";
  }
  return "unknown";
}

export function providerRuntimeCapabilitiesFromMethods(
  methods: Record<ProviderRuntimeCapabilityName, ProviderRuntimeMethodEvidence>,
): ProviderAdapterCapabilities {
  return {
    start: capabilitySupportFor(methods.start),
    events: capabilitySupportFor(methods.events),
    cancel: capabilitySupportFor(methods.cancel),
    collect: capabilitySupportFor(methods.collect),
  };
}

export function parseProviderRuntimeCapabilityEvidence(
  value: unknown,
): ProviderRuntimeCapabilityEvidenceV1 | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const evidence = value as Record<string, unknown>;
  const capabilities = evidence.capabilities;
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    return null;
  }
  const methods = evidence.methods;
  if (!methods || typeof methods !== "object" || Array.isArray(methods)) return null;
  const methodNames = Object.keys(methods);
  if (
    methodNames.length !== 4 ||
    methodNames.some((name) => !(name in PROVIDER_RUNTIME_METHODS))
  ) {
    return null;
  }
  const parsedMethods = {} as Record<ProviderRuntimeCapabilityName, ProviderRuntimeMethodEvidence>;
  for (const name of methodNames as ProviderRuntimeCapabilityName[]) {
    const method = parseMethodEvidence((methods as Record<string, unknown>)[name]);
    if (!method || method.method !== PROVIDER_RUNTIME_METHODS[name]) return null;
    parsedMethods[name] = {
      method: method.method as string,
      presence: method.presence as ProviderRuntimeMethodEvidence["presence"],
      schema: method.schema as ProviderRuntimeMethodEvidence["schema"],
      outcome: method.outcome as ProviderRuntimeMethodEvidence["outcome"],
    };
  }
  const derived = providerRuntimeCapabilitiesFromMethods(parsedMethods);
  const claimed = capabilities as Record<string, unknown>;
  if (
    evidence.revision !== PROVIDER_RUNTIME_CAPABILITY_REVISION
    || typeof evidence.providerId !== "string"
    || !evidenceString(evidence.hostId)
    || !Number.isSafeInteger(evidence.hostUpdatedAt)
    || Number(evidence.hostUpdatedAt) <= 0
    || !evidenceString(evidence.protocolVersion)
    || !evidenceString(evidence.adapterId)
    || !evidenceString(evidence.adapterVersion, 128)
    || !evidenceString(evidence.inventoryRevision)
    || !(PROVIDER_RUNTIME_TRANSPORTS as readonly string[]).includes(String(evidence.transport))
    || (evidence.source !== "host-report" && evidence.source !== "test-fixture")
    || !Number.isSafeInteger(evidence.observedAt)
    || Number(evidence.observedAt) <= 0
    || claimed.start !== derived.start
    || claimed.events !== derived.events
    || claimed.cancel !== derived.cancel
    || claimed.collect !== derived.collect
    || (evidence.transport === "unknown" && Object.values(derived).some((value) => value !== "unknown"))
  ) {
    return null;
  }
  return {
    revision: PROVIDER_RUNTIME_CAPABILITY_REVISION,
    providerId: evidence.providerId as ProviderId,
    hostId: evidence.hostId,
    hostUpdatedAt: Number(evidence.hostUpdatedAt),
    protocolVersion: evidence.protocolVersion,
    adapterId: evidence.adapterId,
    adapterVersion: evidence.adapterVersion as string,
    inventoryRevision: evidence.inventoryRevision,
    transport: evidence.transport as ProviderRuntimeTransport,
    methods: parsedMethods,
    capabilities: derived,
    source: evidence.source as "host-report" | "test-fixture",
    observedAt: Number(evidence.observedAt),
  };
}

export function assertUsableProviderRuntimeCapabilities(
  value: unknown,
  expected: { providerId: ProviderId; hostId: string; now?: number },
  options: { allowTestFixture?: boolean; allowStale?: boolean } = {},
): ProviderRuntimeCapabilityEvidenceV1 {
  const evidence = parseProviderRuntimeCapabilityEvidence(value);
  if (
    !evidence
    || evidence.revision !== PROVIDER_RUNTIME_CAPABILITY_REVISION
    || evidence.providerId !== expected.providerId
    || evidence.hostId !== expected.hostId
  ) {
    fail(409, "provider_adapter_unverified", "versioned Provider runtime capability evidence is missing or invalid");
  }
  if (evidence.source === "test-fixture" && options.allowTestFixture !== true) {
    fail(409, "provider_adapter_unverified", "test-fixture capability evidence cannot authorize production runtime");
  }
  if (
    evidence.protocolVersion !== PROVIDER_RUNTIME_PROTOCOL_VERSION
    || evidence.inventoryRevision !== PROVIDER_RUNTIME_INVENTORY_REVISION
  ) {
    fail(409, "provider_adapter_unverified", "Provider runtime protocol or method inventory is unverified");
  }
  if (
    evidence.adapterId !== PROVIDER_RUNTIME_ADAPTER_ID
    || (evidence.transport !== "app-server-stdio" && evidence.transport !== "app-server-websocket")
  ) {
    fail(409, "provider_adapter_unverified", "Provider runtime transport or adapter is unverified");
  }
  const now = expected.now ?? Date.now();
  if (evidence.observedAt! > now + 60_000
    || (!options.allowStale && now - evidence.observedAt! > PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS)) {
    fail(409, "provider_adapter_unverified", "Provider runtime capability evidence is stale");
  }
  const capabilities = evidence.capabilities;
  for (const capability of ["start", "events", "cancel", "collect"] as const) {
    if (capabilities[capability] !== "supported") {
      fail(
        409,
        capabilities[capability] === "unknown"
          ? "provider_adapter_unverified"
          : "provider_adapter_unsupported",
        `Provider runtime ${capability} capability is ${capabilities[capability]}`,
      );
    }
  }
  return evidence;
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
  /** Bounded task text validated by the HostExecutor request contract. */
  taskPrompt: string;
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
  if (descriptor.capabilities.cancel !== "supported") {
    fail(
      409,
      "provider_adapter_unsupported",
      `adapter cancel capability is ${descriptor.capabilities.cancel}`,
    );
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
  capabilityEvidence: ProviderRuntimeCapabilityEvidenceV1 | null;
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
  capabilityEvidence?: ProviderRuntimeCapabilityEvidenceV1;
  cancelEpoch?: number;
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
  taskPrompt: string;
  cancelEpoch: number;
  capabilityEvidence?: ProviderRuntimeCapabilityEvidenceV1;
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
    capabilityEvidence: input.capabilityEvidence,
    cancelEpoch: input.cancelEpoch,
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
      taskPrompt: input.taskPrompt,
    });
  } catch (cause) {
    const current = store.get(input.userId, input.executionId);
    if (!current) {
      fail(409, "runtime_state_conflict", "runtime execution disappeared during adapter start");
    }
    if (isTerminalRuntimeState(current.state)) return current;
    const detail = cause instanceof Error ? cause.message : "adapter start threw";
    return settleUnknown(
      store,
      current,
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
        errorCode: boundedErrorCode(start.code),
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

  if (!validNativeRunId(start.nativeRunId)) {
    const current = store.get(input.userId, input.executionId);
    if (!current) {
      fail(409, "runtime_state_conflict", "runtime execution disappeared during adapter start");
    }
    if (isTerminalRuntimeState(current.state)) return current;
    return settleUnknown(
      store,
      current,
      "adapter_start_invalid_run_id",
      "Provider accepted a run but returned an unusable native run ID; the outcome is unknown",
      now,
    );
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
        const withNativeRunId = store.transition({
          userId: input.userId,
          executionId: input.executionId,
          expectedRevision: current.revision,
          expectedStates: ["cancel_requested"],
          nextState: "cancel_requested",
          patch: {
            nativeRunId: start.nativeRunId,
            adapterVersion: adapter.descriptor.version,
          },
          now,
        });
        if (!withNativeRunId) {
          const latest = store.get(input.userId, input.executionId);
          if (!latest) fail(409, "runtime_state_conflict", "runtime execution disappeared after adapter start");
          if (isTerminalRuntimeState(latest.state)) return latest;
          return settleUnknown(
            store,
            latest,
            "cancel_race_after_start",
            "Cancellation raced with adapter start and the native run could not be recorded",
            now,
          );
        }
        const outcome = await adapter.cancel(start.nativeRunId);
        if (outcome !== "acknowledged") {
          return settleUnknown(
            store,
            withNativeRunId,
            "cancel_outcome_unknown",
            `Provider cancellation returned ${outcome}; the run must not be replayed`,
            now,
          );
        }
      } catch {
        const latest = store.get(input.userId, input.executionId);
        if (!latest) {
          fail(409, "runtime_state_conflict", "runtime execution disappeared after adapter start");
        }
        if (isTerminalRuntimeState(latest.state)) return latest;
        return settleUnknown(
          store,
          latest,
          "cancel_outcome_unknown",
          "Provider cancellation did not return a result; the run must not be replayed",
          now,
        );
      }
      const latest = store.get(input.userId, input.executionId);
      if (!latest) {
        fail(409, "runtime_state_conflict", "runtime execution disappeared after adapter start");
      }
      if (isTerminalRuntimeState(latest.state)) return latest;
      return latest;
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
  // Cancellation is a one-shot transition. Once it is pending, retries only
  // observe that state and must not issue another Provider write.
  if (run.state === "cancel_requested") return run;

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

  // The start call may still return a native run ID. Leave cancellation pending
  // until that response can be canceled or restart recovery marks it unknown.
  if (requested.state === "cancel_requested" && !requested.nativeRunId) {
    return requested;
  }

  let outcome: ProviderCancelOutcome;
  try {
    outcome = await adapter.cancel(requested.nativeRunId!);
  } catch {
    outcome = "unknown";
  }
  const current = store.get(userId, executionId);
  if (!current) fail(404, "runtime_execution_not_found", "runtime execution not found");
  if (isTerminalRuntimeState(current.state)) return current;
  if (outcome !== "acknowledged") {
    return settleUnknown(
      store,
      current,
      "cancel_outcome_unknown",
      `Provider cancellation returned ${outcome}; the run must not be replayed`,
      now,
    );
  }
  return current;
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
        errorCode: boundedErrorCode(event.errorCode),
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
    const current = store.get(userId, executionId);
    if (!current) fail(404, "runtime_execution_not_found", "runtime execution not found");
    if (isTerminalRuntimeState(current.state)) return current;
    const detail = cause instanceof Error ? cause.message : "adapter collect threw";
    return settleUnknown(
      store,
      current,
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
  if (!succeeded) {
    const current = store.get(userId, executionId);
    if (!current) fail(404, "runtime_execution_not_found", "runtime execution not found");
    if (isTerminalRuntimeState(current.state)) return current;
    if (current.state === "cancel_requested") {
      return settleUnknown(
        store,
        current,
        "cancel_race",
        "Provider reported success while cancellation was pending; outcome is unknown",
        now,
      );
    }
    fail(409, "runtime_state_conflict", "runtime execution was already claimed");
  }
  return succeeded;
}
