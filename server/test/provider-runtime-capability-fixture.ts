import {
  PROVIDER_RUNTIME_ADAPTER_ID,
  PROVIDER_RUNTIME_CAPABILITY_REVISION,
  PROVIDER_RUNTIME_INVENTORY_REVISION,
  PROVIDER_RUNTIME_METHODS,
  PROVIDER_RUNTIME_PROTOCOL_VERSION,
  providerRuntimeCapabilitiesFromMethods,
  type ProviderRuntimeCapabilityEvidenceV1,
  type ProviderRuntimeCapabilityName,
  type ProviderRuntimeMethodEvidence,
  type ProviderRuntimeTransport,
} from "../src/delegationRuntime.js";

export function fixtureCapabilityMethods(
  overrides: Partial<Record<ProviderRuntimeCapabilityName, Partial<ProviderRuntimeMethodEvidence>>> = {},
): Record<ProviderRuntimeCapabilityName, ProviderRuntimeMethodEvidence> {
  const methods = {} as Record<ProviderRuntimeCapabilityName, ProviderRuntimeMethodEvidence>;
  for (const name of ["start", "events", "cancel", "collect"] as const) {
    methods[name] = {
      method: PROVIDER_RUNTIME_METHODS[name],
      presence: "present",
      schema: "v1",
      outcome: "supported",
      ...overrides[name],
    };
  }
  return methods;
}

/** Valid-shaped evidence for persistence tests; never a production publisher. */
export function fixtureRuntimeCapabilityEvidence(input: {
  hostId: string;
  hostUpdatedAt: number;
  adapterVersion: string;
  observedAt: number;
  source?: "host-report" | "test-fixture";
  protocolVersion?: string;
  inventoryRevision?: string;
  transport?: ProviderRuntimeTransport;
  methods?: Record<ProviderRuntimeCapabilityName, ProviderRuntimeMethodEvidence>;
}): ProviderRuntimeCapabilityEvidenceV1 {
  const methods = input.methods ?? fixtureCapabilityMethods();
  return {
    revision: PROVIDER_RUNTIME_CAPABILITY_REVISION,
    providerId: "codex",
    hostId: input.hostId,
    hostUpdatedAt: input.hostUpdatedAt,
    protocolVersion: input.protocolVersion ?? PROVIDER_RUNTIME_PROTOCOL_VERSION,
    adapterId: PROVIDER_RUNTIME_ADAPTER_ID,
    adapterVersion: input.adapterVersion,
    inventoryRevision: input.inventoryRevision ?? PROVIDER_RUNTIME_INVENTORY_REVISION,
    transport: input.transport ?? "app-server-websocket",
    methods,
    capabilities: providerRuntimeCapabilitiesFromMethods(methods),
    source: input.source ?? "host-report",
    observedAt: input.observedAt,
  };
}
