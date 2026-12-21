import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import { loadSecret } from "../../env.js";
import type { SqliteModelEndpointRepository } from "../../db/modelGatewayRepository.js";
import { decryptModelCredential } from "../credentialCrypto.js";
import { ModelGatewayError } from "../errors.js";
import type { OpenAICompatibleEndpointLease } from "../providers/openaiCompatibleTypes.js";
import { assertResolvedAddressesForNetworkClass } from "../urlPolicy.js";

export type AddressLookup = (hostname: string) => Promise<readonly string[]>;

export interface VaultEndpointResolverOptions {
  repository: SqliteModelEndpointRepository;
  getMasterSecret?: () => Buffer;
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

/**
 * Turns an owner-scoped endpoint row into the short-lived lease consumed by
 * the OpenAI-compatible adapter. The credential buffer is zeroized on release.
 */
export class VaultEndpointResolver {
  private readonly repository: SqliteModelEndpointRepository;
  private readonly getMasterSecret: () => Buffer;
  private readonly lookup: AddressLookup;

  constructor(options: VaultEndpointResolverOptions) {
    this.repository = options.repository;
    this.getMasterSecret = options.getMasterSecret ?? (() => loadSecret());
    this.lookup = options.lookup ?? defaultLookup;
  }

  async acquire(request: {
    userId: string;
    endpointId: string;
  }): Promise<OpenAICompatibleEndpointLease> {
    const endpoint = this.repository.getEndpoint(request.userId, request.endpointId);
    if (!endpoint || !endpoint.enabled) {
      throw new ModelGatewayError(404, "model_endpoint_not_found", "Model endpoint is unavailable");
    }
    const url = new URL(endpoint.baseUrl);
    let addresses: readonly string[];
    try {
      addresses = await this.lookup(url.hostname.replace(/^\[|\]$/g, ""));
      assertResolvedAddressesForNetworkClass(endpoint.networkClass, addresses);
    } catch {
      throw new ModelGatewayError(
        502,
        "network_policy_mismatch",
        "Model endpoint network verification failed",
      );
    }
    const verifiedAddresses = Object.freeze(
      Array.from(new Set(addresses.map((address) => address.trim()))),
    );

    let credential: Buffer | null = null;
    let masterSecret: Buffer | null = null;
    if (endpoint.authMode !== "none") {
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
