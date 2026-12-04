import type { DelegationPermission, ProviderId } from "../../contracts.js";
import type { ProviderAdapterCapabilities, ProviderAdapterMode } from "./capabilities.js";
import { fail } from "./lifecycle.js";
import type { ProviderAdapterResult } from "./results.js";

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
