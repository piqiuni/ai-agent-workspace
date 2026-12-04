import {
  saveHostRuntimeCapabilityEvidence,
  type HostRow,
} from "./db.js";
import {
  PROVIDER_RUNTIME_ADAPTER_ID,
  PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS,
  PROVIDER_RUNTIME_CAPABILITY_REVISION,
  PROVIDER_RUNTIME_INVENTORY_REVISION,
  PROVIDER_RUNTIME_METHODS,
  PROVIDER_RUNTIME_OUTCOME,
  PROVIDER_RUNTIME_PRESENCE,
  PROVIDER_RUNTIME_PROTOCOL_VERSION,
  PROVIDER_RUNTIME_SCHEMA,
  providerRuntimeCapabilitiesFromMethods,
  type ProviderRuntimeCapabilityEvidenceV1,
  type ProviderRuntimeCapabilityName,
  type ProviderRuntimeMethodEvidence,
  type ProviderRuntimeTransport,
} from "./delegationRuntime.js";

/**
 * Internal Host/adapter observation. This is deliberately not a transport
 * request: the adapter reports what it actually validated, and there is no
 * browser/API route that can publish it.
 */
export const PROVIDER_RUNTIME_OBSERVATION_REVISION =
  "provider-runtime-observation-v1" as const;

export interface ProviderRuntimeCapabilityObservationV1 {
  revision: typeof PROVIDER_RUNTIME_OBSERVATION_REVISION;
  protocolVersion: string;
  adapterId: string;
  adapterVersion: string;
  inventoryRevision: string;
  methods: Record<ProviderRuntimeCapabilityName, ProviderRuntimeMethodEvidence>;
  observedAt: number;
}

export interface PublishCapabilityEvidenceOptions {
  now?: number;
  source?: "host-report" | "test-fixture";
  save?: (
    userId: string,
    evidence: ProviderRuntimeCapabilityEvidenceV1,
    now: number,
  ) => void;
}

const OBSERVATION_KEYS = new Set([
  "revision",
  "protocolVersion",
  "adapterId",
  "adapterVersion",
  "inventoryRevision",
  "methods",
  "observedAt",
]);
const METHOD_KEYS = new Set(["method", "presence", "schema", "outcome"]);

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function boundedString(value: unknown, limit = 200): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= limit
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validEnum<T extends readonly string[]>(values: T, value: unknown): value is T[number] {
  return typeof value === "string" && values.includes(value);
}

function unknownMethods(): Record<ProviderRuntimeCapabilityName, ProviderRuntimeMethodEvidence> {
  return {
    start: { method: PROVIDER_RUNTIME_METHODS.start, presence: "unknown", schema: "unknown", outcome: "unknown" },
    events: { method: PROVIDER_RUNTIME_METHODS.events, presence: "unknown", schema: "unknown", outcome: "unknown" },
    cancel: { method: PROVIDER_RUNTIME_METHODS.cancel, presence: "unknown", schema: "unknown", outcome: "unknown" },
    collect: { method: PROVIDER_RUNTIME_METHODS.collect, presence: "unknown", schema: "unknown", outcome: "unknown" },
  };
}

/**
 * Construct an explicit all-unknown observation for a freshly initialized
 * transport before any native structured RPC method has been verified.
 */
export function buildUnknownProviderRuntimeCapabilityObservation(
  observedAt = Date.now(),
  adapterVersion = "1",
): ProviderRuntimeCapabilityObservationV1 {
  return {
    revision: PROVIDER_RUNTIME_OBSERVATION_REVISION,
    protocolVersion: PROVIDER_RUNTIME_PROTOCOL_VERSION,
    adapterId: PROVIDER_RUNTIME_ADAPTER_ID,
    adapterVersion,
    inventoryRevision: PROVIDER_RUNTIME_INVENTORY_REVISION,
    methods: unknownMethods(),
    observedAt,
  };
}

/**
 * Parse an adapter observation strictly. Unknown keys, method drift and
 * enum/schema drift cannot be interpreted as support.
 */
export function parseProviderRuntimeCapabilityObservation(
  value: unknown,
): ProviderRuntimeCapabilityObservationV1 | null {
  const observation = recordOf(value);
  if (
    !observation
    || !Object.keys(observation).every((key) => OBSERVATION_KEYS.has(key))
    || observation.revision !== PROVIDER_RUNTIME_OBSERVATION_REVISION
    || !boundedString(observation.protocolVersion)
    || observation.adapterId !== PROVIDER_RUNTIME_ADAPTER_ID
    || !boundedString(observation.adapterVersion, 128)
    || !boundedString(observation.inventoryRevision)
    || !validTimestamp(observation.observedAt)
  ) {
    return null;
  }
  const methods = recordOf(observation.methods);
  if (!methods) return null;
  const names = Object.keys(methods);
  if (
    names.length !== 4
    || names.some((name) => !(name in PROVIDER_RUNTIME_METHODS))
  ) {
    return null;
  }
  const parsed = {} as Record<ProviderRuntimeCapabilityName, ProviderRuntimeMethodEvidence>;
  for (const name of names as ProviderRuntimeCapabilityName[]) {
    const method = recordOf(methods[name]);
    if (
      !method
      || Object.keys(method).length !== METHOD_KEYS.size
      || !Object.keys(method).every((key) => METHOD_KEYS.has(key))
      || method.method !== PROVIDER_RUNTIME_METHODS[name]
      || !validEnum(PROVIDER_RUNTIME_PRESENCE, method.presence)
      || !validEnum(PROVIDER_RUNTIME_SCHEMA, method.schema)
      || !validEnum(PROVIDER_RUNTIME_OUTCOME, method.outcome)
    ) {
      return null;
    }
    parsed[name] = {
      method: method.method as string,
      presence: method.presence as ProviderRuntimeMethodEvidence["presence"],
      schema: method.schema as ProviderRuntimeMethodEvidence["schema"],
      outcome: method.outcome as ProviderRuntimeMethodEvidence["outcome"],
    };
  }
  return {
    revision: PROVIDER_RUNTIME_OBSERVATION_REVISION,
    protocolVersion: observation.protocolVersion,
    adapterId: PROVIDER_RUNTIME_ADAPTER_ID,
    adapterVersion: observation.adapterVersion,
    inventoryRevision: observation.inventoryRevision,
    methods: parsed,
    observedAt: observation.observedAt,
  };
}

/**
 * Host transport is configuration, not a capability claim. `agent` is an
 * opaque outbound channel and can never be app-server capability evidence.
 */
export function providerRuntimeTransportForHost(
  host: Pick<HostRow, "config">,
): ProviderRuntimeTransport {
  const config = host.config;
  if (config.kind === "local") return "app-server-websocket";
  if (config.kind === "ws") return "app-server-websocket";
  if (config.kind === "ssh") {
    return config.codexSshTransport === "managed-websocket"
      ? "app-server-websocket"
      : "app-server-stdio";
  }
  return "unknown";
}

/**
 * Convert one adapter observation into persisted evidence. Every capability
 * claim is derived from the method inventory; there is no caller-supplied
 * capabilities field to inflate. Untrusted protocol/inventory/transport
 * downgrades the inventory to all-unknown rather than rejecting the row, so
 * stale supported evidence is actively revoked.
 */
export function buildProviderRuntimeCapabilityEvidence(
  host: Pick<HostRow, "id" | "config" | "updatedAt">,
  value: unknown,
  now = Date.now(),
  source: "host-report" | "test-fixture" = "host-report",
): ProviderRuntimeCapabilityEvidenceV1 | null {
  const observation = parseProviderRuntimeCapabilityObservation(value);
  if (
    !observation
    || observation.observedAt > now + 60_000
    || now - observation.observedAt > PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS
  ) {
    return null;
  }
  const transport = providerRuntimeTransportForHost(host);
  const trusted =
    observation.protocolVersion === PROVIDER_RUNTIME_PROTOCOL_VERSION
    && observation.inventoryRevision === PROVIDER_RUNTIME_INVENTORY_REVISION
    && (transport === "app-server-stdio" || transport === "app-server-websocket");
  const methods = trusted ? observation.methods : unknownMethods();
  return {
    revision: PROVIDER_RUNTIME_CAPABILITY_REVISION,
    providerId: "codex",
    hostId: host.id,
    hostUpdatedAt: host.updatedAt,
    protocolVersion: observation.protocolVersion,
    adapterId: observation.adapterId,
    adapterVersion: observation.adapterVersion,
    inventoryRevision: observation.inventoryRevision,
    transport,
    methods,
    capabilities: providerRuntimeCapabilitiesFromMethods(methods),
    source,
    observedAt: observation.observedAt,
  };
}

/** Revoke every claim while retaining the Host configuration version binding. */
export function buildFailClosedProviderRuntimeCapabilityEvidence(
  host: Pick<HostRow, "id" | "config" | "updatedAt">,
  now = Date.now(),
  source: "host-report" | "test-fixture" = "host-report",
): ProviderRuntimeCapabilityEvidenceV1 {
  return {
    revision: PROVIDER_RUNTIME_CAPABILITY_REVISION,
    providerId: "codex",
    hostId: host.id,
    hostUpdatedAt: host.updatedAt,
    protocolVersion: "unknown",
    adapterId: PROVIDER_RUNTIME_ADAPTER_ID,
    adapterVersion: "unknown",
    inventoryRevision: "unknown",
    transport: providerRuntimeTransportForHost(host),
    methods: unknownMethods(),
    capabilities: providerRuntimeCapabilitiesFromMethods(unknownMethods()),
    source,
    observedAt: now,
  };
}

/**
 * Internal publisher only. The adapter snapshot is the sole source of method
 * observations; malformed observations become explicit fail-closed evidence
 * instead of preserving an older supported row.
 */
export async function publishCodexRuntimeCapabilityEvidence(
  userId: string,
  host: Pick<HostRow, "id" | "config" | "updatedAt">,
  observation: unknown,
  options: PublishCapabilityEvidenceOptions = {},
): Promise<ProviderRuntimeCapabilityEvidenceV1> {
  const now = options.now ?? Date.now();
  const source = options.source ?? "host-report";
  const evidence =
    buildProviderRuntimeCapabilityEvidence(host, observation, now, source)
    ?? buildFailClosedProviderRuntimeCapabilityEvidence(host, now, source);
  const save = options.save ?? saveHostRuntimeCapabilityEvidence;
  save(userId, evidence, now);
  return evidence;
}
