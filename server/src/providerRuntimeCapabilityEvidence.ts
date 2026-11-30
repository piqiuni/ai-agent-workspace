import {
  saveHostRuntimeCapabilityEvidence,
  type HostRow,
} from "./db.js";
import type {
  CapabilitySupport,
} from "./contracts.js";
import {
  PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS,
  type ProviderAdapterCapabilities,
  type ProviderRuntimeCapabilityEvidenceV1,
} from "./delegationRuntime.js";

/**
 * This is an internal Host/adapter contract. There is intentionally no HTTP
 * route for publishing this report: browser input is never capability evidence.
 *
 * The current Codex native runtime adapter has no production capability
 * inventory method yet. A real HostConnection may therefore return a
 * method-not-found error; that outcome is converted to an all-unknown,
 * fail-closed report rather than being treated as support.
 */
export const CODEX_RUNTIME_CAPABILITY_PROBE_METHOD = "codex/native/capabilities" as const;
export const PROVIDER_RUNTIME_CAPABILITY_PROBE_REVISION =
  "provider-runtime-capability-probe-v1" as const;
export const CODEX_NATIVE_STRUCTURED_ADAPTER_ID = "codex-native-structured" as const;

export const RUNTIME_CAPABILITY_NAMES = [
  "start",
  "events",
  "cancel",
  "collect",
] as const;
export type RuntimeCapabilityName = (typeof RUNTIME_CAPABILITY_NAMES)[number];

export const CAPABILITY_PROBE_PRESENCE = [
  "present",
  "missing",
  "unknown",
] as const;
export type CapabilityProbePresence = (typeof CAPABILITY_PROBE_PRESENCE)[number];

export const CAPABILITY_PROBE_SCHEMA = [
  "v1",
  "invalid",
  "unknown",
] as const;
export type CapabilityProbeSchema = (typeof CAPABILITY_PROBE_SCHEMA)[number];

export interface CapabilityMethodObservation {
  /** Exact native method name returned by the trusted Host adapter. */
  method: string;
  presence: CapabilityProbePresence;
  /** `v1` means the adapter validated the structured method contract. */
  schema: CapabilityProbeSchema;
}

export interface ProviderRuntimeCapabilityProbeV1 {
  revision: typeof PROVIDER_RUNTIME_CAPABILITY_PROBE_REVISION;
  providerId: "codex";
  hostId: string;
  hostUpdatedAt: number;
  adapterId: typeof CODEX_NATIVE_STRUCTURED_ADAPTER_ID;
  adapterVersion: string;
  observedAt: number;
  methods: Record<RuntimeCapabilityName, CapabilityMethodObservation>;
}

export interface CapabilityProbeConnection {
  request<T = unknown>(
    method: typeof CODEX_RUNTIME_CAPABILITY_PROBE_METHOD,
    params?: unknown,
  ): Promise<T>;
}

export type CapabilityEvidenceSaver = (
  userId: string,
  evidence: ProviderRuntimeCapabilityEvidenceV1,
  now: number,
) => void;

export interface PublishCapabilityEvidenceOptions {
  now?: number;
  save?: CapabilityEvidenceSaver;
}

const EXPECTED_METHODS: Readonly<Record<RuntimeCapabilityName, string>> = Object.freeze({
  start: "codex/native/start",
  events: "codex/native/events",
  cancel: "codex/native/cancel",
  collect: "codex/native/collect",
});

const PROBE_KEYS = new Set([
  "revision",
  "providerId",
  "hostId",
  "hostUpdatedAt",
  "adapterId",
  "adapterVersion",
  "observedAt",
  "methods",
]);
const METHOD_KEYS = new Set(["method", "presence", "schema"]);

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: Set<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function boundedId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 200
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function boundedVersion(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 128
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validEnum<T extends readonly string[]>(
  values: T,
  value: unknown,
): value is T[number] {
  return typeof value === "string" && values.includes(value);
}

function allCapabilityMethods(
  presence: CapabilityProbePresence,
  schema: CapabilityProbeSchema,
): Record<RuntimeCapabilityName, CapabilityMethodObservation> {
  return Object.fromEntries(
    RUNTIME_CAPABILITY_NAMES.map((name) => [
      name,
      {
        method: EXPECTED_METHODS[name],
        presence,
        schema,
      },
    ]),
  ) as Record<RuntimeCapabilityName, CapabilityMethodObservation>;
}

/**
 * Parse a report returned by the trusted Host/adapter boundary.
 *
 * This parser is deliberately stricter than the persisted evidence parser:
 * unknown keys, methods, revisions and enum values are rejected rather than
 * guessed. A malformed report can never turn into a supported capability.
 */
export function parseProviderRuntimeCapabilityProbe(
  value: unknown,
): ProviderRuntimeCapabilityProbeV1 | null {
  const report = recordOf(value);
  if (!report || !hasOnlyKeys(report, PROBE_KEYS)) return null;
  if (
    report.revision !== PROVIDER_RUNTIME_CAPABILITY_PROBE_REVISION
    || report.providerId !== "codex"
    || !boundedId(report.hostId)
    || !validTimestamp(report.hostUpdatedAt)
    || report.adapterId !== CODEX_NATIVE_STRUCTURED_ADAPTER_ID
    || !boundedVersion(report.adapterVersion)
    || !validTimestamp(report.observedAt)
  ) {
    return null;
  }

  const methods = recordOf(report.methods);
  if (!methods) return null;
  const expectedNames = new Set<string>(RUNTIME_CAPABILITY_NAMES);
  if (
    Object.keys(methods).length !== RUNTIME_CAPABILITY_NAMES.length
    || Object.keys(methods).some((name) => !expectedNames.has(name))
  ) {
    return null;
  }

  const parsedMethods = {} as Record<RuntimeCapabilityName, CapabilityMethodObservation>;
  for (const name of RUNTIME_CAPABILITY_NAMES) {
    const observation = recordOf(methods[name]);
    if (
      !observation
      || !hasOnlyKeys(observation, METHOD_KEYS)
      || observation.method !== EXPECTED_METHODS[name]
      || !validEnum(CAPABILITY_PROBE_PRESENCE, observation.presence)
      || !validEnum(CAPABILITY_PROBE_SCHEMA, observation.schema)
    ) {
      return null;
    }
    parsedMethods[name] = {
      method: observation.method,
      presence: observation.presence,
      schema: observation.schema,
    };
  }

  return {
    revision: PROVIDER_RUNTIME_CAPABILITY_PROBE_REVISION,
    providerId: "codex",
    hostId: report.hostId,
    hostUpdatedAt: report.hostUpdatedAt,
    adapterId: CODEX_NATIVE_STRUCTURED_ADAPTER_ID,
    adapterVersion: report.adapterVersion,
    observedAt: report.observedAt,
    methods: parsedMethods,
  };
}

function supportFor(
  observation: CapabilityMethodObservation,
): CapabilitySupport {
  if (observation.presence === "present" && observation.schema === "v1") {
    return "supported";
  }
  if (observation.presence === "missing") return "unsupported";
  return "unknown";
}

function capabilitiesFromProbe(
  probe: ProviderRuntimeCapabilityProbeV1,
): ProviderAdapterCapabilities {
  return {
    start: supportFor(probe.methods.start),
    events: supportFor(probe.methods.events),
    cancel: supportFor(probe.methods.cancel),
    collect: supportFor(probe.methods.collect),
  };
}

/**
 * Turn a validated Host report into the persisted v1 evidence shape.
 *
 * Host identity and configuration version are checked before constructing the
 * evidence. The database saver repeats the version check inside its own
 * transaction, closing the race where a Host is edited during probing.
 */
export function buildProviderRuntimeCapabilityEvidence(
  host: Pick<HostRow, "id" | "updatedAt">,
  value: unknown,
  now = Date.now(),
): ProviderRuntimeCapabilityEvidenceV1 | null {
  const probe = parseProviderRuntimeCapabilityProbe(value);
  if (
    !probe
    || probe.hostId !== host.id
    || probe.hostUpdatedAt !== host.updatedAt
    || probe.observedAt > now + 60_000
    || now - probe.observedAt > PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS
  ) {
    return null;
  }

  return {
    revision: "provider-runtime-capabilities-v1",
    providerId: "codex",
    hostId: probe.hostId,
    hostUpdatedAt: probe.hostUpdatedAt,
    adapterId: probe.adapterId,
    adapterVersion: probe.adapterVersion,
    capabilities: capabilitiesFromProbe(probe),
    source: "host-report",
    observedAt: probe.observedAt,
  };
}

/**
 * Build a report that explicitly revokes all runtime capability claims.
 *
 * This is used when the capability inventory method itself is missing,
 * malformed, or unreachable. It prevents a previously cached supported report
 * from remaining executable until its normal freshness TTL expires.
 */
export function buildFailClosedProviderRuntimeCapabilityEvidence(
  host: Pick<HostRow, "id" | "updatedAt">,
  now = Date.now(),
): ProviderRuntimeCapabilityEvidenceV1 {
  return {
    revision: "provider-runtime-capabilities-v1",
    providerId: "codex",
    hostId: host.id,
    hostUpdatedAt: host.updatedAt,
    adapterId: CODEX_NATIVE_STRUCTURED_ADAPTER_ID,
    adapterVersion: "unknown",
    capabilities: {
      start: "unknown",
      events: "unknown",
      cancel: "unknown",
      collect: "unknown",
    },
    source: "host-report",
    observedAt: now,
  };
}

/**
 * Ask a trusted HostConnection for its read-only capability inventory.
 *
 * The request method and params are fixed here. Callers cannot select an
 * arbitrary method or inject process authority. Any transport/RPC failure or
 * malformed response becomes fail-closed evidence.
 */
export async function probeCodexRuntimeCapabilityEvidence(
  host: Pick<HostRow, "id" | "updatedAt">,
  connection: CapabilityProbeConnection,
  now = Date.now(),
): Promise<ProviderRuntimeCapabilityEvidenceV1> {
  try {
    const report = await connection.request(
      CODEX_RUNTIME_CAPABILITY_PROBE_METHOD,
      {
        revision: PROVIDER_RUNTIME_CAPABILITY_PROBE_REVISION,
        providerId: "codex",
      },
    );
    return buildProviderRuntimeCapabilityEvidence(host, report, now)
      ?? buildFailClosedProviderRuntimeCapabilityEvidence(host, now);
  } catch {
    return buildFailClosedProviderRuntimeCapabilityEvidence(host, now);
  }
}

/**
 * Internal publisher only. No browser/API route calls this function.
 *
 * Persistence is injected for focused tests, while the production default is
 * the existing transactional DB saver. That saver binds evidence to the
 * current Host configuration version and rejects stale/out-of-order reports.
 */
export async function publishCodexRuntimeCapabilityEvidence(
  userId: string,
  host: Pick<HostRow, "id" | "updatedAt">,
  connection: CapabilityProbeConnection,
  options: PublishCapabilityEvidenceOptions = {},
): Promise<ProviderRuntimeCapabilityEvidenceV1> {
  const now = options.now ?? Date.now();
  const evidence = await probeCodexRuntimeCapabilityEvidence(host, connection, now);
  const save = options.save ?? saveHostRuntimeCapabilityEvidence;
  save(userId, evidence, now);
  return evidence;
}

export function capabilityMethodObservation(
  name: RuntimeCapabilityName,
  presence: CapabilityProbePresence,
  schema: CapabilityProbeSchema,
): CapabilityMethodObservation {
  return {
    method: EXPECTED_METHODS[name],
    presence,
    schema,
  };
}

export function failClosedProbeReport(
  host: Pick<HostRow, "id" | "updatedAt">,
  now = Date.now(),
): ProviderRuntimeCapabilityProbeV1 {
  return {
    revision: PROVIDER_RUNTIME_CAPABILITY_PROBE_REVISION,
    providerId: "codex",
    hostId: host.id,
    hostUpdatedAt: host.updatedAt,
    adapterId: CODEX_NATIVE_STRUCTURED_ADAPTER_ID,
    adapterVersion: "unknown",
    observedAt: now,
    methods: allCapabilityMethods("unknown", "unknown"),
  };
}
