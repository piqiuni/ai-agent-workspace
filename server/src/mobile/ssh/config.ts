import fs from "node:fs";
import path from "node:path";

import { parseJsonStripBom } from "../../jsonBom.js";
import {
  createSshDirectPolicy,
  assertVerifiedSshDirectPolicy,
} from "./policy.js";
import {
  SSH_DIRECT_AUTHORIZED_KEYS_FILE_ENV,
  validateAuthorizedKeysPath,
} from "./authorizedKeys.js";
import type { SshDirectPolicy, SshDirectPolicyInput } from "./types.js";
import {
  SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT,
  SSH_DIRECT_LOOPBACK_HOST,
  SSH_DIRECT_MAX_CONNECTIONS,
  SSH_DIRECT_MOBILE_PROTOCOL_PORT,
} from "./types.js";

export const SSH_DIRECT_LISTENER_ENV = "SOVREL_MOBILE_SSH_DIRECT";
export const SSH_DIRECT_LISTENER_PORT_ENV = "SOVREL_MOBILE_SSH_DIRECT_PORT";
export const SSH_DIRECT_LISTENER_MAX_CONNECTIONS_ENV =
  "SOVREL_MOBILE_SSH_DIRECT_MAX_CONNECTIONS";
export const SSH_DIRECT_POLICY_FILE_ENV = "SOVREL_MOBILE_SSH_DIRECT_POLICY_FILE";
const MAX_POLICY_FILE_BYTES = 64 * 1024;

export type SshDirectListenerConfig =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly host: typeof SSH_DIRECT_LOOPBACK_HOST;
      readonly port: number;
      readonly maxConnections: number;
    };

export function readSshDirectListenerConfig(
  env: NodeJS.ProcessEnv = process.env,
  gatewayHttpPort = Number(env.PORT ?? SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT),
): SshDirectListenerConfig {
  if (
    !Number.isSafeInteger(gatewayHttpPort) ||
    gatewayHttpPort < 1 ||
    gatewayHttpPort > 65_535
  ) {
    throw new Error("gateway_http_port_invalid");
  }
  const enabledValue = env[SSH_DIRECT_LISTENER_ENV];
  if (enabledValue === undefined || enabledValue === "" || enabledValue === "0") {
    return Object.freeze({ enabled: false });
  }
  if (enabledValue !== "1") throw new Error("mobile_ssh_direct_flag_invalid");
  const rawPort = env[SSH_DIRECT_LISTENER_PORT_ENV];
  const port =
    rawPort === undefined || rawPort === ""
      ? SSH_DIRECT_MOBILE_PROTOCOL_PORT
      : parseInteger(rawPort, "mobile_ssh_direct_port_invalid");
  if (
    port < 1024 ||
    port > 65_535 ||
    port === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT ||
    port === gatewayHttpPort
  ) {
    throw new Error("mobile_protocol_port_conflict");
  }
  const rawMax = env[SSH_DIRECT_LISTENER_MAX_CONNECTIONS_ENV];
  const maxConnections =
    rawMax === undefined || rawMax === ""
      ? SSH_DIRECT_MAX_CONNECTIONS
      : parseInteger(rawMax, "mobile_ssh_direct_max_connections_invalid");
  if (maxConnections < 1 || maxConnections > SSH_DIRECT_MAX_CONNECTIONS) {
    throw new Error("mobile_ssh_direct_max_connections_invalid");
  }
  return Object.freeze({
    enabled: true,
    host: SSH_DIRECT_LOOPBACK_HOST,
    port,
    maxConnections,
  });
}

export function loadSshDirectPolicyConfigFromText(
  text: string,
  options: {
    readonly gatewayHttpPort: number;
    readonly mobileProtocolPort: number;
    readonly now?: number;
  },
): SshDirectPolicy {
  let input: unknown;
  try {
    input = parseJsonStripBom(text);
  } catch {
    throw new Error("mobile_ssh_direct_policy_invalid");
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("mobile_ssh_direct_policy_invalid");
  }
  let policy: SshDirectPolicy;
  try {
    policy = createSshDirectPolicy(input as SshDirectPolicyInput, {
      gatewayHttpPort: options.gatewayHttpPort,
      now: options.now,
    });
  } catch (error) {
    throw new Error(
      `mobile_ssh_direct_policy_invalid:${error instanceof Error ? error.message : "invalid"}`,
      { cause: error },
    );
  }
  if (policy.descriptor.mobileProtocolPort !== options.mobileProtocolPort) {
    throw new Error("mobile_ssh_direct_policy_port_mismatch");
  }
  try {
    assertVerifiedSshDirectPolicy(policy, {
      gatewayHttpPort: options.gatewayHttpPort,
      mobileProtocolPort: options.mobileProtocolPort,
    });
  } catch (error) {
    throw new Error(
      `mobile_ssh_direct_policy_invalid:${error instanceof Error ? error.message : "invalid"}`,
      { cause: error },
    );
  }
  return policy;
}

export function loadSshDirectPolicyConfig(
  env: NodeJS.ProcessEnv,
  options: {
    readonly gatewayHttpPort: number;
    readonly mobileProtocolPort: number;
    readonly now?: number;
  },
): SshDirectPolicy {
  const rawPath = env[SSH_DIRECT_POLICY_FILE_ENV];
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    throw new Error("mobile_ssh_direct_policy_required");
  }
  const filePath = path.resolve(rawPath.trim());
  let pathStat: fs.Stats;
  try {
    pathStat = fs.lstatSync(filePath);
  } catch {
    throw new Error("mobile_ssh_direct_policy_unreadable");
  }
  if (
    !pathStat.isFile() ||
    pathStat.isSymbolicLink() ||
    pathStat.size > MAX_POLICY_FILE_BYTES
  ) {
    throw new Error("mobile_ssh_direct_policy_invalid");
  }
  let text: string;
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
      throw new Error("mobile_ssh_direct_policy_invalid");
    }
    const raw = fs.readFileSync(descriptor);
    if (raw.byteLength > MAX_POLICY_FILE_BYTES) {
      throw new Error("mobile_ssh_direct_policy_invalid");
    }
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      throw new Error("mobile_ssh_direct_policy_invalid");
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "mobile_ssh_direct_policy_invalid"
    ) {
      throw error;
    }
    throw new Error("mobile_ssh_direct_policy_unreadable");
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
  return loadSshDirectPolicyConfigFromText(text, options);
}

export function loadSshDirectAuthorizedKeysPath(env: NodeJS.ProcessEnv = process.env): string {
  const rawPath = env[SSH_DIRECT_AUTHORIZED_KEYS_FILE_ENV];
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    throw new Error("mobile_ssh_direct_authorized_keys_file_required");
  }
  return validateAuthorizedKeysPath(rawPath.trim());
}

function parseInteger(value: string, code: string): number {
  if (!/^[0-9]{1,5}$/.test(value)) throw new Error(code);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(code);
  return parsed;
}
