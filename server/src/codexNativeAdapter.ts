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
import {
  PROVIDER_RUNTIME_ADAPTER_ID,
  PROVIDER_RUNTIME_INVENTORY_REVISION,
  PROVIDER_RUNTIME_METHODS,
  PROVIDER_RUNTIME_PROTOCOL_VERSION,
  type ProviderRuntimeCapabilityName,
  type ProviderRuntimeMethodEvidence,
} from "./delegationRuntime.js";
import type { ProviderRuntimeCapabilityObservationV1 } from "./providerRuntimeCapabilityEvidence.js";

const METHODS = {
  start: "codex/native/start",
  events: "codex/native/events",
  cancel: "codex/native/cancel",
  collect: "codex/native/collect",
} as const;
type NativeMethod = (typeof METHODS)[keyof typeof METHODS];

export interface StructuredRequestConnection {
  request<T = unknown>(method: NativeMethod, params?: unknown): Promise<T>;
  publishObservedCapabilities?: (
    observation: ProviderRuntimeCapabilityObservationV1,
    now?: number,
  ) => Promise<ProviderRuntimeCapabilityEvidenceV1 | null>;
  nextCapabilityObservationTimestamp?: () => number;
}

const descriptor: ProviderAdapterDescriptor = Object.freeze({
  providerId: "codex",
  adapterId: PROVIDER_RUNTIME_ADAPTER_ID,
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

function methodNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === -32601) return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /method not found|unknown method/i.test(message);
}

function unknownMethodEvidence(
  name: ProviderRuntimeCapabilityName,
): ProviderRuntimeMethodEvidence {
  return {
    method: PROVIDER_RUNTIME_METHODS[name],
    presence: "unknown",
    schema: "unknown",
    outcome: "unknown",
  };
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
  private readonly methodEvidence = {
    start: unknownMethodEvidence("start"),
    events: unknownMethodEvidence("events"),
    cancel: unknownMethodEvidence("cancel"),
    collect: unknownMethodEvidence("collect"),
  };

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

  /**
   * Snapshot only methods this adapter actually validated. There is no
   * capability-inventory RPC: a missing method is observed from a real
   * method-not-found response, and everything else stays unknown.
   */
  capabilityObservation(now?: number): ProviderRuntimeCapabilityObservationV1 {
    const observedAt =
      now ?? this.connection.nextCapabilityObservationTimestamp?.() ?? Date.now();
    return {
      revision: "provider-runtime-observation-v1",
      protocolVersion: PROVIDER_RUNTIME_PROTOCOL_VERSION,
      adapterId: PROVIDER_RUNTIME_ADAPTER_ID,
      adapterVersion: this.descriptor.version,
      inventoryRevision: PROVIDER_RUNTIME_INVENTORY_REVISION,
      methods: {
        start: { ...this.methodEvidence.start },
        events: { ...this.methodEvidence.events },
        cancel: { ...this.methodEvidence.cancel },
        collect: { ...this.methodEvidence.collect },
      },
      observedAt,
    };
  }

  /** Publish the adapter's current observed method inventory through the bound connection. */
  async publishCapabilityObservation(
    now?: number,
  ): Promise<ProviderRuntimeCapabilityEvidenceV1 | null> {
    if (!this.connection.publishObservedCapabilities) return null;
    const observation = this.capabilityObservation(now);
    return this.connection.publishObservedCapabilities(observation, now);
  }

  private async publishObservedBestEffort(): Promise<void> {
    if (!this.connection.publishObservedCapabilities) return;
    try {
      await this.publishCapabilityObservation();
    } catch {
      /* capability publishing must never alter live RPC call outcomes */
    }
  }

  private observe(
    name: ProviderRuntimeCapabilityName,
    presence: ProviderRuntimeMethodEvidence["presence"],
    schema: ProviderRuntimeMethodEvidence["schema"],
    outcome: ProviderRuntimeMethodEvidence["outcome"],
  ): void {
    this.methodEvidence[name] = {
      method: PROVIDER_RUNTIME_METHODS[name],
      presence,
      schema,
      outcome,
    };
  }

  private async requestObserved(
    name: ProviderRuntimeCapabilityName,
    params: unknown,
  ): Promise<unknown> {
    try {
      return await this.connection.request(METHODS[name], params);
    } catch (error) {
      if (methodNotFound(error)) {
        this.observe(name, "missing", "unknown", "unsupported");
        await this.publishObservedBestEffort();
      }
      throw error;
    }
  }

  async start(request: ProviderStartRequest): Promise<ProviderStartOutcome> {
    boundedId(request.executionId, "executionId");
    boundedId(request.delegationId, "delegationId");
    if (request.providerId !== "codex") {
      return { accepted: false, code: "provider_unsupported", message: "native adapter only supports codex" };
    }
    const rawResponse = await this.requestObserved("start", {
      executionId: request.executionId,
      delegationId: request.delegationId,
      providerId: request.providerId,
      permission: request.permission,
      taskPrompt: request.taskPrompt,
    });
    let response: Record<string, unknown>;
    let nativeRunId: string;
    try {
      response = object(rawResponse);
      if (response.accepted === false) {
        return {
          accepted: false,
          code: typeof response.code === "string" ? response.code : "provider_rejected",
          message: typeof response.message === "string" ? response.message : "provider rejected start",
        };
      }
      if (response.accepted !== true) throw new Error("structured provider response has invalid accepted flag");
      nativeRunId = runId(response);
    } catch (error) {
      this.observe("start", "present", "invalid", "unknown");
      await this.publishObservedBestEffort();
      throw error;
    }
    this.observe("start", "present", "v1", "supported");
    await this.publishObservedBestEffort();
    return { accepted: true, nativeRunId };
  }

  async events(nativeRunId: string, cursor?: string): Promise<ProviderAdapterEventBatch> {
    boundedId(nativeRunId, "nativeRunId");
    if (cursor !== undefined) boundedId(cursor, "cursor");
    const rawBatch = await this.requestObserved("events", {
      nativeRunId,
      ...(cursor === undefined ? {} : { cursor }),
    });
    let batch: ProviderAdapterEventBatch;
    try {
      batch = validateEvents(rawBatch);
    } catch (error) {
      this.observe("events", "present", "invalid", "unknown");
      await this.publishObservedBestEffort();
      throw error;
    }
    this.observe("events", "present", "v1", "supported");
    await this.publishObservedBestEffort();
    return batch;
  }

  async cancel(nativeRunId: string): Promise<ProviderCancelOutcome> {
    boundedId(nativeRunId, "nativeRunId");
    const rawResponse = await this.requestObserved("cancel", { nativeRunId });
    let outcome: ProviderCancelOutcome;
    try {
      const response = object(rawResponse);
      if (response.outcome !== "acknowledged" && response.outcome !== "unsupported" && response.outcome !== "unknown") {
        throw new Error("structured provider response has an invalid cancel outcome");
      }
      outcome = response.outcome;
    } catch (error) {
      this.observe("cancel", "present", "invalid", "unknown");
      await this.publishObservedBestEffort();
      throw error;
    }
    this.observe(
      "cancel",
      "present",
      "v1",
      outcome === "acknowledged" ? "supported" : outcome,
    );
    await this.publishObservedBestEffort();
    return outcome;
  }

  async collect(nativeRunId: string): Promise<ProviderAdapterResult> {
    boundedId(nativeRunId, "nativeRunId");
    const rawResult = await this.requestObserved("collect", { nativeRunId });
    let result: ProviderAdapterResult;
    try {
      result = validateResult(rawResult);
    } catch (error) {
      this.observe("collect", "present", "invalid", "unknown");
      await this.publishObservedBestEffort();
      throw error;
    }
    this.observe("collect", "present", "v1", "supported");
    await this.publishObservedBestEffort();
    return result;
  }
}

export function createCodexNativeStructuredAdapter(
  connection: StructuredRequestConnection,
  capabilityEvidence?: ProviderRuntimeCapabilityEvidenceV1,
): CodexNativeStructuredAdapter {
  return new CodexNativeStructuredAdapter(connection, capabilityEvidence);
}

export type CodexNativeProviderId = Extract<ProviderId, "codex">;
