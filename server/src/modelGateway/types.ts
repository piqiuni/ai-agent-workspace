import type { RelayStationsOptions } from "../accounts/relayStations.js";

export const MODEL_ENDPOINT_SCHEMA_VERSION = "model-endpoint-v1" as const;
export const MODEL_ENDPOINT_PUBLIC_SCHEMA_VERSION = "model-endpoint-public-v1" as const;

export const MODEL_PROTOCOLS = [
  "openai-compatible-chat",
  "openai-responses",
  "anthropic-messages",
  "gemini-generate-content",
] as const;

export type ModelProtocol = (typeof MODEL_PROTOCOLS)[number];

export const MODEL_AUTH_MODES = [
  "bearer",
  "anthropic-api-key",
  "gemini-api-key",
  "none",
] as const;

export type ModelAuthMode = (typeof MODEL_AUTH_MODES)[number];

export const MODEL_NETWORK_CLASSES = [
  "public-https",
  "owner-private",
  "loopback",
] as const;

export type ModelNetworkClass = (typeof MODEL_NETWORK_CLASSES)[number];

export const MODEL_CAPABILITIES = [
  "streaming",
  "systemPrompt",
  "imageInput",
  "fileInput",
  "toolCalling",
  "parallelToolCalls",
  "structuredOutput",
  "reasoningSummary",
  "usageInputTokens",
  "usageOutputTokens",
  "usageCostUsd",
] as const;

export type ModelCapability = (typeof MODEL_CAPABILITIES)[number];

export const CAPABILITY_STATES = ["supported", "unsupported", "unknown"] as const;
export type CapabilityState = (typeof CAPABILITY_STATES)[number];
export type ModelCapabilities = Record<ModelCapability, CapabilityState>;
export type ModelDescriptorSource = "discovered" | "manual";

export interface ModelDescriptor {
  modelId: string;
  source: ModelDescriptorSource;
  capabilities: ModelCapabilities;
  observedAt: number | null;
  observedEndpointRevision: number | null;
}

export interface ModelDescriptorInput {
  modelId: string;
  source?: ModelDescriptorSource;
  capabilities?: Partial<ModelCapabilities>;
  observedAt?: number | null;
  observedEndpointRevision?: number | null;
}

export interface ModelEndpointTimeouts {
  connectTimeoutMs: number;
  firstEventTimeoutMs: number;
  streamIdleTimeoutMs: number;
  maxAttemptDurationMs: number;
}

export interface TimeoutBound {
  defaultMs: number;
  minMs: number;
  maxMs: number;
}

export const MODEL_TIMEOUT_BOUNDS: Readonly<Record<keyof ModelEndpointTimeouts, TimeoutBound>> =
  Object.freeze({
    connectTimeoutMs: Object.freeze({ defaultMs: 10_000, minMs: 1_000, maxMs: 60_000 }),
    firstEventTimeoutMs: Object.freeze({ defaultMs: 60_000, minMs: 1_000, maxMs: 300_000 }),
    streamIdleTimeoutMs: Object.freeze({ defaultMs: 120_000, minMs: 5_000, maxMs: 600_000 }),
    maxAttemptDurationMs: Object.freeze({ defaultMs: 1_800_000, minMs: 60_000, maxMs: 3_600_000 }),
  });

export const DEFAULT_MODEL_ENDPOINT_TIMEOUTS: Readonly<ModelEndpointTimeouts> = Object.freeze({
  connectTimeoutMs: MODEL_TIMEOUT_BOUNDS.connectTimeoutMs.defaultMs,
  firstEventTimeoutMs: MODEL_TIMEOUT_BOUNDS.firstEventTimeoutMs.defaultMs,
  streamIdleTimeoutMs: MODEL_TIMEOUT_BOUNDS.streamIdleTimeoutMs.defaultMs,
  maxAttemptDurationMs: MODEL_TIMEOUT_BOUNDS.maxAttemptDurationMs.defaultMs,
});

export interface ModelEndpointRecord {
  userId: string;
  id: string;
  schemaVersion: typeof MODEL_ENDPOINT_SCHEMA_VERSION;
  displayName: string;
  protocol: ModelProtocol;
  baseUrl: string;
  networkClass: ModelNetworkClass;
  authMode: ModelAuthMode;
  enabled: boolean;
  revision: number;
  credentialRevision: number | null;
  credentialHint: string | null;
  providerAccountId?: string | null;
  models: ModelDescriptor[];
  timeouts: ModelEndpointTimeouts;
  createdAt: number;
  updatedAt: number;
}

export interface StoredModelCredential {
  userId: string;
  endpointId: string;
  revision: number;
  envelope: string;
  hint: string;
  updatedAt: number;
}

export interface ModelEndpointOwnerView {
  id: string;
  schemaVersion: typeof MODEL_ENDPOINT_SCHEMA_VERSION;
  displayName: string;
  protocol: ModelProtocol;
  baseUrl: string;
  networkClass: ModelNetworkClass;
  authMode: ModelAuthMode;
  credentialConfigured: boolean;
  credentialHint: string | null;
  credentialRevision: number | null;
  providerAccountId: string | null;
  revision: number;
  enabled: boolean;
  models: ModelDescriptor[];
  timeouts: ModelEndpointTimeouts;
  createdAt: number;
  updatedAt: number;
}

export interface ModelEndpointPublicProjection {
  id: string;
  schemaVersion: typeof MODEL_ENDPOINT_PUBLIC_SCHEMA_VERSION;
  displayName: string;
  protocol: ModelProtocol;
  available: boolean;
  models: ModelDescriptor[];
}

export interface CreateModelEndpointInput {
  displayName: string;
  protocol: ModelProtocol;
  baseUrl: string;
  networkClass: ModelNetworkClass;
  authMode: ModelAuthMode;
  credential?: string;
  providerAccountId?: string | null;
  enabled?: boolean;
  models?: ModelDescriptorInput[];
  timeouts?: Partial<ModelEndpointTimeouts>;
}

export interface UpdateModelEndpointInput {
  expectedRevision: number;
  displayName?: string;
  protocol?: ModelProtocol;
  baseUrl?: string;
  networkClass?: ModelNetworkClass;
  authMode?: ModelAuthMode;
  providerAccountId?: string | null;
  enabled?: boolean;
  models?: ModelDescriptorInput[];
  timeouts?: Partial<ModelEndpointTimeouts>;
}

export interface SetModelCredentialInput {
  expectedCredentialRevision: number | null;
  credential: string;
}

export interface ClearModelCredentialInput {
  expectedCredentialRevision: number;
  confirm: true;
}

export interface DeleteModelEndpointInput {
  expectedRevision: number;
}

export interface ModelEndpointListOptions {
  limit?: number;
  offset?: number;
}

export interface ModelEndpointRepository {
  transaction<T>(operation: () => T): T;
  listEndpoints(userId: string, options?: ModelEndpointListOptions): ModelEndpointRecord[];
  getEndpoint(userId: string, endpointId: string): ModelEndpointRecord | null;
  insertEndpoint(
    endpoint: ModelEndpointRecord,
    credential: StoredModelCredential | null,
  ): void;
  replaceEndpoint(endpoint: ModelEndpointRecord, expectedRevision: number): boolean;
  setCredential(
    endpoint: ModelEndpointRecord,
    credential: StoredModelCredential,
    expectedRevision: number,
    expectedCredentialRevision: number | null,
  ): boolean;
  clearCredential(
    userId: string,
    endpointId: string,
    nextRevision: number,
    updatedAt: number,
    expectedRevision: number,
    expectedCredentialRevision: number,
  ): boolean;
  getCredential(userId: string, endpointId: string): StoredModelCredential | null;
  deleteEndpoint(userId: string, endpointId: string, expectedRevision: number): boolean;
}

export interface ModelEndpointServiceOptions {
  repository: ModelEndpointRepository;
  getMasterSecret?: () => Buffer;
  relayOptions?: RelayStationsOptions;
  now?: () => number;
  newEndpointId?: () => string;
}
