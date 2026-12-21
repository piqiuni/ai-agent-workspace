import { createHash, createHmac, randomBytes } from "node:crypto";
import type {
  RelayJoinAuthRequest,
  RelayJoinDecision,
} from "./authorizer.js";
import { isValidRelayRouteId } from "./protocol.js";

export const GATEWAY_CONTROL_AUTH_DOMAIN = "sovrel-relay-join-auth/v1";
export const GATEWAY_CONTROL_PATH = "/internal/mobile-relay/authorize";
const SHA256_HEX = /^[0-9a-f]{64}$/;
const NONCE = /^[A-Za-z0-9_-]{16,128}$/;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_TIMEOUT_MS = 15_000;

export interface GatewayControlAuthorizerOptions {
  readonly url: string;
  readonly sharedSecret: Buffer | Uint8Array | string;
  readonly timeoutMs?: number;
  readonly allowInsecureLoopback?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly nonce?: () => string;
  readonly keyId?: string;
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

export function validateGatewayControlUrl(raw: string, allowInsecureLoopback: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TypeError("gatewayControl.url is invalid");
  }
  const allowedScheme =
    parsed.protocol === "https:" ||
    (allowInsecureLoopback && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
  if (
    !allowedScheme ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== GATEWAY_CONTROL_PATH
  ) {
    throw new TypeError(
      `gatewayControl.url must use HTTPS (or explicit loopback HTTP) and path ${GATEWAY_CONTROL_PATH}`,
    );
  }
  return parsed;
}

export function gatewayControlSignature(
  secret: Buffer,
  timestamp: string,
  nonce: string,
  canonicalBody: string,
): string {
  return createHmac("sha256", secret)
    .update(`${GATEWAY_CONTROL_AUTH_DOMAIN}\n${timestamp}\n${nonce}\n${canonicalBody}`, "utf8")
    .digest("base64url");
}

export class GatewayControlJoinAuthorizer {
  readonly #url: URL;
  readonly #secret: Buffer;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #nonce: () => string;
  readonly #keyId: string;

  constructor(options: GatewayControlAuthorizerOptions) {
    this.#url = validateGatewayControlUrl(options.url, options.allowInsecureLoopback === true);
    this.#secret = Buffer.from(options.sharedSecret);
    if (this.#secret.byteLength < 32 || this.#secret.byteLength > 4096) {
      throw new TypeError("gateway control shared secret must contain 32 to 4096 bytes");
    }
    const timeoutMs = options.timeoutMs ?? 3_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new TypeError(`gateway control timeoutMs must be 1 to ${MAX_TIMEOUT_MS}`);
    }
    this.#timeoutMs = timeoutMs;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#nonce =
      options.nonce ?? (() => randomBytes(18).toString("base64url"));
    const keyId = options.keyId ?? "primary";
    if (!KEY_ID.test(keyId)) throw new TypeError("gateway control keyId is invalid");
    this.#keyId = keyId;
  }

  get url(): string {
    return this.#url.toString();
  }

  isConfigured(): boolean {
    return true;
  }

  async authorize(request: RelayJoinAuthRequest): Promise<RelayJoinDecision> {
    if (
      !isValidRelayRouteId(request.routeId) ||
      request.credential.byteLength < 16 ||
      request.credential.byteLength > 2048
    ) {
      return { allowed: false, outcome: "invalid_credential" };
    }
    const credentialSha256 = createHash("sha256").update(request.credential).digest("hex");
    if (!SHA256_HEX.test(credentialSha256)) {
      return { allowed: false, outcome: "invalid_credential" };
    }
    const body = JSON.stringify({
      v: 1,
      keyId: this.#keyId,
      connectionId: request.connectionId,
      role: request.role,
      routeId: request.routeId,
      credentialSha256,
      remoteAddress: request.remoteAddress,
    });
    const timestamp = String(this.#now());
    const nonce = this.#nonce();
    if (!NONCE.test(nonce)) {
      return { allowed: false, outcome: "unavailable" };
    }
    const signature = gatewayControlSignature(this.#secret, timestamp, nonce, body);
    try {
      const response = await this.#fetch(this.#url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-sovrel-relay-timestamp": timestamp,
          "x-sovrel-relay-nonce": nonce,
          "x-sovrel-relay-signature": signature,
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (response.status === 401 || response.status === 403) {
        return { allowed: false, outcome: "invalid_credential" };
      }
      if (!response.ok) return { allowed: false, outcome: "unavailable" };
      const result = (await response.json()) as unknown;
      if (
        typeof result !== "object" ||
        result === null ||
        Array.isArray(result)
      ) {
        return { allowed: false, outcome: "unavailable" };
      }
      const record = result as { readonly allowed?: unknown; readonly outcome?: unknown };
      if (record.allowed === true) return { allowed: true };
      if (record.outcome === "unavailable") {
        return { allowed: false, outcome: "unavailable" };
      }
      return { allowed: false, outcome: "invalid_credential" };
    } catch {
      return { allowed: false, outcome: "unavailable" };
    }
  }
}
