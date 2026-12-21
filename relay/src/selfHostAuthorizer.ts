import type {
  RelayJoinAuthRequest,
  RelayJoinDecision,
  RelayJoinAuthorizer,
} from "./authorizer.js";
import { loadGatewayControlSecret } from "./controlSecret.js";
import { GatewayControlJoinAuthorizer } from "./gatewayControlAuthorizer.js";
import { createSelfHostJoinAuthorizer } from "./hashedJoinAuthorizer.js";
import {
  SelfHostConfigError,
  type SelfHostConfig,
} from "./selfHostConfig.js";

export interface SelfHostRuntimeAuthorizer {
  readonly mode: "gateway-control" | "static-hashes";
  readonly authorize: RelayJoinAuthorizer;
  ready(): boolean;
}

export function createSelfHostRuntimeAuthorizer(
  config: SelfHostConfig,
  options: { readonly loadSecret?: (path: string) => Buffer } = {},
): SelfHostRuntimeAuthorizer {
  if (config.gatewayControl) {
    let secret: Buffer;
    try {
      secret = (options.loadSecret ?? loadGatewayControlSecret)(
        config.gatewayControl.sharedSecretFile,
      );
    } catch {
      throw new SelfHostConfigError(
        "control_secret_unreadable",
        "gatewayControl.sharedSecretFile",
        "gateway control shared secret file could not be read safely",
      );
    }
    const authorizer = new GatewayControlJoinAuthorizer({
      url: config.gatewayControl.url,
      sharedSecret: secret,
      timeoutMs: config.gatewayControl.timeoutMs,
      allowInsecureLoopback: config.listen.allowInsecureLoopback,
      keyId: config.gatewayControl.keyId,
    });
    return {
      mode: "gateway-control",
      authorize: (request: RelayJoinAuthRequest): Promise<RelayJoinDecision> =>
        authorizer.authorize(request),
      ready: () => authorizer.isConfigured(),
    };
  }
  const staticAuthorizer = createSelfHostJoinAuthorizer(config);
  return {
    mode: "static-hashes",
    authorize: (request) => staticAuthorizer.authorize(request),
    ready: () => staticAuthorizer.hasActiveGrant(),
  };
}
