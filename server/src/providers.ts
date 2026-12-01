import {
  PROVIDER_CAPABILITIES,
  PROVIDER_IDS,
  type CapabilitySupport,
  type NativeInputChannels,
  type ProviderCapability,
  type ProviderCapabilityDescriptor,
  type ProviderId,
  type ProviderRuntimeStatus,
} from "./contracts.js";
import type { HostConfig, HostRow } from "./db.js";
import { agentHasRecentHeartbeat, agentSessionFor } from "./agents.js";
import { observedConnectionFor } from "./hub.js";
import { cachedProviderProbe } from "./provider-probe.js";
import { env } from "./env.js";

function capabilities(
  values: Partial<Record<ProviderCapability, CapabilitySupport>>,
): Record<ProviderCapability, CapabilitySupport> {
  return Object.fromEntries(
    PROVIDER_CAPABILITIES.map((capability) => [capability, values[capability] ?? "unsupported"]),
  ) as Record<ProviderCapability, CapabilitySupport>;
}

function nativeInput(values: Partial<NativeInputChannels>): NativeInputChannels {
  return {
    slash: values.slash ?? "unknown",
    mention: values.mention ?? "unknown",
  };
}

function available(host: HostConfig, provider: ProviderId): boolean {
  if (host.enabled === false) return false;
  if (Array.isArray(host.providers) && !host.providers.includes(provider)) return false;
  if (provider === "agy") return host.kind === "agent";
  if (provider === "claude-code") return host.kind === "local" || host.kind === "ssh";
  return true;
}

function adapterDescriptor(
  host: HostConfig,
  provider: ProviderId,
): ProviderCapabilityDescriptor {
  if (!available(host, provider)) {
    return {
      provider,
      availability: "unsupported",
      version: null,
      capabilities: capabilities({}),
      probe: null,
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
      // The Composer sends structured prompts, and app-server turn/start does
      // not parse TUI slash commands or file mentions. Only a Gateway-local
      // Host can reach the native codex TUI in codexTerminal.ts, which owns
      // both (verified by scripts/codex-pty-smoke); SSH/WS/Agent Hosts cannot
      // claim that channel.
      nativeInput: nativeInput(
        host.kind === "local"
          ? { slash: "native-pty", mention: "native-pty" }
          : { slash: "unsupported", mention: "unsupported" },
      ),
      probe: null,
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
      // AGY stream-json accepts a user message as opaque text; no code here
      // proves whether the CLI parses `/` or `@` from it.
      nativeInput: nativeInput({ slash: "unknown", mention: "unknown" }),
      probe: null,
    };
  }

  // A local Host may use the Gateway env fallback, but an SSH Host must carry
  // its own remote executable path; the Gateway cannot execute env.claudeBin
  // on another machine.
  const claudeTerminal =
    (host.kind === "local" || host.kind === "ssh") &&
    Boolean(
      (host.claudeBin || (host.kind === "local" ? env.claudeBin : "") || "").trim(),
    );
  return {
    provider,
    availability: "available",
    version: null,
    capabilities: capabilities({
      discover: "supported",
      read: "supported",
      terminal:
        // Match the PTY launch precondition: a whitespace-only env value is
        // not a configured executable.
        claudeTerminal ? "supported" : "unsupported",
    }),
    // Claude Code owns `/`, `@` and approval prompts inside its own terminal.
    // A local ConPTY and an SSH `-tt` stream can both carry them; the
    // transcript reader alone remains read-only.
    nativeInput: nativeInput(
      claudeTerminal
        ? { slash: "native-pty", mention: "native-pty" }
        : { slash: "unsupported", mention: "unsupported" },
    ),
    probe: null,
  };
}

function codexVersion(userAgent: string | null | undefined): string | null {
  if (typeof userAgent !== "string") return null;
  const version = /^(?:codex(?: [a-z][a-z0-9_-]*)*|codex[-_][a-z0-9_-]+)[ /](\d+\.\d+\.\d+(?:[-+][a-z0-9.+-]+)?)(?=\s|$)/i;
  return version.exec(userAgent)?.[1] ?? null;
}

function observeRuntime(
  host: HostRow,
  provider: ProviderId,
): { runtimeStatus: ProviderRuntimeStatus; version: string | null } {
  if (host.config.kind === "agent") {
    const session = agentSessionFor(host.userId, host.id);
    if (!session || !agentHasRecentHeartbeat(session)) {
      return { runtimeStatus: "offline", version: null };
    }
    // The existing agent announces a Codex handshake, not an AGY handshake.
    if (provider !== "codex") return { runtimeStatus: "unknown", version: null };
    const info = session.hosts.get(host.config.agentAlias ?? "");
    if (info?.state === "online") {
      return { runtimeStatus: "online", version: codexVersion(info.version) };
    }
    return { runtimeStatus: info?.state === "offline" ? "offline" : "unknown", version: null };
  }
  if (provider === "codex") {
    const connection = observedConnectionFor(host.userId, host.id);
    if (connection) {
      const { status, serverVersion } = connection.state;
      if (status !== "online") return { runtimeStatus: status, version: null };
      return connection.connected
        ? { runtimeStatus: "online", version: codexVersion(serverVersion) }
        : { runtimeStatus: "offline", version: null };
    }
  }
  return { runtimeStatus: "unknown", version: null };
}

export function providerCapabilityDescriptor(host: HostRow, provider: ProviderId): ProviderCapabilityDescriptor {
  const descriptor = adapterDescriptor(host.config, provider);
  if (descriptor.availability === "available" && provider === "codex" && host.config.kind === "agent") {
    const session = agentSessionFor(host.userId, host.id);
    const info = session && agentHasRecentHeartbeat(session) ? session.hosts.get(host.config.agentAlias ?? "") : null;
    descriptor.capabilities.approval = info
      ? info.requestScope === "connection" ? "supported" : "unsupported"
      : "unknown";
  }
  return {
    ...descriptor,
    ...(descriptor.availability === "available"
      ? observeRuntime(host, provider)
      : { runtimeStatus: "unknown" }),
    probe: cachedProviderProbe(host.userId, host.id, provider),
  };
}

export function providerCapabilityDescriptors(host: HostRow): ProviderCapabilityDescriptor[] {
  return PROVIDER_IDS.map((provider) => providerCapabilityDescriptor(host, provider));
}
