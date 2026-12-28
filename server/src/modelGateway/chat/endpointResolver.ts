import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import {
  resolveRelayStationCredential,
  type RelayStationsOptions,
} from "../../accounts/relayStations.js";
import { ProviderAccountError } from "../../accounts/types.js";
import { loadSecret } from "../../env.js";
import type { SqliteModelEndpointRepository } from "../../db/modelGatewayRepository.js";
import { decryptModelCredential } from "../credentialCrypto.js";
import { ModelGatewayError, type ModelGatewayErrorCode } from "../errors.js";
import type { OpenAICompatibleEndpointLease } from "../providers/openaiCompatibleTypes.js";
import type { ModelNetworkClass } from "../types.js";
import { assertResolvedAddressesForNetworkClass } from "../urlPolicy.js";

export type AddressLookup = (
  hostname: string,
  options?: { signal?: AbortSignal },
) => Promise<readonly string[]>;

export interface VaultEndpointResolverOptions {
  repository: SqliteModelEndpointRepository;
  getMasterSecret?: () => Buffer;
  relayOptions?: RelayStationsOptions;
  lookup?: AddressLookup;
}

async function defaultLookup(hostname: string): Promise<readonly string[]> {
  const family = net.isIP(hostname);
  if (family) return [hostname];
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

function unavailable(message: string): never {
  throw new ModelGatewayError(409, "credential_unavailable", message);
}

function policyMismatch(): ModelGatewayError {
  return new ModelGatewayError(
    502,
    "network_policy_mismatch",
    "Model endpoint network verification failed",
  );
}

async function lookupWithinBound(
  hostname: string,
  networkClass: ModelNetworkClass,
  timeoutMs: number,
  lookup: AddressLookup,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  if (signal?.aborted) {
    throw new ModelGatewayError(499, "request_canceled", "Model endpoint lookup was canceled");
  }
  return await new Promise<readonly string[]>((resolve, reject) => {
    const lookupController = new AbortController();
    let settled = false;
    const finish = (operation: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      operation();
    };
    const timer = setTimeout(() => {
      finish(() => {
        lookupController.abort();
        reject(
          new ModelGatewayError(
            504,
            "network_verification_timeout",
            "Model endpoint network verification timed out",
          ),
        );
      });
    }, timeoutMs);
    const onAbort = (): void => {
      finish(() => {
        lookupController.abort(signal?.reason);
        reject(
          new ModelGatewayError(499, "request_canceled", "Model endpoint lookup was canceled"),
        );
      });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    void Promise.resolve().then(() => {
      if (settled) return;
      let pending: Promise<readonly string[]>;
      try {
        pending = Promise.resolve(lookup(hostname, { signal: lookupController.signal }));
      } catch {
        finish(() => reject(policyMismatch()));
        return;
      }
      void pending.then(
        (addresses) => {
          if (settled) return;
          try {
            const normalized = Array.from(
              new Set(addresses.map((address) => address.trim())),
            );
            assertResolvedAddressesForNetworkClass(networkClass, normalized);
            finish(() => resolve(Object.freeze(normalized)));
          } catch {
            finish(() => reject(policyMismatch()));
          }
        },
        () => {
          if (!settled) finish(() => reject(policyMismatch()));
        },
      );
    });
  });
}

/**
 * Turns an owner-scoped endpoint row into the short-lived lease consumed by
 * the OpenAI-compatible adapter. The credential buffer is zeroized on release.
 */
export class VaultEndpointResolver {
  private readonly repository: SqliteModelEndpointRepository;
  private readonly getMasterSecret: () => Buffer;
  private readonly relayOptions?: RelayStationsOptions;
  private readonly lookup: AddressLookup;

  constructor(options: VaultEndpointResolverOptions) {
    this.repository = options.repository;
    this.getMasterSecret = options.getMasterSecret ?? (() => loadSecret());
    this.relayOptions = options.relayOptions;
    this.lookup = options.lookup ?? defaultLookup;
  }

  async acquire(request: {
    userId: string;
    endpointId: string;
    signal?: AbortSignal;
  }): Promise<OpenAICompatibleEndpointLease> {
    const endpoint = this.repository.getEndpoint(request.userId, request.endpointId);
    if (!endpoint || !endpoint.enabled) {
      throw new ModelGatewayError(404, "model_endpoint_not_found", "Model endpoint is unavailable");
    }
    const url = new URL(endpoint.baseUrl);
    const verifiedAddresses = await lookupWithinBound(
      url.hostname.replace(/^\[|\]$/g, ""),
      endpoint.networkClass,
      endpoint.timeouts.connectTimeoutMs,
      this.lookup,
      request.signal,
    );

    let credential: Buffer | null = null;
    let masterSecret: Buffer | null = null;
    if (endpoint.authMode !== "none") {
      if (endpoint.providerAccountId) {
        let resolved;
        try {
          resolved = resolveRelayStationCredential(endpoint.providerAccountId, {
            ...this.relayOptions,
            userId: request.userId,
            requiredScope: "chat",
          });
        } catch (error) {
          if (error instanceof ProviderAccountError) {
            throw new ModelGatewayError(
              error.status,
              error.code as ModelGatewayErrorCode,
              error.message,
            );
          }
          throw error;
        }
        if (url.origin !== new URL(resolved.station.baseUrl).origin) {
          throw policyMismatch();
        }
        credential = Buffer.from(resolved.apiKey, "utf8");
      } else {
        const stored = this.repository.getCredential(request.userId, endpoint.id);
        if (!stored || endpoint.credentialRevision === null) {
          unavailable("Model credential is unavailable");
        }
        if (stored.revision !== endpoint.credentialRevision) {
          throw new ModelGatewayError(500, "credential_corrupt", "Model credential is corrupt");
        }
        try {
          masterSecret = Buffer.from(this.getMasterSecret());
        } catch {
          unavailable("Model credential storage is unavailable");
        }
        if (masterSecret.byteLength < 32) {
          masterSecret.fill(0);
          unavailable("Model credential storage is unavailable");
        }
        try {
          credential = decryptModelCredential(
            stored.envelope,
            {
              userId: request.userId,
              endpointId: endpoint.id,
              credentialRevision: stored.revision,
            },
            masterSecret,
          );
        } catch {
          masterSecret.fill(0);
          throw new ModelGatewayError(500, "credential_corrupt", "Model credential is corrupt");
        } finally {
          masterSecret.fill(0);
        }
      }
    }

    let released = false;
    return {
      endpointId: endpoint.id,
      displayName: endpoint.displayName,
      protocol: endpoint.protocol,
      baseUrl: endpoint.baseUrl,
      networkClass: endpoint.networkClass,
      authMode: endpoint.authMode,
      credential,
      timeouts: { ...endpoint.timeouts },
      revision: endpoint.revision,
      networkVerified: true,
      verifiedAddresses,
      release: () => {
        if (released) return;
        released = true;
        credential?.fill(0);
        credential = null;
      },
    };
  }
}
