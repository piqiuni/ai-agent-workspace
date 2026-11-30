import type { ProviderId } from "./contracts.js";
import type {
  ProviderAdapter,
  ProviderAdapterDescriptor,
  ProviderAdapterEventBatch,
  ProviderAdapterResult,
  ProviderCancelOutcome,
  ProviderRuntimeCapabilityEvidenceV1,
  ProviderStartOutcome,
  ProviderStartRequest,
} from "./delegationRuntime.js";

const METHODS = {
  start: "codex/native/start",
  events: "codex/native/events",
  cancel: "codex/native/cancel",
  collect: "codex/native/collect",
} as const;
type NativeMethod = (typeof METHODS)[keyof typeof METHODS];

export interface StructuredRequestConnection {
  request<T = unknown>(method: NativeMethod, params?: unknown): Promise<T>;
}

const descriptor: ProviderAdapterDescriptor = Object.freeze({
  providerId: "codex",
  adapterId: "codex-native-structured",
  version: "1",
  mode: "native-structured",
  capabilities: Object.freeze({
    start: "unknown",
    events: "unknown",
    cancel: "unknown",
    collect: "unknown",
  }),
  evidence: null,
  observedAt: null,
});

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("structured provider response must be an object");
  }
  return value as Record<string, unknown>;
}

function runId(value: unknown): string {
  const id = object(value).nativeRunId;
  if (typeof id !== "string" || !id || id.length > 512 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new Error("structured provider response has an invalid nativeRunId");
  }
  return id;
}

function boundedId(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`structured provider response has an invalid ${name}`);
  }
  return value;
}

function validateEvents(value: unknown): ProviderAdapterEventBatch {
  const response = object(value);
  const cursor = response.cursor;
  if (cursor !== null) boundedId(cursor, "cursor");
  if (!Array.isArray(response.events) || response.events.length > 512) {
    throw new Error("structured provider response has invalid events");
  }
  for (const event of response.events) {
    const item = object(event);
    if (!["terminal", "progress", "approval_required", "disconnected"].includes(String(item.kind))) {
      throw new Error("structured provider response has an invalid event kind");
    }
    boundedId(item.nativeRunId, "event nativeRunId");
    if (item.status !== undefined && !["succeeded", "failed", "canceled"].includes(String(item.status))) {
      throw new Error("structured provider response has an invalid event status");
    }
  }
  return { cursor: cursor as string | null, events: response.events as ProviderAdapterEventBatch["events"] };
}

function validateResult(value: unknown): ProviderAdapterResult {
  const result = object(value);
  if (result.summary !== undefined && result.summary !== null && typeof result.summary !== "string") {
    throw new Error("structured provider response has an invalid summary");
  }
  if (result.error !== undefined && result.error !== null && typeof result.error !== "string") {
    throw new Error("structured provider response has an invalid error");
  }
  for (const key of ["changedFiles", "artifactRefs"] as const) {
    if (result[key] !== undefined && (!Array.isArray(result[key]) || result[key].some((v) => typeof v !== "string"))) {
      throw new Error(`structured provider response has invalid ${key}`);
    }
  }
  if (result.errorCode !== undefined && result.errorCode !== null && typeof result.errorCode !== "string") {
    throw new Error("structured provider response has an invalid errorCode");
  }
  return result as ProviderAdapterResult;
}

export class CodexNativeStructuredAdapter implements ProviderAdapter {
  readonly descriptor: ProviderAdapterDescriptor;

  constructor(
    private readonly connection: StructuredRequestConnection,
    capabilityEvidence?: ProviderRuntimeCapabilityEvidenceV1,
  ) {
    this.descriptor = capabilityEvidence
      ? Object.freeze({
          ...descriptor,
          version: capabilityEvidence.adapterVersion,
          capabilities: Object.freeze({ ...capabilityEvidence.capabilities }),
          evidence: `${capabilityEvidence.revision}:${capabilityEvidence.source}`,
          observedAt: capabilityEvidence.observedAt,
        })
      : descriptor;
  }

  async start(request: ProviderStartRequest): Promise<ProviderStartOutcome> {
    boundedId(request.executionId, "executionId");
    boundedId(request.delegationId, "delegationId");
    if (request.providerId !== "codex") {
      return { accepted: false, code: "provider_unsupported", message: "native adapter only supports codex" };
    }
    const response = object(await this.connection.request(METHODS.start, {
      executionId: request.executionId,
      delegationId: request.delegationId,
      providerId: request.providerId,
      permission: request.permission,
      taskPrompt: request.taskPrompt,
    }));
    if (response.accepted === false) {
      return {
        accepted: false,
        code: typeof response.code === "string" ? response.code : "provider_rejected",
        message: typeof response.message === "string" ? response.message : "provider rejected start",
      };
    }
    if (response.accepted !== true) throw new Error("structured provider response has invalid accepted flag");
    return { accepted: true, nativeRunId: runId(response) };
  }

  async events(nativeRunId: string, cursor?: string): Promise<ProviderAdapterEventBatch> {
    boundedId(nativeRunId, "nativeRunId");
    if (cursor !== undefined) boundedId(cursor, "cursor");
    return validateEvents(await this.connection.request(METHODS.events, {
      nativeRunId,
      ...(cursor === undefined ? {} : { cursor }),
    }));
  }

  async cancel(nativeRunId: string): Promise<ProviderCancelOutcome> {
    boundedId(nativeRunId, "nativeRunId");
    const response = object(await this.connection.request(METHODS.cancel, { nativeRunId }));
    if (response.outcome !== "acknowledged" && response.outcome !== "unsupported" && response.outcome !== "unknown") {
      throw new Error("structured provider response has an invalid cancel outcome");
    }
    return response.outcome;
  }

  async collect(nativeRunId: string): Promise<ProviderAdapterResult> {
    boundedId(nativeRunId, "nativeRunId");
    return validateResult(await this.connection.request(METHODS.collect, { nativeRunId }));
  }
}

export function createCodexNativeStructuredAdapter(
  connection: StructuredRequestConnection,
  capabilityEvidence?: ProviderRuntimeCapabilityEvidenceV1,
): CodexNativeStructuredAdapter {
  return new CodexNativeStructuredAdapter(connection, capabilityEvidence);
}

export type CodexNativeProviderId = Extract<ProviderId, "codex">;
