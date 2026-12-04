import type { HostConfig, HostRow } from "../../db.js";
import { env } from "../../env.js";
import {
  ACP_PROVIDER_ID,
  type AcpProviderDefinition,
} from "./types.js";

/**
 * Declarative ACP launch registry. Only `agy` is enabled for session creation;
 * other entries are reserved for a later verified adapter and are never
 * auto-probed or silently selected.
 */
export const ACP_PROVIDER_REGISTRY: AcpProviderDefinition[] = [
  {
    id: "agy",
    label: "AGY",
    command: "agy",
    args: ["acp"],
    envNames: ["CODEX_HUB_AGY_BIN"],
    argsEnvName: "CODEX_HUB_AGY_ACP_ARGS",
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    command: "gemini",
    args: ["--acp"],
    envNames: ["CODEX_HUB_GEMINI_BIN"],
    argsEnvName: "CODEX_HUB_GEMINI_ACP_ARGS",
  },
  {
    id: "opencode",
    label: "OpenCode",
    command: "opencode",
    args: ["acp"],
    envNames: ["CODEX_HUB_OPENCODE_BIN"],
    argsEnvName: "CODEX_HUB_OPENCODE_ACP_ARGS",
  },
  {
    id: "cursor-agent",
    label: "Cursor CLI",
    command: "cursor-agent",
    args: ["acp"],
    envNames: ["CODEX_HUB_CURSOR_AGENT_BIN"],
    argsEnvName: "CODEX_HUB_CURSOR_AGENT_ACP_ARGS",
  },
  {
    id: "copilot",
    label: "GitHub Copilot",
    command: "copilot",
    args: ["--acp"],
    envNames: ["CODEX_HUB_COPILOT_BIN"],
    argsEnvName: "CODEX_HUB_COPILOT_ACP_ARGS",
  },
  {
    id: "claude-agent-acp",
    label: "Claude Agent ACP",
    command: "claude-agent-acp",
    args: [],
    envNames: ["CODEX_HUB_CLAUDE_AGENT_ACP_BIN"],
    argsEnvName: "CODEX_HUB_CLAUDE_AGENT_ACP_ARGS",
  },
];

function definition(providerId: string): AcpProviderDefinition | null {
  return ACP_PROVIDER_REGISTRY.find((entry) => entry.id === providerId) ?? null;
}

export function hostConfigSupportsAcp(
  config: HostConfig,
  providerId = ACP_PROVIDER_ID,
): boolean {
  if (config.enabled === false) return false;
  if (config.kind !== "local" && config.kind !== "ssh") return false;
  const registered = definition(providerId);
  if (!registered) return false;
  if (providerId !== ACP_PROVIDER_ID) return false;
  return true;
}

export function hostSupportsAcp(host: HostRow, providerId = ACP_PROVIDER_ID): boolean {
  return hostConfigSupportsAcp(host.config, providerId);
}

export function acpLaunchForHost(
  host: HostRow,
  providerId = ACP_PROVIDER_ID,
): { command: string; args: string[] } | null {
  const registered = definition(providerId);
  if (!registered || !hostSupportsAcp(host, providerId)) return null;
  if (providerId === ACP_PROVIDER_ID) {
    const configured = String(
      host.config.kind === "local"
        ? host.config.agyBin || env.agyBin || ""
        : host.config.agyBin || "",
    ).trim();
    return {
      command: configured || registered.command,
      args: configuredAcpArgs(registered),
    };
  }
  return { command: registered.command, args: configuredAcpArgs(registered) };
}

function configuredAcpArgs(registered: AcpProviderDefinition): string[] {
  const raw = process.env[registered.argsEnvName];
  if (!raw) return registered.args;
  try {
    const value = JSON.parse(raw);
    if (
      Array.isArray(value) &&
      value.length <= 16 &&
      value.every((entry) => typeof entry === "string" && entry.length <= 2_048)
    ) {
      return value;
    }
  } catch {
    /* invalid override falls back to the documented argv */
  }
  return registered.args;
}
