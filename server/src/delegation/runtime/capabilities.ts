import type { CapabilitySupport, ProviderId } from "../../contracts.js";
import { fail } from "./lifecycle.js";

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
  if (
    evidence.observedAt! > now + 60_000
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
