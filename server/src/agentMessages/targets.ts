import { agentHostState } from "../agents.js";
import {
  PROVIDER_IDS,
  parseConversationIdentityKey,
  type ProviderId,
} from "../contracts.js";
import {
  getAgentMessageGeneration,
  getHost,
  issueAgentMessageGeneration,
  listHosts,
  listWorkspaces,
  type HostRow,
} from "../db.js";
import { listManagedCodexThreadIds } from "../codexInput.js";
import { connectionFor } from "../hub.js";
import { isHostDisabled } from "../hostDisabled.js";
import {
  enabledHostProviders,
  hostProviderEnabled,
} from "../hostProviderEnablement.js";
import { discoverIndexedSessions } from "../sessionIndex.js";
import { redactSensitiveText } from "../sessions/redaction.js";
import { mapThread } from "../sessions.js";
import { stateOf } from "../routes/conversationIndexState.js";
import type { HostConnection } from "../rpc/host-connection.js";
import {
  AGENT_MESSAGE_CHANNEL,
  AGENT_CONTEXT_MENTION_CHANNEL,
  AgentMessageError,
  type AgentMessageTargetCandidate,
  type AgentMessageTargetIdentity,
  type AgentMessageTargetsResponse,
  type ResolvedAgentMessageTarget,
} from "./contracts.js";

const TARGET_LIMIT = 100;
const ID_LIMIT = 500;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const LIVE_MESSAGE_PROVIDERS = new Set<ProviderId>(["codex"]);
const SUPPLEMENTAL_TARGET_LIMIT = 32;

export interface RawAgentMessageTarget {
  userId?: string;
  hostId: string;
  providerId: ProviderId;
  providerInstanceId: string;
  sessionId: string;
  agentGeneration: string;
}

function boundedIdentity(value: unknown, label: string): string {
  const text = String(value ?? "").trim();
  if (!text || text.length > ID_LIMIT || CONTROL_CHARS.test(text)) {
    throw new AgentMessageError(400, "validation_failed", `${label} is invalid`);
  }
  return text;
}

export function normalizeProviderInstanceId(value: unknown): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "default";
  return boundedIdentity(trimmed, "providerInstanceId");
}

export function normalizeAgentMessageTarget(
  raw: unknown,
): RawAgentMessageTarget {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AgentMessageError(400, "validation_failed", "target is required");
  }
  const value = raw as Record<string, unknown>;
  const allowed = new Set([
    "hostId",
    "userId",
    "providerId",
    "providerInstanceId",
    "sessionId",
    "agentGeneration",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new AgentMessageError(
      400,
      "validation_failed",
      "target contains unsupported fields",
    );
  }
  const providerId = String(value.providerId ?? "").trim() as ProviderId;
  if (!PROVIDER_IDS.includes(providerId)) {
    throw new AgentMessageError(400, "validation_failed", "providerId is invalid");
  }
  return {
    ...(value.userId === undefined
      ? {}
      : { userId: boundedIdentity(value.userId, "userId") }),
    hostId: boundedIdentity(value.hostId, "hostId"),
    providerId,
    providerInstanceId: normalizeProviderInstanceId(value.providerInstanceId),
    sessionId: boundedIdentity(value.sessionId, "sessionId"),
    agentGeneration: boundedIdentity(value.agentGeneration, "agentGeneration"),
  };
}

function targetHost(userId: string, hostId: string): HostRow {
  const host = getHost(userId, hostId);
  if (!host) throw new AgentMessageError(404, "not_found", "target Host was not found");
  if (isHostDisabled(host.config)) {
    throw new AgentMessageError(409, "host_disabled", "target Host is disabled");
  }
  return host;
}

function assertProviderEnabled(host: HostRow, providerId: ProviderId): void {
  if (!hostProviderEnabled(host.config, providerId)) {
    throw new AgentMessageError(
      409,
      "provider_disabled",
      `${providerId} is disabled for the target Host`,
    );
  }
}

function instanceFromIdentity(identityKey: string): string | null {
  return parseConversationIdentityKey(identityKey)?.providerInstanceId ?? null;
}

function candidateFor(
  host: HostRow,
  session: {
    id: string;
    title: string;
    status: string;
    provider: ProviderId;
    identityKey: string;
  },
  userId: string,
): AgentMessageTargetCandidate | null {
  const providerInstanceId = instanceFromIdentity(session.identityKey);
  if (!providerInstanceId) return null;
  const generation = issueAgentMessageGeneration({
    userId,
    hostId: host.id,
    providerId: session.provider,
    providerInstanceId,
    sessionId: session.id,
    hostUpdatedAt: host.updatedAt,
  }).row;
  return {
    identity: {
      userId,
      hostId: host.id,
      providerId: session.provider,
      providerInstanceId,
      sessionId: session.id,
      agentGeneration: generation.id,
    },
    title: redactSensitiveText(session.title, 160) || "Untitled session",
    status: redactSensitiveText(session.status, 40) || "unknown",
    hostName: redactSensitiveText(host.config.name, 120) || host.id,
    channel: AGENT_MESSAGE_CHANNEL,
  };
}

export async function supplementalManagedCodexTargets({
  userId,
  host,
  providerId,
  workspaces,
  discoveredNativeIds,
  connection,
}: {
  userId: string;
  host: HostRow;
  providerId: ProviderId;
  workspaces: ReturnType<typeof listWorkspaces>;
  discoveredNativeIds: ReadonlySet<string>;
  connection: Pick<HostConnection, "request">;
}): Promise<AgentMessageTargetCandidate[]> {
  if (providerId !== "codex") return [];
  const managedIds = listManagedCodexThreadIds(host, SUPPLEMENTAL_TARGET_LIMIT)
    .filter((threadId) => !discoveredNativeIds.has(threadId));
  const targets: AgentMessageTargetCandidate[] = [];
  for (const threadId of managedIds) {
    try {
      const response = await connection.request<{ thread?: unknown }>(
        "thread/read",
        { threadId },
        5_000,
      );
      const raw = response?.thread;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const mapped = mapThread(raw);
      if (mapped.id !== threadId) continue;
      const indexed = stateOf(
        userId,
        "codex",
        host,
        threadId,
        mapped as unknown as Record<string, unknown>,
        workspaces,
      );
      if (indexed.archived || indexed.ephemeral || indexed.sideChat) continue;
      const target = candidateFor(host, indexed, userId);
      if (target) targets.push(target);
    } catch {
      // A persisted ownership row can outlive a Provider thread. Only a
      // thread/read-verified live target may be offered for messaging.
    }
  }
  return targets;
}

export async function listAgentMessageTargets(
  userId: string,
  options: {
    hostId?: string | null;
    providerId?: ProviderId | null;
    fresh?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<AgentMessageTargetsResponse> {
  const hosts = options.hostId
    ? [targetHost(userId, boundedIdentity(options.hostId, "hostId"))]
    : listHosts(userId).filter((host) => !isHostDisabled(host.config));
  if (options.providerId && !PROVIDER_IDS.includes(options.providerId)) {
    throw new AgentMessageError(400, "validation_failed", "providerId is invalid");
  }
  if (options.providerId && !LIVE_MESSAGE_PROVIDERS.has(options.providerId)) {
    throw new AgentMessageError(
      409,
      "provider_unsupported",
      "this Provider does not expose a verified live-message subscription contract",
    );
  }
  const contexts = hosts.flatMap((host) =>
    enabledHostProviders(host.config)
      .filter((providerId) => LIVE_MESSAGE_PROVIDERS.has(providerId))
      .map((providerId) => ({ host, providerId })),
  );
  const providers = options.providerId
    ? [options.providerId]
    : [...new Set(contexts.map((entry) => entry.providerId))];
  if (hosts.length === 0 || providers.length === 0) {
    return {
      channel: AGENT_MESSAGE_CHANNEL,
      readOnlyContextMention: {
        channel: AGENT_CONTEXT_MENTION_CHANNEL,
        syntax: "@host:<name>",
        readOnly: true,
      },
      targets: [],
      warnings: [],
      nextCursor: null,
    };
  }

  const workspaces = listWorkspaces(userId).filter((workspace) =>
    hosts.some((host) => host.id === workspace.hostId),
  );
  const discovered = await discoverIndexedSessions(userId, {
    hosts,
    providers,
    workspaces,
    query: "",
    archiveFilter: "0",
    statusFilter: "",
    projectFilter: "",
    ephemeralFilter: "exclude",
    limit: TARGET_LIMIT,
    fresh: options.fresh,
    signal: options.signal,
  });
  const byHost = new Map(hosts.map((host) => [host.id, host]));
  const allowed = new Set(
    contexts.map(({ host, providerId }) => `${host.id}\u0000${providerId}`),
  );
  const discoveredTargets = discovered.sessions
    .filter((session) => allowed.has(`${session.hostId}\u0000${session.provider}`))
    .map((session) => {
      const host = byHost.get(session.hostId);
      return host ? candidateFor(host, session, userId) : null;
    })
    .filter((target): target is AgentMessageTargetCandidate => Boolean(target))
    .slice(0, TARGET_LIMIT);
  const discoveredNativeIds = new Map<string, Set<string>>();
  for (const session of discovered.sessions) {
    const ids = discoveredNativeIds.get(session.hostId) ?? new Set<string>();
    ids.add(session.nativeId);
    discoveredNativeIds.set(session.hostId, ids);
  }
  const supplemental = (
    await Promise.all(
      contexts.filter(({ providerId }) => providerId === "codex").map(async ({ host, providerId }) => {
        try {
          return await supplementalManagedCodexTargets({
            userId,
            host,
            providerId,
            workspaces,
            discoveredNativeIds: discoveredNativeIds.get(host.id) ?? new Set<string>(),
            connection: connectionFor(userId, host),
          });
        } catch {
          return [];
        }
      }),
    )
  ).flat().slice(0, SUPPLEMENTAL_TARGET_LIMIT);
  const supplementalIds = new Set(
    supplemental.map((target) => target.identity.sessionId),
  );
  const targets = [
    ...supplemental,
    ...discoveredTargets.filter((target) => !supplementalIds.has(target.identity.sessionId)),
  ].slice(0, TARGET_LIMIT);

  return {
    channel: AGENT_MESSAGE_CHANNEL,
    readOnlyContextMention: {
      channel: AGENT_CONTEXT_MENTION_CHANNEL,
      syntax: "@host:<name>",
      readOnly: true,
    },
    targets,
    warnings: discovered.warnings
      .slice(0, 8)
      .map((warning) => redactSensitiveText(warning.message, 240)),
    nextCursor: null,
  };
}

async function assertTargetOnline(
  userId: string,
  host: HostRow,
  providerId: ProviderId,
): Promise<{ connectionEpoch: string | null; connection: HostConnection | null }> {
  if (host.config.kind === "local") {
    return { connectionEpoch: null, connection: null };
  }
  if (host.config.kind === "agent") {
    const state = agentHostState(userId, host.id);
    if (state.state !== "online") {
      throw new AgentMessageError(409, "target_offline", "target Host is offline");
    }
    if (providerId !== "codex") {
      return { connectionEpoch: null, connection: null };
    }
  }
  if (providerId !== "codex") {
    return { connectionEpoch: null, connection: null };
  }
  const connection = connectionFor(userId, host);
  try {
    await connection.ensureConnected();
  } catch {
    throw new AgentMessageError(409, "target_offline", "target Host is offline");
  }
  return { connectionEpoch: connection.connectionEpoch, connection };
}

export async function resolveAgentMessageTarget(
  userId: string,
  input: RawAgentMessageTarget,
  options: { signal?: AbortSignal } = {},
): Promise<{
  target: ResolvedAgentMessageTarget;
  host: HostRow;
  connectionEpoch: string | null;
  connection: HostConnection | null;
}> {
  if (input.userId && input.userId !== userId) {
    throw new AgentMessageError(
      409,
      "agent_identity_mismatch",
      "target owner does not match the authenticated user",
    );
  }
  const host = targetHost(userId, input.hostId);
  assertProviderEnabled(host, input.providerId);
  if (!LIVE_MESSAGE_PROVIDERS.has(input.providerId)) {
    throw new AgentMessageError(
      409,
      "provider_unsupported",
      "this Provider does not expose a verified live-message subscription contract",
    );
  }
  const generation = getAgentMessageGeneration(userId, input.agentGeneration);
  if (!generation || generation.retiredAt !== null) {
    throw new AgentMessageError(
      409,
      "agent_generation_retired",
      "target agent generation is missing or retired",
    );
  }
  if (
    generation.hostId !== input.hostId
    || generation.providerId !== input.providerId
    || generation.providerInstanceId !== input.providerInstanceId
    || generation.sessionId !== input.sessionId
  ) {
    throw new AgentMessageError(
      409,
      "agent_identity_mismatch",
      "agent generation does not match the requested target",
    );
  }

  const online = await assertTargetOnline(userId, host, input.providerId);
  const listed = await listAgentMessageTargets(userId, {
    hostId: host.id,
    providerId: input.providerId,
    fresh: true,
    signal: options.signal,
  });
  const matched = listed.targets.find((candidate) =>
    candidate.identity.sessionId === input.sessionId
    && candidate.identity.providerId === input.providerId
    && candidate.identity.providerInstanceId === input.providerInstanceId,
  );
  if (!matched) {
    throw new AgentMessageError(
      409,
      "agent_identity_mismatch",
      "target session does not exist on the requested Host and Provider",
    );
  }
  if (matched.identity.agentGeneration !== input.agentGeneration) {
    throw new AgentMessageError(
      409,
      "agent_generation_retired",
      "target agent generation was replaced",
    );
  }

  const sessions = await discoverIndexedSessions(userId, {
    hosts: [host],
    providers: [input.providerId],
    workspaces: listWorkspaces(userId).filter((workspace) => workspace.hostId === host.id),
    query: "",
    archiveFilter: "0",
    statusFilter: "",
    projectFilter: "",
    ephemeralFilter: "exclude",
    limit: TARGET_LIMIT,
    fresh: true,
    signal: options.signal,
  });
  const session = sessions.sessions.find((entry) => entry.id === input.sessionId);
  if (!session) {
    throw new AgentMessageError(
      409,
      "agent_identity_mismatch",
      "target session identity could not be resolved",
    );
  }
  // The fresh discovery above may perform remote work. Re-read the persisted
  // Host generation before returning so a concurrent edit cannot outlive this
  // request and reach the Provider write boundary as a stale target.
  const currentHost = targetHost(userId, host.id);
  assertProviderEnabled(currentHost, input.providerId);
  if (currentHost.updatedAt !== host.updatedAt) {
    throw new AgentMessageError(
      409,
      "agent_target_changed",
      "target Host changed while its session was being resolved",
    );
  }
  const currentGeneration = getAgentMessageGeneration(
    userId,
    input.agentGeneration,
  );
  if (
    !currentGeneration
    || currentGeneration.retiredAt !== null
    || currentGeneration.hostId !== input.hostId
    || currentGeneration.providerId !== input.providerId
    || currentGeneration.providerInstanceId !== input.providerInstanceId
    || currentGeneration.sessionId !== input.sessionId
  ) {
    throw new AgentMessageError(
      409,
      "agent_generation_retired",
      "target Agent generation changed while its session was being resolved",
    );
  }
  return {
    host: currentHost,
    connectionEpoch: online.connectionEpoch,
    connection: online.connection,
    target: {
      identity: matched.identity,
      title: matched.title,
      status: matched.status,
      hostName: matched.hostName,
      nativeId: session.nativeId,
      cwd: session.cwd,
    },
  };
}
