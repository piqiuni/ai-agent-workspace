import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  readRelaySecretFileWithMigration,
  writeRelaySecretFileV2,
  type RelayCryptoOptions,
  type RelaySecretBinding,
} from "../accounts/relayCrypto.js";
import {
  listRelayStations,
  resolveRelayStationCredential,
  type RelayStationSummary,
  type RelayStationsOptions,
} from "../accounts/relayStations.js";
import {
  assertRelayHostAllowed,
  validateAndClassifyRelayUrl,
  type RelayLookupFn,
} from "../accounts/relayUrlGuard.js";
import { ProviderAccountError } from "../accounts/types.js";
import { env } from "../env.js";
import type { RelayQuotaAvailableAccount } from "./types.js";

export interface QuotaSecretOptions extends RelayCryptoOptions {
  dataDir?: string;
}

const PROVIDER_ACCOUNT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function safeUserId(userId: string): string {
  return crypto.createHash("sha256").update(userId).digest("hex").slice(0, 32);
}

export function quotaSecretDir(userId: string, dataDir = env.dataDir): string {
  return path.join(dataDir, "relay-quota-secrets", safeUserId(userId));
}

export function quotaSecretPath(
  userId: string,
  monitorId: string,
  dataDir = env.dataDir,
): string {
  return path.join(quotaSecretDir(userId, dataDir), `${monitorId}.json`);
}

export function quotaSecretBinding(
  userId: string,
  monitorId: string,
  revision = 1,
): RelaySecretBinding {
  const safeRevision =
    Number.isSafeInteger(revision) && revision >= 1 ? revision : 1;
  return {
    ownerScope: `relay-quota:${userId}`,
    accountId: monitorId,
    keyRole: "api_key",
    credentialRevision: safeRevision,
  };
}

export function hasQuotaSecretFile(
  userId: string,
  monitorId: string,
  dataDir = env.dataDir,
): boolean {
  return fs.existsSync(quotaSecretPath(userId, monitorId, dataDir));
}

/**
 * Reads a relay-quota secret file using the shared v2 AES-256-GCM envelope.
 * Legacy plaintext JSON files (`{ apiKey }`) migrate atomically in place to
 * v2 `0o600` ciphertext stripping raw `apiKey`. Tampered v2 envelopes, wrong
 * keys, or AAD binding mismatches fail closed (`500 credential_corrupt`).
 */
export function readQuotaSecretWithMigration(
  userId: string,
  monitorId: string,
  revision = 1,
  opts: QuotaSecretOptions = {},
): { apiKey: string; revision: number; migrated: boolean } | null {
  const filePath = quotaSecretPath(userId, monitorId, opts.dataDir ?? env.dataDir);
  return readRelaySecretFileWithMigration(
    filePath,
    quotaSecretBinding(userId, monitorId, revision),
    { masterSecret: opts.masterSecret },
  );
}

export function writeQuotaSecret(
  userId: string,
  monitorId: string,
  apiKey: string,
  revision = 1,
  opts: QuotaSecretOptions = {},
): void {
  const filePath = quotaSecretPath(userId, monitorId, opts.dataDir ?? env.dataDir);
  writeRelaySecretFileV2(
    filePath,
    apiKey,
    quotaSecretBinding(userId, monitorId, revision),
    { masterSecret: opts.masterSecret },
  );
}

export function deleteQuotaSecret(
  userId: string,
  monitorId: string,
  dataDir = env.dataDir,
): void {
  try {
    fs.unlinkSync(quotaSecretPath(userId, monitorId, dataDir));
  } catch {
    /* already absent */
  }
}

export function maskQuotaSecret(apiKey: string): string {
  const text = apiKey.trim();
  if (text.length <= 8) return "••••";
  return `••••${text.slice(-4)}`;
}

export function isValidQuotaProviderAccountId(value: string): boolean {
  return !value.includes("..") && PROVIDER_ACCOUNT_ID_RE.test(value);
}

export function listUsageStationsSafe(
  userId: string,
  relayOptions?: RelayStationsOptions,
): RelayStationSummary[] {
  try {
    return listRelayStations({ ...relayOptions, ownerUserId: userId }).stations;
  } catch {
    return [];
  }
}

export function toAvailableQuotaAccounts(
  stations: readonly RelayStationSummary[],
): RelayQuotaAvailableAccount[] {
  return stations
    .filter((station) => station.scopes.includes("usage-read"))
    .map((station) => ({
      id: station.id,
      name: station.name,
      baseUrl: station.baseUrl,
      maskedApiKey: station.maskedApiKey,
      adapter: station.adapter,
      networkClass: station.networkClass,
    }));
}

export type QuotaCredentialResolution =
  | { ok: true; apiKey: string }
  | { ok: false; status: "no_key" | "http_error"; code: string; message: string };

/**
 * Resolves either a linked `usage-read` provider account (with same-origin
 * pinning) or a local v2-encrypted secret file, then runs SSRF host validation.
 * Corrupt local envelopes / non-missing provider crypto failures throw so
 * callers fail closed (`500 credential_corrupt`).
 */
export async function resolveQuotaCredentialAndCheckHost(
  userId: string,
  monitor: {
    id: string;
    baseUrl: string;
    providerAccountId: string | null;
    secretRevision: number;
  },
  opts: { relayOptions?: RelayStationsOptions; lookupFn?: RelayLookupFn } = {},
): Promise<QuotaCredentialResolution> {
  let apiKey: string | null = null;
  if (monitor.providerAccountId) {
    let resolved;
    try {
      resolved = resolveRelayStationCredential(monitor.providerAccountId, {
        ...opts.relayOptions,
        ownerUserId: userId,
        userId,
        requiredScope: "usage-read",
      });
    } catch (error) {
      if (error instanceof ProviderAccountError) {
        if (error.code === "station_not_found") {
          return {
            ok: false,
            status: "no_key",
            code: "provider_account_missing",
            message: "Linked provider account is missing",
          };
        }
        if (error.code === "scope_not_permitted") {
          return {
            ok: false,
            status: "no_key",
            code: "scope_not_permitted",
            message: "Linked provider account does not allow usage-read scope",
          };
        }
      }
      throw error;
    }
    const canonical = validateAndClassifyRelayUrl(monitor.baseUrl);
    if (new URL(canonical.baseUrl).origin !== new URL(resolved.station.baseUrl).origin) {
      return {
        ok: false,
        status: "http_error",
        code: "origin_mismatch",
        message: "Monitor URL origin does not match linked provider account",
      };
    }
    try {
      await assertRelayHostAllowed(canonical, opts.lookupFn ?? opts.relayOptions?.lookupFn);
    } catch (error) {
      if (error instanceof ProviderAccountError) {
        return { ok: false, status: "http_error", code: error.code, message: error.message };
      }
      throw error;
    }
    return { ok: true, apiKey: resolved.apiKey };
  }

  const secret = readQuotaSecretWithMigration(
    userId,
    monitor.id,
    monitor.secretRevision,
    opts.relayOptions,
  );
  if (!secret) {
    return {
      ok: false,
      status: "no_key",
      code: "no_key",
      message: "No API key is configured",
    };
  }
  apiKey = secret.apiKey;
  const canonical = validateAndClassifyRelayUrl(monitor.baseUrl);
  try {
    await assertRelayHostAllowed(canonical, opts.lookupFn ?? opts.relayOptions?.lookupFn);
  } catch (error) {
    if (error instanceof ProviderAccountError) {
      return { ok: false, status: "http_error", code: error.code, message: error.message };
    }
    throw error;
  }
  return { ok: true, apiKey };
}
