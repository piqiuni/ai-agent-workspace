import type { HostConfig } from "../db.js";

export function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function sshOptions(config: HostConfig, connectTimeoutSeconds = 15): string[] {
  const args = ["-T", "-o", "BatchMode=yes", "-o", `ConnectTimeout=${connectTimeoutSeconds}`];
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

export function sshArgs(config: HostConfig, connectTimeoutSeconds = 15): string[] {
  const args = sshOptions(config, connectTimeoutSeconds);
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
