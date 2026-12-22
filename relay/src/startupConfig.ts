import { existsSync } from "node:fs";
import type { HashedJoinGrant } from "./hashedJoinAuthorizer.js";
import { isValidRelayRouteId } from "./protocol.js";
import {
  SelfHostConfigError,
  type SelfHostCredentialMode,
} from "./selfHostConfig.js";

const SHA256_HEX = /^[a-f0-9]{64}$/u;
const ROUTE_KEYS = new Set([
  "routeId",
  "gatewayCredentialSha256",
  "mobileCredentialSha256",
  "credentialMode",
  "expiresAt",
]);

export type RelayStartupMode =
  | { readonly kind: "self-host"; readonly configFile: string }
  | { readonly kind: "legacy-dev" };

export interface StartupModeOptions {
  readonly container?: boolean;
}

export function isContainerRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    existsSync("/.dockerenv") ||
    existsSync("/run/.containerenv") ||
    Boolean(env.container?.trim())
  );
}

export function resolveStartupMode(
  env: NodeJS.ProcessEnv = process.env,
  options: StartupModeOptions = {},
): RelayStartupMode {
  const configFile = env.RELAY_CONFIG_FILE?.trim();
  if (configFile) return { kind: "self-host", configFile };
  const nodeEnv = (env.NODE_ENV ?? "").trim().toLowerCase();
  const container = options.container ?? isContainerRuntime(env);
  if (nodeEnv === "production" || container) {
    throw new SelfHostConfigError(
      "config_required",
      "RELAY_CONFIG_FILE",
      "RELAY_CONFIG_FILE is required in production or container mode",
    );
  }
  if (env.RELAY_DEV_LEGACY_MODE?.trim() !== "1") {
    throw new SelfHostConfigError(
      "config_required",
      "RELAY_CONFIG_FILE",
      "RELAY_CONFIG_FILE is required unless RELAY_DEV_LEGACY_MODE=1 is set for local development",
    );
  }
  return { kind: "legacy-dev" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseLegacyDevGrants(raw: string | undefined): HashedJoinGrant[] {
  if (!raw?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SelfHostConfigError(
      "invalid_dev_routes",
      "RELAY_DEV_ROUTES_JSON",
      "RELAY_DEV_ROUTES_JSON must contain valid JSON",
    );
  }
  if (!Array.isArray(parsed)) {
    throw new SelfHostConfigError(
      "invalid_dev_routes",
      "RELAY_DEV_ROUTES_JSON",
      "RELAY_DEV_ROUTES_JSON must contain a JSON array",
    );
  }
  const grants: HashedJoinGrant[] = [];
  const seenRoutes = new Set<string>();
  const seenHashes = new Set<string>();
  for (const [index, entry] of parsed.entries()) {
    const pathValue = `RELAY_DEV_ROUTES_JSON[${index}]`;
    if (!isRecord(entry)) {
      throw new SelfHostConfigError(
        "invalid_dev_route_grant",
        pathValue,
        "legacy development route grants must be objects",
      );
    }
    for (const key of Object.keys(entry)) {
      if (!ROUTE_KEYS.has(key)) {
        throw new SelfHostConfigError(
          "invalid_dev_route_grant",
          pathValue,
          "legacy development route grants accept hashed credentials only",
        );
      }
    }
    if (
      typeof entry.routeId !== "string" ||
      typeof entry.gatewayCredentialSha256 !== "string" ||
      typeof entry.mobileCredentialSha256 !== "string" ||
      (entry.credentialMode !== "reusable" && entry.credentialMode !== "single-use")
    ) {
      throw new SelfHostConfigError(
        "invalid_dev_route_grant",
        pathValue,
        "legacy development route grant fields are invalid",
      );
    }
    if (!isValidRelayRouteId(entry.routeId) || seenRoutes.has(entry.routeId)) {
      throw new SelfHostConfigError(
        "invalid_dev_route_grant",
        pathValue,
        "legacy development route id is invalid or duplicated",
      );
    }
    seenRoutes.add(entry.routeId);
    const hashes = [entry.gatewayCredentialSha256, entry.mobileCredentialSha256];
    if (
      hashes.some((hash) => !SHA256_HEX.test(hash)) ||
      hashes[0] === hashes[1] ||
      hashes.some((hash) => seenHashes.has(hash))
    ) {
      throw new SelfHostConfigError(
        "invalid_dev_route_grant",
        pathValue,
        "legacy development route credential hashes are invalid or duplicated",
      );
    }
    for (const hash of hashes) seenHashes.add(hash);
    const expiresAt =
      entry.expiresAt === undefined
        ? undefined
        : typeof entry.expiresAt === "number" &&
            Number.isSafeInteger(entry.expiresAt) &&
            entry.expiresAt > 0
          ? entry.expiresAt
          : null;
    if (expiresAt === null) {
      throw new SelfHostConfigError(
        "invalid_dev_route_grant",
        pathValue,
        "legacy development route expiry is invalid",
      );
    }
    const credentialMode = entry.credentialMode as SelfHostCredentialMode;
    for (const [role, credentialSha256] of [
      ["gateway", entry.gatewayCredentialSha256],
      ["mobile", entry.mobileCredentialSha256],
    ] as const) {
      grants.push({
        routeId: entry.routeId,
        role,
        credentialSha256,
        credentialMode,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });
    }
  }
  return grants;
}
