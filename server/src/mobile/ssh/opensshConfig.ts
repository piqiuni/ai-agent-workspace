import path from "node:path";

import {
  SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT,
  SSH_DIRECT_LOOPBACK_HOST,
  SSH_DIRECT_MOBILE_PROTOCOL_PORT,
} from "./types.js";

const ACCOUNT_PATTERN = /^sovrel-mobile-[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/;
const PUBLIC_KEY_PATTERN = /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384)|ssh-rsa) [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/;

export interface WindowsOpenSshConfigInput {
  readonly accountName: string;
  readonly sshPort: number;
  readonly hostKeyPath: string;
  readonly authorizedKeysPath: string;
  readonly denyCommandPath: string;
  readonly pidFile: string;
  readonly mobileProtocolPort?: number;
  readonly gatewayHttpPort: number;
}

export function validateRestrictedSshAccount(value: unknown): string {
  if (typeof value !== "string" || !ACCOUNT_PATTERN.test(value) || value.length > 48) {
    throw new Error("restricted_ssh_account_required");
  }
  return value;
}

export function validateMobileProtocolPort(
  value: unknown,
  sshPort = 22,
  gatewayHttpPort: number = SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT,
): number {
  if (
    !Number.isSafeInteger(gatewayHttpPort) ||
    gatewayHttpPort < 1 ||
    gatewayHttpPort > 65_535
  ) {
    throw new Error("gateway_http_port_invalid");
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1024 ||
    value > 65_535 ||
    value === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT ||
    value === sshPort ||
    value === gatewayHttpPort
  ) {
    throw new Error("mobile_protocol_port_invalid");
  }
  return value;
}

export function renderRestrictedAuthorizedKey(
  publicKey: string,
  mobileProtocolPort: number = SSH_DIRECT_MOBILE_PROTOCOL_PORT,
  gatewayHttpPort: number = SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT,
): string {
  if (
    typeof publicKey !== "string" ||
    publicKey.length > 4_096 ||
    /[\u0000-\u001f\u007f]/.test(publicKey) ||
    !PUBLIC_KEY_PATTERN.test(publicKey)
  ) {
    throw new Error("ssh_public_key_invalid");
  }
  const port = validateMobileProtocolPort(mobileProtocolPort, 22, gatewayHttpPort);
  return `restrict,port-forwarding,permitopen="${SSH_DIRECT_LOOPBACK_HOST}:${port}" ${publicKey}`;
}

export function renderWindowsOpenSshConfig(input: WindowsOpenSshConfigInput): string {
  const account = validateRestrictedSshAccount(input.accountName);
  if (
    !Number.isSafeInteger(input.sshPort) ||
    input.sshPort < 1024 ||
    input.sshPort > 65_535 ||
    input.sshPort === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT ||
    input.sshPort === SSH_DIRECT_MOBILE_PROTOCOL_PORT ||
    input.sshPort === input.gatewayHttpPort
  ) {
    throw new Error("isolated_sshd_port_invalid");
  }
  const mobileProtocolPort = validateMobileProtocolPort(
    input.mobileProtocolPort ?? SSH_DIRECT_MOBILE_PROTOCOL_PORT,
    input.sshPort,
    input.gatewayHttpPort,
  );
  const quoted = (value: string): string => {
    if (
      !isWindowsAbsolutePath(value) ||
      value.length > 220 ||
      /[\u0000-\u001f"]/.test(value)
    ) {
      throw new Error("openssh_path_invalid");
    }
    return value.replace(/\\/g, "/");
  };
  return [
    "# Isolated temporary Windows OpenSSH configuration; never copy to ProgramData.",
    `Port ${input.sshPort}`,
    `ListenAddress ${SSH_DIRECT_LOOPBACK_HOST}`,
    "AddressFamily inet",
    `PidFile "${quoted(input.pidFile)}"`,
    `HostKey "${quoted(input.hostKeyPath)}"`,
    `AuthorizedKeysFile "${quoted(input.authorizedKeysPath)}"`,
    "AuthorizedKeysCommand none",
    `AllowUsers ${account}`,
    "AuthenticationMethods publickey",
    "PubkeyAuthentication yes",
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "PermitEmptyPasswords no",
    "PermitRootLogin no",
    "StrictModes yes",
    "UseDNS no",
    "LoginGraceTime 15",
    "MaxAuthTries 2",
    "MaxSessions 1",
    "AllowTcpForwarding local",
    "AllowStreamLocalForwarding no",
    "AllowAgentForwarding no",
    "X11Forwarding no",
    "GatewayPorts no",
    `PermitOpen ${SSH_DIRECT_LOOPBACK_HOST}:${mobileProtocolPort}`,
    "PermitTTY no",
    "PermitTunnel no",
    "PermitUserEnvironment no",
    `Match User ${account}`,
    `    ForceCommand "${quoted(input.denyCommandPath)}"`,
    "",
  ].join("\n");
}

export function renderDenyCommand(): string {
  return [
    "@echo off",
    "rem This is the only command the isolated SSH account may attempt to start.",
    "exit /b 1",
    "",
  ].join("\r\n");
}

function isWindowsAbsolutePath(value: string): boolean {
  return (
    /^(?:[A-Za-z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+)/.test(value) &&
    path.win32.isAbsolute(value)
  );
}
