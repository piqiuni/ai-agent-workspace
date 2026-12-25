import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { SqliteModelEndpointRepository } from "../db/modelGatewayRepository.js";
import { ensureModelGatewaySchema } from "../db/modelGatewaySchema.js";
import type { ModelAuthMode, ModelNetworkClass, ModelProtocol } from "../modelGateway/types.js";
import type { RecapDirectModelSettings } from "./store.js";

export interface SafeDirectModelEndpoint {
  id: string;
  displayName: string;
  protocol: ModelProtocol;
  networkClass: ModelNetworkClass;
  authMode: ModelAuthMode;
  enabled: boolean;
  credentialConfigured: boolean;
  available: boolean;
  models: Array<{
    modelId: string;
    source: "discovered" | "manual";
    streaming: "supported" | "unsupported" | "unknown";
  }>;
}

export interface DirectModelValidationIssue {
  code: string;
  field: string;
  message: string;
}

export interface DirectModelValidationResult {
  available: boolean;
  errors: DirectModelValidationIssue[];
  micro?: { endpointId: string; displayName: string; protocol: ModelProtocol; modelId: string };
  synthesis?: { endpointId: string; displayName: string; protocol: ModelProtocol; modelId: string };
}

/** Return user-scoped Direct Model endpoints without exposing credentials or envelopes. */
export function listSafeDirectModelEndpoints(
  userId: string,
  database: DatabaseSync = coreDb,
): SafeDirectModelEndpoint[] {
  ensureModelGatewaySchema(database);
  const repo = new SqliteModelEndpointRepository(database);
  return repo.listEndpoints(userId, { limit: 200 }).map((endpoint) => {
    const credentialConfigured = endpoint.credentialRevision !== null;
    const available = endpoint.enabled && (endpoint.authMode === "none" || credentialConfigured);
    return {
      id: endpoint.id,
      displayName: endpoint.displayName,
      protocol: endpoint.protocol,
      networkClass: endpoint.networkClass,
      authMode: endpoint.authMode,
      enabled: endpoint.enabled,
      credentialConfigured,
      available,
      models: endpoint.models.map((model) => ({
        modelId: model.modelId,
        source: model.source,
        streaming: model.capabilities.streaming,
      })),
    };
  });
}

function validateStageEndpoint(
  repo: SqliteModelEndpointRepository,
  userId: string,
  stage: "micro" | "synthesis",
  endpointId: string | null | undefined,
  modelId: string | null | undefined,
  errors: DirectModelValidationIssue[],
): { endpointId: string; displayName: string; protocol: ModelProtocol; modelId: string } | undefined {
  const epField = stage === "micro" ? "microEndpointId" : "synthesisEndpointId";
  const modelField = stage === "micro" ? "microModel" : "synthesisModel";
  const cleanEndpointId = endpointId?.trim() ?? "";
  const cleanModelId = modelId?.trim() ?? "";

  if (!cleanEndpointId) {
    errors.push({ code: "endpoint_required", field: epField, message: `Select a Direct Model endpoint for ${stage}` });
    return undefined;
  }
  if (!cleanModelId) {
    errors.push({ code: "model_required", field: modelField, message: `Select a model for ${stage}` });
    return undefined;
  }

  const endpoint = repo.getEndpoint(userId, cleanEndpointId);
  if (!endpoint) {
    errors.push({ code: "endpoint_not_found", field: epField, message: `Configured ${stage} endpoint was not found` });
    return undefined;
  }
  if (!endpoint.enabled) {
    errors.push({ code: "endpoint_disabled", field: epField, message: `Configured ${stage} endpoint is disabled` });
    return undefined;
  }
  if (endpoint.authMode !== "none" && endpoint.credentialRevision === null) {
    errors.push({ code: "credential_missing", field: epField, message: `Configured ${stage} endpoint is missing credentials` });
    return undefined;
  }
  if (endpoint.models.length > 0 && !endpoint.models.some((m) => m.modelId === cleanModelId)) {
    errors.push({
      code: "model_not_available",
      field: modelField,
      message: `Model '${cleanModelId}' is not configured on endpoint '${endpoint.displayName}'`,
    });
    return undefined;
  }
  return { endpointId: endpoint.id, displayName: endpoint.displayName, protocol: endpoint.protocol, modelId: cleanModelId };
}

/** Validate user-scoped Direct Model executor config for both Map and Reduce stages. */
export function validateDirectModelExecutorConfig(
  userId: string,
  config: RecapDirectModelSettings | null | undefined,
  options: { database?: DatabaseSync } = {},
): DirectModelValidationResult {
  const database = options.database ?? coreDb;
  ensureModelGatewaySchema(database);
  const repo = new SqliteModelEndpointRepository(database);
  const errors: DirectModelValidationIssue[] = [];

  if (!config) {
    return {
      available: false,
      errors: [{ code: "direct_model_not_configured", field: "directModel", message: "Direct Model executor is not configured" }],
    };
  }

  const microEpId = config.microEndpointId?.trim() || config.endpointId?.trim() || null;
  const synthesisEpId = config.synthesisEndpointId?.trim() || config.endpointId?.trim() || null;
  const micro = validateStageEndpoint(repo, userId, "micro", microEpId, config.microModel, errors);
  const synthesis = validateStageEndpoint(repo, userId, "synthesis", synthesisEpId, config.synthesisModel, errors);

  return {
    available: errors.length === 0 && Boolean(micro && synthesis),
    errors,
    ...(micro ? { micro } : {}),
    ...(synthesis ? { synthesis } : {}),
  };
}
