import {
  resolveRelayStationCredential,
  type RelayStationSummary,
} from "../accounts/relayStations.js";
import { ProviderAccountError } from "../accounts/types.js";
import { db as coreDb } from "../db/core.js";
import { SqliteModelEndpointRepository } from "../db/modelGatewayRepository.js";
import { ensureModelGatewaySchema } from "../db/modelGatewaySchema.js";
import { VaultEndpointResolver } from "../modelGateway/chat/endpointResolver.js";
import type { ModelNetworkClass } from "../modelGateway/types.js";
import { decryptImageStudioApiKey } from "./crypto.js";
import {
  ImageStudioError,
  type ImageStudioProviderId,
  type ImageStudioProviderSettingsStored,
} from "./types.js";

export interface ResolvedImageStudioCredential {
  source: "provider-account" | "model-endpoint" | "studio-key";
  apiBaseUrl: string;
  apiKey: string;
  station: RelayStationSummary | null;
  networkClass: ModelNetworkClass | null;
  release: () => void;
}

export function validateImageStudioBaseUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ImageStudioError(400, "invalid_api_url", "apiBaseUrl must be a valid HTTP/HTTPS URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ImageStudioError(400, "invalid_api_url", "apiBaseUrl protocol must be http or https");
  }
  if (parsed.username || parsed.password) {
    throw new ImageStudioError(
      400,
      "invalid_api_url",
      "apiBaseUrl cannot include embedded credentials",
    );
  }
  return trimmed;
}

function cleanLinkId(raw: unknown, label: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 160 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ImageStudioError(400, "validation_failed", `${label} contains invalid characters`);
  }
  return trimmed;
}

/**
 * Applies providerAccountId / modelEndpointId updates while ensuring that
 * setting one non-null clears the other unless both are explicitly supplied.
 */
export function applyProviderLinkPatch(
  target: ImageStudioProviderSettingsStored,
  patch: { providerAccountId?: unknown; modelEndpointId?: unknown },
): void {
  const hasAccountId = patch.providerAccountId !== undefined;
  const hasEndpointId = patch.modelEndpointId !== undefined;
  const nextAccountId = hasAccountId ? cleanLinkId(patch.providerAccountId, "providerAccountId") : undefined;
  const nextEndpointId = hasEndpointId ? cleanLinkId(patch.modelEndpointId, "modelEndpointId") : undefined;
  if (hasAccountId) target.providerAccountId = nextAccountId ?? null;
  if (hasEndpointId) target.modelEndpointId = nextEndpointId ?? null;
  if (nextAccountId && !hasEndpointId) target.modelEndpointId = null;
  if (nextEndpointId && !hasAccountId) target.providerAccountId = null;
}

/**
 * Strips any existing /v1 or /v1beta suffix from a relay station baseUrl and
 * adapts it for the selected Image Studio protocol.
 */
export function adaptStationBaseUrlForProtocol(
  baseUrl: string,
  protocol: ImageStudioProviderId,
): string {
  const root = baseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(?:v1beta|v1)$/i, "")
    .replace(/\/+$/, "");
  return protocol === "openai-compatible" ? `${root}/v1` : `${root}/v1beta`;
}

/** Maps unified provider-account errors onto Image Studio HTTP errors. */
export function mapProviderAccountError(error: unknown): ImageStudioError {
  if (error instanceof ImageStudioError) return error;
  if (error instanceof ProviderAccountError) {
    if (error.code === "scope_not_permitted") {
      return new ImageStudioError(403, "scope_not_permitted", error.message);
    }
    if (error.code === "station_not_found") {
      return new ImageStudioError(404, "provider_account_not_found", error.message);
    }
    if (error.code === "credential_corrupt" || error.code === "missing_station_secret") {
      return new ImageStudioError(500, "credential_corrupt", error.message);
    }
    if (error.code === "invalid_station_id") {
      return new ImageStudioError(400, "provider_account_not_found", error.message);
    }
    return new ImageStudioError(error.status, error.code, error.message);
  }
  throw error;
}

/**
 * Resolves Image Studio credentials with strict precedence:
 * 1) Unified provider account (`providerAccountId`, scope "image")
 * 2) Legacy linked Direct Model endpoint (`modelEndpointId`)
 * 3) Dedicated encrypted Image Studio API key (`apiKeyEnc`)
 */
export async function resolveImageStudioCredential(input: {
  userId: string;
  provider: ImageStudioProviderId;
  apiBaseUrl: string;
  providerCfg: ImageStudioProviderSettingsStored;
  dataDir?: string;
  masterSecret?: Buffer;
}): Promise<ResolvedImageStudioCredential> {
  const accountId = input.providerCfg.providerAccountId?.trim() || "";
  if (accountId) {
    try {
      const resolved = resolveRelayStationCredential(accountId, {
        userId: input.userId,
        requiredScope: "image",
        ...(input.dataDir ? { dataDir: input.dataDir } : {}),
        ...(input.masterSecret ? { masterSecret: input.masterSecret } : {}),
      });
      return {
        source: "provider-account",
        apiBaseUrl: adaptStationBaseUrlForProtocol(resolved.station.baseUrl, input.provider),
        apiKey: resolved.apiKey,
        station: resolved.station,
        networkClass: resolved.networkClass,
        release: () => undefined,
      };
    } catch (error) {
      throw mapProviderAccountError(error);
    }
  }

  const endpointId = input.providerCfg.modelEndpointId?.trim() || "";
  if (endpointId) {
    try {
      ensureModelGatewaySchema(coreDb);
      const repo = new SqliteModelEndpointRepository(coreDb);
      const resolver = new VaultEndpointResolver({
        repository: repo,
        ...(input.masterSecret ? { getMasterSecret: () => input.masterSecret! } : {}),
      });
      const lease = await resolver.acquire({
        userId: input.userId,
        endpointId,
      });
      return {
        source: "model-endpoint",
        apiBaseUrl: lease.baseUrl.replace(/\/+$/, ""),
        apiKey: lease.credential ? lease.credential.toString("utf8") : "",
        station: null,
        networkClass: null,
        release: lease.release,
      };
    } catch {
      throw new ImageStudioError(
        400,
        "linked_endpoint_unavailable",
        "Linked Direct Model endpoint is missing, disabled, or lacks a valid credential",
      );
    }
  }

  return {
    source: "studio-key",
    apiBaseUrl: input.apiBaseUrl.replace(/\/+$/, ""),
    apiKey: decryptImageStudioApiKey(input.providerCfg.apiKeyEnc, input.masterSecret),
    station: null,
    networkClass: null,
    release: () => undefined,
  };
}
