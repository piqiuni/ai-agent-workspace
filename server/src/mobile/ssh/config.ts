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

function parseInteger(value: string, code: string): number {
  if (!/^[0-9]{1,5}$/.test(value)) throw new Error(code);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(code);
  return parsed;
}
