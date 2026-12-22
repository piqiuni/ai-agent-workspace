import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export const STUN_CONFIG_ENV = "SOVREL_STUN_CONFIG_FILE";
export const MAX_CONFIG_BYTES = 64 * 1024;

const TOP_LEVEL_KEYS = [
  "schemaVersion",
  "role",
  "features",
  "listeners",
  "health",
  "amplification",
  "limits",
  "logging",
];
const FEATURE_KEYS = [
  "binding",
  "turn",
  "allocation",
  "relay",
  "forwarding",
  "businessData",
];
const LISTENER_KEYS = ["family", "host", "port"];
const HEALTH_KEYS = ["host", "port"];
const AMPLIFICATION_KEYS = [
  "minRequestBytes",
  "maxRequestBytes",
  "maxResponseBytes",
  "maxRatio",
  "echoRequestAttributes",
  "maxAttributes",
];
const LIMIT_KEYS = [
  "globalPacketsPerSecond",
  "globalBurst",
  "perSourcePacketsPerSecond",
  "perSourceBurst",
  "maxTrackedSources",
  "sourceIdleTtlMs",
];
const LOGGING_KEYS = ["mode", "level"];
const HEALTH_HOSTS = new Set(["127.0.0.1", "::1"]);
const LOG_LEVELS = new Set(["info", "warn", "error"]);

export class StunConfigError extends Error {
  constructor(code) {
    super(code);
    this.name = "StunConfigError";
    this.code = code;
  }
}

function fail(code) {
  throw new StunConfigError(code);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function expectExactObject(value, keys, code) {
  if (!isObject(value)) fail(code);
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    fail(code);
  }
}

function expectIntegerInRange(value, minimum, maximum, code) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) fail(code);
}

function isWildcard(host, family) {
  return (family === "ipv4" && host === "0.0.0.0") || (family === "ipv6" && host === "::");
}

function parseFeatures(value) {
  expectExactObject(value, FEATURE_KEYS, "invalid_features");
  if (
    value.binding !== true ||
    value.turn !== false ||
    value.allocation !== false ||
    value.relay !== false ||
    value.forwarding !== false ||
    value.businessData !== false
  ) {
    fail("invalid_features");
  }
  return {
    binding: true,
    turn: false,
    allocation: false,
    relay: false,
    forwarding: false,
    businessData: false,
  };
}

function parseListeners(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) {
    fail("invalid_listeners");
  }

  const listeners = value.map((entry) => {
    expectExactObject(entry, LISTENER_KEYS, "invalid_listener");
    if (entry.family !== "ipv4" && entry.family !== "ipv6") fail("invalid_listener");
    if (typeof entry.host !== "string" || entry.host.length === 0 || entry.host.includes("%")) {
      fail("invalid_listener");
    }
    const expectedFamily = entry.family === "ipv4" ? 4 : 6;
    if (net.isIP(entry.host) !== expectedFamily) fail("invalid_listener");
    expectIntegerInRange(entry.port, 1, 65535, "invalid_listener");
    return { family: entry.family, host: entry.host, port: entry.port };
  });

  for (let left = 0; left < listeners.length; left += 1) {
    for (let right = left + 1; right < listeners.length; right += 1) {
      const a = listeners[left];
      const b = listeners[right];
      if (
        a.family === b.family &&
        a.port === b.port &&
        (a.host === b.host || isWildcard(a.host, a.family) || isWildcard(b.host, b.family))
      ) {
        fail("conflicting_listeners");
      }
    }
  }

  return listeners;
}

function parseHealth(value) {
  expectExactObject(value, HEALTH_KEYS, "invalid_health");
  if (typeof value.host !== "string" || !HEALTH_HOSTS.has(value.host)) fail("invalid_health");
  expectIntegerInRange(value.port, 1, 65535, "invalid_health");
  return { host: value.host, port: value.port };
}

function parseAmplification(value) {
  expectExactObject(value, AMPLIFICATION_KEYS, "invalid_amplification");
  if (value.minRequestBytes !== 20) fail("invalid_amplification");
  expectIntegerInRange(value.maxRequestBytes, 20, 512, "invalid_amplification");
  expectIntegerInRange(value.maxResponseBytes, 44, 64, "invalid_amplification");
  if (
    typeof value.maxRatio !== "number" ||
    !Number.isFinite(value.maxRatio) ||
    value.maxRatio < 2.2 ||
    value.maxRatio > 2.5
  ) {
    fail("invalid_amplification");
  }
  if (value.echoRequestAttributes !== false) fail("invalid_amplification");
  expectIntegerInRange(value.maxAttributes, 0, 16, "invalid_amplification");
  return {
    minRequestBytes: 20,
    maxRequestBytes: value.maxRequestBytes,
    maxResponseBytes: value.maxResponseBytes,
    maxRatio: value.maxRatio,
    echoRequestAttributes: false,
    maxAttributes: value.maxAttributes,
  };
}

function parseLimits(value) {
  expectExactObject(value, LIMIT_KEYS, "invalid_limits");
  expectIntegerInRange(value.globalPacketsPerSecond, 1, 100_000, "invalid_limits");
  expectIntegerInRange(value.globalBurst, 1, 200_000, "invalid_limits");
  expectIntegerInRange(value.perSourcePacketsPerSecond, 1, 1_000, "invalid_limits");
  expectIntegerInRange(value.perSourceBurst, 1, 2_000, "invalid_limits");
  expectIntegerInRange(value.maxTrackedSources, 64, 16_384, "invalid_limits");
  expectIntegerInRange(value.sourceIdleTtlMs, 1_000, 300_000, "invalid_limits");
  return { ...value };
}

function parseLogging(value) {
  expectExactObject(value, LOGGING_KEYS, "invalid_logging");
  if (value.mode !== "aggregate-only" || !LOG_LEVELS.has(value.level)) {
    fail("invalid_logging");
  }
  return { mode: "aggregate-only", level: value.level };
}

export function parseStunConfig(input) {
  expectExactObject(input, TOP_LEVEL_KEYS, "invalid_root");
  if (input.schemaVersion !== 1) fail("unsupported_schema_version");
  if (input.role !== "stun-only") fail("invalid_role");
  return {
    schemaVersion: 1,
    role: "stun-only",
    features: parseFeatures(input.features),
    listeners: parseListeners(input.listeners),
    health: parseHealth(input.health),
    amplification: parseAmplification(input.amplification),
    limits: parseLimits(input.limits),
    logging: parseLogging(input.logging),
  };
}

function mapFileError(error) {
  if (error instanceof StunConfigError) return error;
  if (error && typeof error === "object" && error.code === "ELOOP") {
    return new StunConfigError("config_symlink_rejected");
  }
  return new StunConfigError("config_unreadable");
}

export function loadStunConfig(filePath = process.env[STUN_CONFIG_ENV]) {
  if (typeof filePath !== "string" || filePath.length === 0 || !path.isAbsolute(filePath)) {
    fail("absolute_config_path_required");
  }

  let descriptor;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    descriptor = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) fail("config_not_regular_file");
    if (stat.size < 1 || stat.size > MAX_CONFIG_BYTES) fail("config_size_invalid");
    if (process.platform !== "win32" && (stat.mode & 0o022) !== 0) {
      fail("config_writable_by_group_or_other");
    }
    const bytes = Buffer.alloc(stat.size);
    let bytesRead = 0;
    while (bytesRead < stat.size) {
      const count = fs.readSync(
        descriptor,
        bytes,
        bytesRead,
        stat.size - bytesRead,
        bytesRead,
      );
      if (count === 0) break;
      bytesRead += count;
    }
    const content = bytes.subarray(0, bytesRead).toString("utf8");
    if (content.charCodeAt(0) === 0xfeff) fail("config_bom_rejected");

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      fail("config_json_invalid");
    }
    return parseStunConfig(parsed);
  } catch (error) {
    throw mapFileError(error);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

export function summarizeConfig(config) {
  return {
    role: config.role,
    schemaVersion: config.schemaVersion,
    udpListeners: config.listeners.length,
    families: [...new Set(config.listeners.map((listener) => listener.family))].sort(),
    healthLoopback: true,
    features: { ...config.features },
    limits: { ...config.limits },
    amplification: { ...config.amplification },
    logging: { ...config.logging },
  };
}
