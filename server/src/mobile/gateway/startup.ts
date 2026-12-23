import { GatewayMobileSessionReadModel } from "../protocol/gatewaySessionReadModel.js";
import {
  createMobileGatewayRuntime,
  type MobileGatewayRuntime,
  type MobileGatewayRuntimeOptions,
} from "./runtime.js";

/**
 * Production Gateway composition. Keeps the real mobile session read model
 * attached to the runtime used by the server entry point.
 */
export function createProductionMobileGatewayRuntime(
  options: MobileGatewayRuntimeOptions,
): MobileGatewayRuntime {
  return createMobileGatewayRuntime({
    ...options,
    sessionReadModel:
      options.sessionReadModel ?? new GatewayMobileSessionReadModel(),
  });
}
