import {
  PROVIDER_CAPABILITIES,
  type CapabilitySupport,
  type ProviderCapability,
  type ProviderCapabilityDescriptor,
  type ProviderId,
} from "./contracts.js";
import type { HostConfig } from "./db.js";

function capabilities(
  values: Partial<Record<ProviderCapability, CapabilitySupport>>,
): Record<ProviderCapability, CapabilitySupport> {
  return Object.fromEntries(
    PROVIDER_CAPABILITIES.map((capability) => [capability, values[capability] ?? "unsupported"]),
  ) as Record<ProviderCapability, CapabilitySupport>;
}

function available(host: HostConfig, provider: ProviderId): boolean {
  if (host.enabled === false) return false;
  if (Array.isArray(host.providers) && !host.providers.includes(provider)) return false;
  if (provider === "agy") return host.kind === "agent";
  if (provider === "claude-code") return host.kind === "local" || host.kind === "ssh";
  return host.kind !== "agent" || !Array.isArray(host.providers) || host.providers.includes("codex");
}

export function providerCapabilityDescriptor(
  host: HostConfig,
  provider: ProviderId,
): ProviderCapabilityDescriptor {
  if (!available(host, provider)) {
    return {
      provider,
      availability: "unsupported",
      version: null,
      capabilities: capabilities({}),
    };
  }

  if (provider === "codex") {
    return {
      provider,
      availability: "available",
      version: null,
      capabilities: capabilities({
        discover: "supported",
        read: "supported",
        stream: "supported",
        send: "supported",
        interrupt: "supported",
        approval: "supported",
        fork: "supported",
        slash: "unsupported",
        mention: "unsupported",
      }),
    };
  }

  if (provider === "agy") {
    return {
      provider,
      availability: "available",
      version: null,
      capabilities: capabilities({
        discover: "supported",
        read: "supported",
        stream: "supported",
        send: "supported",
        interrupt: "supported",
        approval: "unknown",
        fork: "unsupported",
        slash: "unknown",
        mention: "unknown",
      }),
    };
  }

  return {
    provider,
    availability: "available",
    version: null,
    capabilities: capabilities({
      discover: "supported",
      read: "supported",
      stream: "unsupported",
      send: "unsupported",
      interrupt: "unsupported",
      approval: "unsupported",
      fork: "unsupported",
      slash: "unsupported",
      mention: "unsupported",
    }),
  };
}

export function providerCapabilityDescriptors(
  host: HostConfig,
): ProviderCapabilityDescriptor[] {
  return (["codex", "agy", "claude-code"] as const).map((provider) =>
    providerCapabilityDescriptor(host, provider),
  );
}
