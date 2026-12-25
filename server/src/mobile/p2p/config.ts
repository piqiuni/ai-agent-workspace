import fs from "node:fs";
import path from "node:path";

import { parseJsonStripBom } from "../../jsonBom.js";
import { validateGatewayP2pStunServers } from "./ice.js";
import type {
  GatewayP2pProductionPolicy,
  GatewayP2pRuntimeConfiguration,
  GatewayP2pStunServer,
} from "./types.js";

export const GATEWAY_P2P_ENABLED_ENV = "SOVREL_MOBILE_P2P";
export const GATEWAY_P2P_POLICY_FILE_ENV = "SOVREL_MOBILE_P2P_POLICY_FILE";
const MAX_POLICY_FILE_BYTES = 64 * 1024;
const MAX_LEASE_MS = 60_000;
const MIN_LEASE_MS = 1_000;
const MAX_SESSION_MS = 8 * 60 * 60 * 1_000;

export function loadGatewayP2pRuntimeConfiguration(
  env: NodeJS.ProcessEnv = process.env,
): GatewayP2pRuntimeConfiguration | undefined {
  const enabled = env[GATEWAY_P2P_ENABLED_ENV];
  if (enabled === undefined || enabled === "" || enabled === "0") return undefined;
  if (enabled !== "1") throw new Error("gateway_p2p_flag_invalid");
  const rawPath = env[GATEWAY_P2P_POLICY_FILE_ENV];
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    throw new Error("gateway_p2p_policy_required");
  }
  const filePath = path.resolve(rawPath.trim());
  const text = readPolicyFile(filePath);
  return loadGatewayP2pRuntimeConfigurationFromText(text);
}

export function loadGatewayP2pRuntimeConfigurationFromText(
  text: string,
): GatewayP2pRuntimeConfiguration {
  let input: unknown;
  try {
    input = parseJsonStripBom(text);
  } catch {
    throw new Error("gateway_p2p_policy_invalid");
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("gateway_p2p_policy_invalid");
  }
  const record = input as Record<string, unknown>;
  const allowed = new Set([
    "v",
    "p2pPolicyRevision",
    "killGeneration",
    "leaseDurationMs",
    "maxSessionDurationMs",
    "stunServers",
    "stunAllowedHosts",
  ]);
  if (Object.keys(record).some((key) => !allowed.has(key)) || record.v !== 1) {
    throw new Error("gateway_p2p_policy_invalid");
  }
  const p2pPolicyRevision = requireSafeInteger(record, "p2pPolicyRevision", 1);
  const killGeneration = requireSafeInteger(record, "killGeneration", 0);
  const leaseDurationMs =
    record.leaseDurationMs === undefined
      ? MAX_LEASE_MS
      : requireSafeInteger(record, "leaseDurationMs", MIN_LEASE_MS);
  if (leaseDurationMs > MAX_LEASE_MS) {
    throw new Error("gateway_p2p_policy_invalid");
  }
  const maxSessionDurationMs =
    record.maxSessionDurationMs === undefined
      ? MAX_SESSION_MS
      : requireSafeInteger(record, "maxSessionDurationMs", leaseDurationMs);
  if (maxSessionDurationMs > MAX_SESSION_MS) {
    throw new Error("gateway_p2p_policy_invalid");
  }
  const policy: GatewayP2pProductionPolicy = Object.freeze({
    p2pPolicyRevision,
    killGeneration,
    leaseDurationMs,
    maxSessionDurationMs,
  });
  const stun = parseOptionalStun(record.stunServers, record.stunAllowedHosts);
  return Object.freeze({
    enabled: true,
    productionPolicy: policy,
    ...(stun.stunServers === undefined ? {} : { stunServers: stun.stunServers }),
    ...(stun.stunAllowedHosts === undefined
      ? {}
      : { stunAllowedHosts: stun.stunAllowedHosts }),
  });
}

function parseOptionalStun(
  rawServers: unknown,
  rawAllowedHosts: unknown,
): {
  readonly stunServers?: readonly GatewayP2pStunServer[];
  readonly stunAllowedHosts?: readonly string[];
} {
  if (rawServers === undefined && rawAllowedHosts === undefined) return {};
  if (!Array.isArray(rawServers) || !Array.isArray(rawAllowedHosts)) {
    throw new Error("gateway_p2p_policy_invalid");
  }
  if (
    rawAllowedHosts.length > 16 ||
    rawAllowedHosts.some((host) => typeof host !== "string")
  ) {
    throw new Error("gateway_p2p_policy_invalid");
  }
  const allowedHosts = rawAllowedHosts.map((host) => String(host));
  let servers: readonly GatewayP2pStunServer[];
  try {
    servers = validateGatewayP2pStunServers(
      rawServers as readonly GatewayP2pStunServer[],
      allowedHosts,
    );
  } catch {
    throw new Error("gateway_p2p_policy_invalid");
  }
  return {
    stunServers: servers,
    stunAllowedHosts: Object.freeze([...allowedHosts]),
  };
}

function requireSafeInteger(
  record: Record<string, unknown>,
  key: string,
  minimum: number,
): number {
  const value = record[key];
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum
  ) {
    throw new Error("gateway_p2p_policy_invalid");
  }
  return value;
}

function readPolicyFile(filePath: string): string {
  let pathStat: fs.Stats;
  try {
    pathStat = fs.lstatSync(filePath);
  } catch {
    throw new Error("gateway_p2p_policy_unreadable");
  }
  if (
    !pathStat.isFile() ||
    pathStat.isSymbolicLink() ||
    pathStat.size > MAX_POLICY_FILE_BYTES
  ) {
    throw new Error("gateway_p2p_policy_invalid");
  }
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
    const opened = fs.fstatSync(descriptor);
    if (
      !opened.isFile() ||
      opened.dev !== pathStat.dev ||
      opened.ino !== pathStat.ino ||
      opened.size !== pathStat.size ||
      opened.size > MAX_POLICY_FILE_BYTES
    ) {
      throw new Error("gateway_p2p_policy_invalid");
    }
    const raw = fs.readFileSync(descriptor);
    if (raw.byteLength > MAX_POLICY_FILE_BYTES) {
      throw new Error("gateway_p2p_policy_invalid");
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      throw new Error("gateway_p2p_policy_invalid");
    }
  } catch (error) {
    if (error instanceof Error && error.message === "gateway_p2p_policy_invalid") {
      throw error;
    }
    throw new Error("gateway_p2p_policy_unreadable");
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}
