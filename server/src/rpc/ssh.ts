import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { HostConfig } from "../db.js";

// Same 15s/3 convention as the agent's Hub relay: a dead link is detected
// after roughly 45s instead of leaving a forwarded browser socket hanging.
const SSH_SERVER_ALIVE_INTERVAL_SECONDS = 15;
const SSH_SERVER_ALIVE_COUNT_MAX = 3;

export function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface SshArgumentOptions {
  /**
   * Allocate a remote pseudo-terminal. `false` keeps the existing batch
   * `-T` behavior; `true` swaps it for `-tt` so an interactive remote CLI
   * receives a real PTY instead of a pipe.
   */
  allocateTty?: boolean;
  /**
   * Enable OpenSSH ControlMaster multiplexing on POSIX hosts to reuse TCP/TLS
   * handshakes across periodic telemetry probes. Ignored on Windows OpenSSH.
   */
  controlMaster?: boolean;
}

function controlSocketPath(config: HostConfig): string {
  const key = crypto
    .createHash("sha256")
    .update(`${config.sshTarget ?? ""}:${config.sshPort ?? ""}:${config.sshKeyPath ?? ""}`)
    .digest("hex")
    .slice(0, 16);
  return path.join(os.tmpdir(), `sovrel-ssh-${key}.sock`);
}

export function sshOptions(
  config: HostConfig,
  connectTimeoutSeconds = 15,
  options: SshArgumentOptions = {},
): string[] {
  const args = [
    options.allocateTty ? "-tt" : "-T",
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${connectTimeoutSeconds}`,
    "-o", `ServerAliveInterval=${SSH_SERVER_ALIVE_INTERVAL_SECONDS}`,
    "-o", `ServerAliveCountMax=${SSH_SERVER_ALIVE_COUNT_MAX}`,
  ];
  if (options.controlMaster && process.platform !== "win32") {
    args.push(
      "-o", "ControlMaster=auto",
      "-o", "ControlPersist=60",
      "-o", `ControlPath=${controlSocketPath(config)}`,
    );
  }
  if (config.sshKeyPath) args.push("-i", config.sshKeyPath, "-o", "IdentitiesOnly=yes");
  if (config.sshKnownHostsPath) {
    args.push(
      "-o", "StrictHostKeyChecking=yes",
      "-o", `UserKnownHostsFile=${config.sshKnownHostsPath}`,
    );
  }
  if (config.sshPort) args.push("-p", String(config.sshPort));
  return args;
}

export function sshArgs(
  config: HostConfig,
  connectTimeoutSeconds = 15,
  options: SshArgumentOptions = {},
): string[] {
  const args = sshOptions(config, connectTimeoutSeconds, options);
  const target = String(config.sshTarget || "").trim();
  if (!target) throw new Error("sshTarget is required for an ssh host");
  args.push("--", target);
  return args;
}

export function remoteCommand(config: HostConfig, command: string[]): string {
  const parts = command.map(quote);
  if (config.codexHome) parts.unshift(`CODEX_HOME=${quote(config.codexHome)}`);
  return parts.join(" ");
}
