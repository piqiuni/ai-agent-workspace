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
import { latestProviderProbe } from "./provider-probe.js";
import { enabledHostProviders, hostProviderEnabled } from "./hostProviderEnablement.js";
import { env } from "./env.js";
import { parseCodexVersion, resolveGatewayCodexBinary } from "./codexTerminalPrereq.js";
import { acpSessionFor, hostConfigSupportsAcp } from "./providers/acp.js";
import { getUserClaudeResumeMode } from "./db.js";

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
  if (!hostProviderEnabled(host, provider)) return false;
  if (provider === "agy") {
    return host.kind === "agent" || hostConfigSupportsAcp(host);
  }
  if (provider === "claude-code") return host.kind === "local" || host.kind === "ssh";
  return true;
}

function adapterDescriptor(
  host: HostConfig,
  provider: ProviderId,
  claudeStructured = false,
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
    // The SSH terminal is the Gateway's own Codex TUI attached to the managed
    // remote app-server. It is only real when the managed transport is opted in
    // and the Gateway can actually resolve its CLI.
    const codexSshTerminal =
      host.kind === "ssh" &&
      host.codexSshTransport === "managed-websocket" &&
      Boolean(resolveGatewayCodexBinary(env.codexBin));
    const nativeCodexTerminal = host.kind === "local" || codexSshTerminal;
    return {
      provider,
      availability: "available",
      version: null,
      adapterMode: "native-structured",
      capabilities: capabilities({
        discover: "supported",
        read: "supported",
        stream: "supported",
        send: "supported",
        interrupt: "supported",
        imageInput: "supported",
        approval: "supported",
        fork: "supported",
        slash: "unsupported",
        mention: "supported",
      }),
      // The Composer sends structured prompts, and app-server turn/start does
      // not parse TUI slash commands or file mentions. codexTerminal.ts can own
      // both in a Gateway-local ConPTY, or in a Gateway TUI attached to the
      // managed SSH app-server. WS/Agent/proxy Hosts cannot claim that channel.
      nativeInput: nativeInput(
        nativeCodexTerminal
          ? { slash: "native-pty", mention: "native-pty" }
          : { slash: "unsupported", mention: "unsupported" },
      ),
      probe: null,
    };
  }

  if (provider === "agy") {
    const acp = host.kind === "local" || host.kind === "ssh";
    const agentNative = host.kind === "agent";
    return {
      provider,
      availability: "available",
      version: null,
      adapterMode: acp ? "acp" : "native-structured",
      capabilities: capabilities({
        discover: "supported",
        read: "supported",
        stream: "supported",
        send: acp || agentNative ? "supported" : "unsupported",
        interrupt: acp || agentNative ? "supported" : "unsupported",
        imageInput: acp ? "supported" : "unsupported",
        approval: acp ? "supported" : "unknown",
        fork: "unsupported",
        slash: acp ? "supported" : "unknown",
        mention: acp || agentNative ? "supported" : "unknown",
      }),
      // ACP advertises slash commands and runs them as prompt text. Native AGY
      // stream-json still has no proven slash or mention parser.
      nativeInput: nativeInput(
        acp
          ? { slash: "native-transcript", mention: "unsupported" }
          : { slash: "unknown", mention: "unknown" },
      ),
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
    adapterMode: claudeStructured ? "native-structured" : "pty-opaque",
    capabilities: capabilities({
      discover: "supported",
      read: "supported",
      send: claudeStructured ? "supported" : "unsupported",
      interrupt: claudeStructured ? "supported" : "unsupported",
      imageInput: claudeStructured ? "supported" : "unsupported",
      mention: claudeStructured ? "supported" : "unsupported",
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
  return parseCodexVersion(userAgent);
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

export function providerCapabilityDescriptor(
  host: HostRow,
  provider: ProviderId,
  options: { sessionId?: string | null } = {},
): ProviderCapabilityDescriptor {
  const descriptor = adapterDescriptor(
    host.config,
    provider,
    provider === "claude-code" &&
      host.config.kind === "local" &&
      getUserClaudeResumeMode(host.userId) === "turn-resume",
  );
  if (
    provider === "agy" &&
    descriptor.availability === "available" &&
    (host.config.kind === "local" || host.config.kind === "ssh") &&
    options.sessionId?.trim()
  ) {
    const acp = acpSessionFor(host.userId, host.id, options.sessionId.trim());
    if (acp) {
      const image = acp.promptCapabilities?.image;
      descriptor.capabilities.imageInput =
        image === true ? "supported" : image === false ? "unsupported" : "unknown";
    } else {
      // Unloaded local/SSH AGY sessions hydrate via ACP session/load on demand.
      descriptor.capabilities.imageInput = "supported";
      if (host.config.kind === "ssh") {
        // Interrupt still requires an active in-memory SSH ACP session.
        descriptor.capabilities.interrupt = "unsupported";
      }
    }
  }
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
    probe: latestProviderProbe(host.userId, host.id, provider),
  };
}

export function providerCapabilityDescriptors(
  host: HostRow,
  options: { sessionId?: string | null } = {},
): ProviderCapabilityDescriptor[] {
  return enabledHostProviders(host.config).map((provider) =>
    providerCapabilityDescriptor(host, provider, options),
  );
}
