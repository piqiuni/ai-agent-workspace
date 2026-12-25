import type { PerMessageDeflateOptions, ServerOptions } from "ws";

/** Skip compressing tiny frames (keystrokes, pings) to avoid CPU churn. */
export const DEFAULT_WS_COMPRESSION_THRESHOLD_BYTES = 1024;
/** Low-latency deflate level balancing wire savings and CPU time. */
export const DEFAULT_WS_DEFLATE_LEVEL = 3;
export const DEFAULT_WS_ZLIB_CHUNK_SIZE = 16 * 1024;
export const DEFAULT_WS_ZLIB_MEM_LEVEL = 7;
export const DEFAULT_WS_CONCURRENCY_LIMIT = 10;

/** Strict per-channel maxPayload ceilings (enforced on inflated bytes by `ws`). */
export const DEFAULT_WS_AGENT_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
export const DEFAULT_WS_SERVICE_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
/** Matches `MAX_GUNZIP_OUTPUT_BYTES` in `transportLimits.ts`. */
export const ABSOLUTE_MAX_WS_PAYLOAD_BYTES = 32 * 1024 * 1024;

export interface BoundedWsCompressionOverrides {
  threshold?: number;
  level?: number;
  chunkSize?: number;
  memLevel?: number;
  concurrencyLimit?: number;
  serverNoContextTakeover?: boolean;
  clientNoContextTakeover?: boolean;
}

export interface BoundedWsServerInput {
  maxPayload: number;
  noServer?: boolean;
  compression?: false | BoundedWsCompressionOverrides;
  handleProtocols?: ServerOptions["handleProtocols"];
}

function assertPositiveIntInRange(
  value: number,
  name: string,
  min: number,
  max: number,
): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/**
 * Builds bounded `permessage-deflate` options for Gateway WebSocket servers.
 * Context takeover is always disabled so idle connections release zlib state
 * instead of pinning sliding windows in daemon RAM.
 */
export function buildWsCompressionOptions(
  overrides: BoundedWsCompressionOverrides = {},
): PerMessageDeflateOptions {
  if (overrides.serverNoContextTakeover === false) {
    throw new RangeError("serverNoContextTakeover cannot be disabled");
  }
  if (overrides.clientNoContextTakeover === false) {
    throw new RangeError("clientNoContextTakeover cannot be disabled");
  }

  const threshold = assertPositiveIntInRange(
    overrides.threshold ?? DEFAULT_WS_COMPRESSION_THRESHOLD_BYTES,
    "threshold",
    256,
    1024 * 1024,
  );
  const level = assertPositiveIntInRange(
    overrides.level ?? DEFAULT_WS_DEFLATE_LEVEL,
    "level",
    1,
    9,
  );
  const chunkSize = assertPositiveIntInRange(
    overrides.chunkSize ?? DEFAULT_WS_ZLIB_CHUNK_SIZE,
    "chunkSize",
    1024,
    64 * 1024,
  );
  const memLevel = assertPositiveIntInRange(
    overrides.memLevel ?? DEFAULT_WS_ZLIB_MEM_LEVEL,
    "memLevel",
    1,
    9,
  );
  const concurrencyLimit = assertPositiveIntInRange(
    overrides.concurrencyLimit ?? DEFAULT_WS_CONCURRENCY_LIMIT,
    "concurrencyLimit",
    1,
    64,
  );

  return {
    threshold,
    concurrencyLimit,
    serverNoContextTakeover: true,
    clientNoContextTakeover: true,
    zlibDeflateOptions: {
      level,
      chunkSize,
      memLevel,
    },
    zlibInflateOptions: {
      chunkSize,
    },
  };
}

/**
 * Builds `ws.WebSocketServer` options with a strict inflated `maxPayload` cap
 * (preventing zip-bomb memory exhaustion via close code 1009) and bounded
 * `permessage-deflate` compression unless explicitly disabled for E2EE relays.
 */
export function buildBoundedWsServerOptions(
  input: BoundedWsServerInput,
): ServerOptions {
  const maxPayload = assertPositiveIntInRange(
    input.maxPayload,
    "maxPayload",
    1,
    ABSOLUTE_MAX_WS_PAYLOAD_BYTES,
  );

  const options: ServerOptions = {
    noServer: input.noServer ?? true,
    maxPayload,
    perMessageDeflate:
      input.compression === false
        ? false
        : buildWsCompressionOptions(input.compression),
  };
  if (input.handleProtocols) {
    options.handleProtocols = input.handleProtocols;
  }
  return options;
}
