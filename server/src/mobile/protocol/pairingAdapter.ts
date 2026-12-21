import crypto from "node:crypto";
import type { JsonObject, JsonValue } from "@sovrel/mobile-contracts";

import type { MobileIdentityService } from "../identity/service.js";
import { MobileProtocolRegistry } from "./capabilities.js";
import { MobileProtocolError } from "./errors.js";
import { canonicalJson } from "./fingerprint.js";
import type {
  MobileMethodCallContext,
  MobileOperationCallContext,
} from "./types.js";

const PAIRING_DECISION_DOMAIN =
  "ai-agent-workspace/mobile-pairing-decision/v1\0";

export interface MobilePairingDecisionSigner {
  sign(transcript: Uint8Array): Promise<string> | string;
}

export interface MobilePairingProtocolAdapter {
  enroll(
    params: JsonObject,
    context: MobileOperationCallContext,
  ): Promise<{ readonly requestId: string }>;
  status(
    params: JsonObject,
    context: MobileMethodCallContext,
  ): Promise<JsonValue>;
}

export interface MobilePairingRelayCredentialReader {
  describeDevice(deviceId: string, gatewayId: string): readonly {
    readonly routeId: string;
    readonly epoch: number;
    readonly expiresAt: number;
    readonly recoveryEpoch: number;
    readonly recoveryExpiresAt: number;
  }[];
}

export interface DatabaseMobilePairingAdapterOptions {
  readonly service: MobileIdentityService;
  readonly signer: MobilePairingDecisionSigner;
  readonly relayCredentials?: MobilePairingRelayCredentialReader;
  readonly decisionValidityMs?: number;
  readonly now?: () => number;
}

function identityFailure(error: {
  readonly code: string;
  readonly retryable: boolean;
}): MobileProtocolError {
  const code =
    error.code === "not_found" ||
      error.code === "pairing_request_not_found" ||
      error.code === "pairing_intent_not_found"
      ? "not_found"
      : error.code.includes("conflict") || error.code.includes("replay")
        ? "conflict"
        : error.code.includes("signature") || error.code.includes("code")
          ? "forbidden"
          : error.code.includes("invalid")
            ? "invalid_params"
            : "upstream_failed";
  return new MobileProtocolError({
    code,
    safeToRetrySameOperation: error.retryable,
  });
}

function stringField(params: JsonObject, name: string): string {
  const value = params[name];
  if (typeof value !== "string") throw new MobileProtocolError({ code: "invalid_params" });
  return value;
}

function compactDecisionId(requestId: string): string {
  return `mpd:v1:${requestId.slice("mpr:v1:".length)}`;
}

export class DatabaseMobilePairingAdapter implements MobilePairingProtocolAdapter {
  readonly #service: MobileIdentityService;
  readonly #signer: MobilePairingDecisionSigner;
  readonly #relayCredentials: MobilePairingRelayCredentialReader | null;
  readonly #validityMs: number;
  readonly #now: () => number;

  constructor(options: DatabaseMobilePairingAdapterOptions) {
    this.#service = options.service;
    this.#signer = options.signer;
    this.#relayCredentials = options.relayCredentials ?? null;
    this.#validityMs = options.decisionValidityMs ?? 15 * 60_000;
    this.#now = options.now ?? Date.now;
  }

  async enroll(params: JsonObject): Promise<{ readonly requestId: string }> {
    const platform =
      params.platform === undefined
        ? undefined
        : params.platform === "ios" || params.platform === "android"
          ? params.platform
          : null;
    if (platform === null) throw new MobileProtocolError({ code: "invalid_params" });
    const displayLabel =
      params.displayLabel === undefined
        ? undefined
        : typeof params.displayLabel === "string"
          ? params.displayLabel
          : null;
    if (displayLabel === null) throw new MobileProtocolError({ code: "invalid_params" });
    const result = this.#service.redeemPairingRequest({
      requestId: params.requestId,
      bootstrap: params.bootstrap,
      devicePublicBundle: params.devicePublicBundle,
      platform,
      displayLabel,
      requestedGrants: params.requestedGrants,
      nonce: params.nonce,
      issuedAt: params.issuedAt,
      signature: params.signature,
    });
    if (!result.ok) throw identityFailure(result.error);
    return { requestId: result.value.id };
  }

  async status(params: JsonObject): Promise<JsonValue> {
    const gatewayId = stringField(params, "gatewayId");
    const bootstrap = params.bootstrap;
    if (
      typeof bootstrap !== "object" ||
      bootstrap === null ||
      Array.isArray(bootstrap) ||
      typeof bootstrap.gateway !== "object" ||
      bootstrap.gateway === null ||
      Array.isArray(bootstrap.gateway) ||
      bootstrap.gateway.id !== gatewayId
    ) {
      throw new MobileProtocolError({ code: "invalid_params" });
    }
    const result = this.#service.probePairingRequest({
      requestId: params.requestId,
      deviceId: params.deviceId,
      bootstrap: params.bootstrap,
    });
    if (!result.ok) throw identityFailure(result.error);
    const view = result.value;
    if (view.status === "pending") return { status: "pending" };
    const now = this.#now();
    const issuedAt = view.decidedAt ?? now;
    const bootstrapExpiresAt =
      typeof bootstrap.expiresAt === "number" && Number.isSafeInteger(bootstrap.expiresAt)
        ? bootstrap.expiresAt
        : 0;
    const expiresAt = Math.max(issuedAt + this.#validityMs, bootstrapExpiresAt);
    const relayCredentials =
      view.status === "approved"
        ? this.#relayCredentials?.describeDevice(view.deviceId, gatewayId) ?? []
        : [];
    const approved =
      view.status === "approved"
        ? {
            grantRevision: view.grantRevision!,
            capabilitySetDigest: view.capabilitySetDigest!,
            approvedGrants: view.approvedGrants!,
            approvedRoutes: view.approvedRoutes!,
            credentialExpiresAt:
              relayCredentials.length > 0
                ? Math.min(...relayCredentials.map((entry) => entry.expiresAt))
                : expiresAt,
            ...(relayCredentials.length > 0 ? { relayCredentials } : {}),
          }
        : {};
    const decision = JSON.parse(JSON.stringify({
      v: 1,
      type: "mobile-pairing-decision",
      decisionId: compactDecisionId(view.requestId),
      gatewayId,
      requestId: view.requestId,
      bootstrapDigest: view.bootstrapDigest,
      deviceId: view.deviceId,
      deviceKeyEpoch: view.deviceKeyEpoch,
      status: view.status,
      issuedAt,
      expiresAt,
      ...approved,
    })) as JsonObject;
    const transcript = Buffer.concat([
      Buffer.from(PAIRING_DECISION_DOMAIN, "utf8"),
      Buffer.from(canonicalJson(decision), "utf8"),
    ]);
    const signature = await this.#signer.sign(transcript);
    return {
      status: view.status,
      decision,
      signature,
    };
  }
}

export function registerMobilePairingProtocol(
  registry: MobileProtocolRegistry,
  adapter: MobilePairingProtocolAdapter,
): MobileProtocolRegistry {
  registry
    .declareCapability({
      id: "mobile.pairing",
      revision: 1,
      support: "supported",
    })
    .registerMethod({
      capabilityId: "mobile.pairing",
      name: "pairing.enroll",
      revision: 1,
      safety: "operation",
      handler: async (params, context) => {
        const result = await adapter.enroll(params, context);
        return {
          state: "accepted",
          resultRef: {
            kind: "mobile-pairing-request",
            id: result.requestId,
          },
        };
      },
    })
    .registerMethod({
      capabilityId: "mobile.pairing",
      name: "pairing.status",
      revision: 1,
      safety: "read",
      timeoutMs: 10_000,
      handler: (params, context) => adapter.status(params, context),
    });
  return registry;
}

export function pairingDecisionSigningPayload(
  decision: Readonly<Record<string, unknown>>,
): Buffer {
  return Buffer.concat([
    Buffer.from(PAIRING_DECISION_DOMAIN, "utf8"),
    Buffer.from(canonicalJson(JSON.parse(JSON.stringify(decision))), "utf8"),
  ]);
}

export function createEd25519PairingSigner(
  gatewaySeed: Uint8Array,
): MobilePairingDecisionSigner {
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.from(gatewaySeed),
    ]),
    format: "der",
    type: "pkcs8",
  });
  return {
    sign(transcript) {
      return crypto.sign(null, Buffer.from(transcript), privateKey).toString("base64url");
    },
  };
}
