import { validateWriteSnapshot } from "./authority.js";
import { GatewayP2pError } from "./errors.js";
import type {
  GatewayP2pWriteGate,
  GatewayP2pProtocolConnection,
  GatewayP2pWriteSnapshot,
  GatewayP2pWriteStatePart,
} from "./types.js";

export interface GatewayP2pGlobalWriteGateOptions {
  readonly inspectRelay: (deviceId: string) => GatewayP2pWriteStatePart;
  readonly inspectP2p: (deviceId: string) => GatewayP2pWriteStatePart;
  readonly countOutcomeUnknown: (deviceId: string) => number;
  readonly extra?: GatewayP2pWriteGate;
}

function validatePart(value: GatewayP2pWriteStatePart, label: string): GatewayP2pWriteStatePart {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof value.inspectable !== "boolean" ||
    !Number.isSafeInteger(value.connections) ||
    value.connections < 0 ||
    !Number.isSafeInteger(value.inFlightWrites) ||
    value.inFlightWrites < 0
  ) {
    throw new GatewayP2pError("p2p_write_hazard", `${label} write state is invalid`);
  }
  if (!value.inspectable) {
    throw new GatewayP2pError("p2p_write_hazard", `${label} write state cannot be verified`);
  }
  return value;
}

export function createGatewayP2pGlobalWriteGate(
  options: GatewayP2pGlobalWriteGateOptions,
): GatewayP2pWriteGate {
  const inspectBase = (input: {
    readonly deviceId: string;
    readonly p2pSessionId: string;
    readonly protocolConnection: GatewayP2pProtocolConnection | null;
  }): GatewayP2pWriteSnapshot => {
    let relay: GatewayP2pWriteStatePart;
    let p2p: GatewayP2pWriteStatePart;
    let unknown: number;
    try {
      relay = validatePart(options.inspectRelay(input.deviceId), "Relay");
      p2p = validatePart(options.inspectP2p(input.deviceId), "P2P");
      unknown = options.countOutcomeUnknown(input.deviceId);
    } catch (error) {
      if (error instanceof GatewayP2pError) throw error;
      throw new GatewayP2pError("p2p_write_hazard", "Global write state could not be verified", {
        cause: error,
      });
    }
    if (!Number.isSafeInteger(unknown) || unknown < 0) {
      throw new GatewayP2pError("p2p_write_hazard", "Unknown-write count is invalid");
    }
    return combineSnapshots(
      {
        inFlightWrites: relay.inFlightWrites + p2p.inFlightWrites,
        outcomeUnknownWrites: unknown,
      },
      null,
    );
  };

  const inspectSync = (input: {
    readonly deviceId: string;
    readonly p2pSessionId: string;
    readonly protocolConnection: GatewayP2pProtocolConnection | null;
  }): GatewayP2pWriteSnapshot => {
    const base = inspectBase(input);
    if (!options.extra) return base;
    if (!options.extra.inspectSync) {
      throw new GatewayP2pError(
        "p2p_write_hazard",
        "Additional write gate cannot be fenced synchronously",
      );
    }
    return combineSnapshots(
      base,
      validateWriteSnapshot(options.extra.inspectSync(input)),
    );
  };

  return Object.freeze({
    inspectSync,
    async inspect(input: {
      readonly deviceId: string;
      readonly p2pSessionId: string;
      readonly protocolConnection: GatewayP2pProtocolConnection | null;
    }): Promise<GatewayP2pWriteSnapshot> {
      const base = inspectBase(input);
      if (!options.extra) return base;
      if (options.extra.inspectSync) return inspectSync(input);
      const extra = validateWriteSnapshot(await options.extra.inspect(input));
      return combineSnapshots(base, extra);
    },
  });
}

function combineSnapshots(
  base: GatewayP2pWriteSnapshot,
  extra: GatewayP2pWriteSnapshot | null,
): GatewayP2pWriteSnapshot {
  const inFlightWrites = base.inFlightWrites + (extra?.inFlightWrites ?? 0);
  const outcomeUnknownWrites =
    base.outcomeUnknownWrites + (extra?.outcomeUnknownWrites ?? 0);
  if (!Number.isSafeInteger(inFlightWrites) || !Number.isSafeInteger(outcomeUnknownWrites)) {
    throw new GatewayP2pError("p2p_write_hazard", "Combined write state exceeded its bound");
  }
  return Object.freeze({ inFlightWrites, outcomeUnknownWrites });
}
