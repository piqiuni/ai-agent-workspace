import crypto from "node:crypto";
import {
  getHost,
  getUserClaudeResumeMode,
  getWorkspace,
  listHosts,
  listWorkspaces,
  type HostRow,
} from "../db.js";
import { agentHostState, agentVersionFor } from "../agents.js";
import {
  agySessionId,
  hostSupportsAgy,
  openAgyConversation,
  snapshotAgyState,
} from "../agy.js";
import { registerManagedCodexInput } from "../codexInput.js";
import { isHostDisabled } from "../hostDisabled.js";
import { verifiedWorkspaceScope, WorkspaceScopeError } from "../hostPathScope.js";
import { enabledHostProviders, hostProviderEnabled } from "../hostProviderEnablement.js";
import { projectHostConnectivity } from "../hostReachability.js";
import { connectionFor, pendingRequestsSnapshotFor } from "../hub.js";
import { executeSessionMessageInput } from "../mobile/composer/sessionInputApplication.js";
import { classifyProbeFailure } from "../probe.js";
import { latestProviderProbe } from "../provider-probe.js";
import {
  acpSessionSnapshot,
  createAcpSession,
  hostSupportsAcp,
  pendingAcpPermissionsFor,
} from "../providers/acp.js";
import {
  createLocalClaudeSession,
  mapGenericPermissionToClaudeMode,
} from "../providers/claude/localResume.js";
import { preflightCodexCommandRunner } from "../providers/codex/commandRunnerCapability.js";
import { startLocalEphemeralCodexThread } from "../providers/codex/ephemeralTurn.js";
import { mapThread } from "../sessions.js";
import { rememberSummary } from "../sessions/cache.js";
import { isPaseoSessionId } from "../sessions/localPaseoSessions.js";
import {
  createDefaultTranscriptReader,
  TranscriptReaderError,
  type UnifiedTranscriptReader,
  type UnifiedTranscriptReadResult,
} from "../sessions/transcriptReader.js";
import { peekHostTelemetry } from "../telemetry.js";
import {
  ExternalMcpDomainError,
  type ExternalMcpApprovalOptionRecord,
  type ExternalMcpApprovalRecord,
  type ExternalMcpBackend,
  type ExternalMcpCreateSessionInput,
  type ExternalMcpCreateSessionResult,
  type ExternalMcpHostRecord,
  type ExternalMcpSendPromptInput,
  type ExternalMcpSendPromptResult,
  type ExternalMcpSessionReadRecord,
  type ExternalMcpSessionSummaryRecord,
  type ExternalMcpTranscriptItemRecord,
  type ExternalMcpTranscriptTurnRecord,
} from "./types.js";

export interface InitialPromptDispatchOptions {
  userId: string;
  host: HostRow;
  target: { provider: "codex" | "agy" | "claude-code"; nativeId: string; threadId: string };
  prompt: string | undefined;
  fallbackStatus: string;
  sendMessage?: typeof executeSessionMessageInput;
}

export async function dispatchInitialSessionPrompt(
  options: InitialPromptDispatchOptions,
): Promise<string> {
  if (!options.prompt) return options.fallbackStatus;
  const send = options.sendMessage ?? executeSessionMessageInput;
  const result = await send({
    userId: options.userId,
    host: options.host,
    target: options.target,
    body: { text: options.prompt },
    signal: new AbortController().signal,
  });
  if (!result.ok) {
    throw new ExternalMcpDomainError(
      "initial_prompt_failed",
      `session ${options.target.threadId} was created, but initial prompt delivery failed: ${result.error}`,
      result.status,
    );
  }
  return String(result.payload.status ?? "accepted");
}

function ownedEnabledHost(userId: string, hostId: string): HostRow {
  const host = getHost(userId, hostId);
  if (!host) throw new ExternalMcpDomainError("not_found", "host not found", 404);
  if (isHostDisabled(host.config)) {
    throw new ExternalMcpDomainError("host_disabled", "host is disabled", 409);
  }
  return host;
}

function mapHostRecord(userId: string, host: HostRow): ExternalMcpHostRecord {
  const config = host.config;
  const providers = enabledHostProviders(config);
  if (config.enabled === false) {
    return {
      id: host.id,
      name: config.name,
      kind: config.kind,
      enabled: false,
      status: "disabled",
      hostReachable: false,
      cliStatus: "unknown",
      providers,
      platform: config.platform ?? null,
      serverVersion: null,
      lastSeenAt: null,
      errorKind: null,
      error: null,
    };
  }
  if (config.kind === "agent") {
    const state = agentHostState(userId, host.id);
    const status = state.state === "online" ? "online" : "offline";
    const errorKind = state.error ? classifyProbeFailure(state.error, status).kind : null;
    return {
      id: host.id,
      name: config.name,
      kind: config.kind,
      enabled: true,
      status,
      hostReachable: status === "online",
      cliStatus: status === "online" ? "ready" : errorKind ? "error" : "unknown",
      providers,
      platform: config.platform ?? null,
      serverVersion: agentVersionFor(userId, host.id),
      lastSeenAt: null,
      errorKind,
      error: state.error,
    };
  }
  const connection = connectionFor(userId, host);
  const probes = providers.map((provider) => latestProviderProbe(userId, host.id, provider));
  const connectivity = projectHostConnectivity({
    kind: config.kind,
    enabled: config.enabled,
    providers,
    connectionStatus: connection.state.status,
    errorKind: connection.state.errorKind,
    telemetry: peekHostTelemetry(userId, host.id),
    providerProbes: probes,
  });
  return {
    id: host.id,
    name: config.name,
    kind: config.kind,
    enabled: true,
    status: connection.state.status,
    hostReachable: connectivity.hostReachable,
    cliStatus: connectivity.cliStatus,
    providers,
    platform: config.platform ?? null,
    serverVersion: connection.state.serverVersion,
    lastSeenAt: connection.state.lastSeenAt,
    errorKind: connection.state.errorKind,
    error: connection.state.error,
  };
}

function mapTranscriptReaderError(error: unknown): never {
  if (error instanceof TranscriptReaderError) {
    throw new ExternalMcpDomainError(error.code, error.message, error.status);
  }
  throw error;
}

function projectUnifiedTranscript(result: UnifiedTranscriptReadResult): ExternalMcpSessionReadRecord {
  const turns: ExternalMcpTranscriptTurnRecord[] = result.turns.map((turn) => {
    const items: ExternalMcpTranscriptItemRecord[] = turn.items.map((item) => ({
      ...(item.id ? { id: item.id } : {}),
      ...(item.role ? { role: item.role } : {}),
      type: item.type,
      ...(typeof item.text === "string" ? { text: item.text } : {}),
      ...(item.name ? { name: item.name } : {}),
      ...(item.status ? { status: item.status } : {}),
      ...(typeof item.output === "string" ? { output: item.output } : {}),
    }));
    return {
      id: turn.id,
      status: turn.status,
      items,
    };
  });
  return {
    hostId: result.hostId,
    sessionId: result.sessionId,
    provider: result.provider,
    title: result.title,
    status: result.status,
    cwd: result.cwd,
    updatedAt: result.updatedAt,
    turns,
    truncated: result.truncated,
  };
}

function approvalOptionsOf(raw: unknown): ExternalMcpApprovalOptionRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 10)
    .map((entry) => {
      if (typeof entry === "string") return { id: entry, label: entry };
      if (!entry || typeof entry !== "object") return null;
      const obj = entry as Record<string, unknown>;
      const id = String(obj.optionId ?? obj.id ?? "");
      const label = String(obj.name ?? obj.label ?? id);
      return id ? { id, label } : null;
    })
    .filter((entry): entry is ExternalMcpApprovalOptionRecord => entry !== null);
}

export function createDefaultExternalMcpBackend(
  deps: { transcriptReader?: UnifiedTranscriptReader } = {},
): ExternalMcpBackend {
  const transcriptReader = deps.transcriptReader ?? createDefaultTranscriptReader();
  return {
    listHosts(userId, opts) {
      const rows = listHosts(userId).filter((host) => opts.includeDisabled || host.config.enabled !== false);
      return rows.slice(0, opts.limit + 1).map((host) => mapHostRecord(userId, host));
    },

    listWorkspaces(userId, opts) {
      if (opts.hostId && !getHost(userId, opts.hostId)) {
        throw new ExternalMcpDomainError("not_found", "host not found", 404);
      }
      const rows = listWorkspaces(userId, opts.projectId).filter(
        (workspace) => !opts.hostId || workspace.hostId === opts.hostId,
      );
      return rows.slice(0, opts.limit + 1).map((ws) => ({
        id: ws.id,
        projectId: ws.projectId,
        hostId: ws.hostId,
        cwd: ws.cwd,
        branch: ws.branch,
        kind: ws.kind,
        parentWorkspaceId: ws.parentWorkspaceId,
        createdAt: ws.createdAt,
        updatedAt: ws.updatedAt,
      }));
    },

    async listSessions(userId, opts) {
      const host = ownedEnabledHost(userId, opts.hostId);
      const enabledProviders = enabledHostProviders(host.config);
      try {
        const result = await transcriptReader.listSessions(userId, {
          hostId: host.id,
          limit: opts.limit,
          search: opts.search,
          providers: enabledProviders,
          includePaseo: false,
          includeDirectModel: false,
        });
        const sessions: ExternalMcpSessionSummaryRecord[] = result.sessions.map((entry) => ({
          id: entry.id,
          provider: entry.provider,
          title: entry.title,
          cwd: entry.cwd,
          status: entry.status,
          updatedAt: entry.updatedAt,
        }));
        return {
          sessions,
          warnings: result.warnings,
          truncated: result.truncated,
        };
      } catch (error) {
        mapTranscriptReaderError(error);
      }
    },

    async readSession(userId, opts) {
      const host = ownedEnabledHost(userId, opts.hostId);
      try {
        const result = await transcriptReader.readSession(userId, {
          hostId: host.id,
          sessionId: opts.sessionId,
          turns: opts.turns,
          includeToolOutput: true,
        });
        return projectUnifiedTranscript(result);
      } catch (error) {
        mapTranscriptReaderError(error);
      }
    },

    async createSession(userId, input: ExternalMcpCreateSessionInput): Promise<ExternalMcpCreateSessionResult> {
      const host = ownedEnabledHost(userId, input.hostId);
      if (!hostProviderEnabled(host.config, input.provider)) {
        throw new ExternalMcpDomainError("provider_disabled", `${input.provider} is disabled for this host`, 409);
      }
      const workspace = getWorkspace(userId, input.workspaceId);
      if (!workspace || workspace.hostId !== host.id) {
        throw new ExternalMcpDomainError("not_found", "workspace not found on this host", 404);
      }
      let cwd: string;
      try {
        cwd = verifiedWorkspaceScope(userId, host, workspace.id).root;
      } catch (error) {
        if (error instanceof WorkspaceScopeError) {
          throw new ExternalMcpDomainError(error.code, error.message, error.status);
        }
        throw error;
      }
      const permission = input.permission ?? "default";

      if (input.provider === "claude-code") {
        if (getUserClaudeResumeMode(userId) === "pty-only" || host.config.kind !== "local") {
          throw new ExternalMcpDomainError(
            "provider_unavailable",
            "Claude Code session creation requires local turn-resume mode",
            409,
          );
        }
        const created = await createLocalClaudeSession({
          userId,
          host,
          cwd,
          model: input.model ?? null,
          effort: null,
          permissionMode: permission !== "default" ? mapGenericPermissionToClaudeMode(permission) : null,
          initialPrompt: input.prompt ?? null,
        });
        return {
          provider: "claude-code",
          sessionId: created.sessionId,
          hostId: host.id,
          workspaceId: workspace.id,
          status: String((created.session as { status?: unknown }).status ?? "ready"),
        };
      }

      if (input.provider === "agy") {
        if (hostSupportsAcp(host) && host.config.kind !== "agent") {
          const state = await createAcpSession(userId, host, cwd);
          const sessionId = state.canonicalId;
          const nativeId = sessionId.startsWith("agy:") ? sessionId.slice("agy:".length) : sessionId;
          const status = await dispatchInitialSessionPrompt({
            userId,
            host,
            target: { provider: "agy", nativeId, threadId: sessionId },
            prompt: input.prompt,
            fallbackStatus: String(acpSessionSnapshot(state).session.status ?? "ready"),
          });
          return {
            provider: "agy",
            sessionId,
            hostId: host.id,
            workspaceId: workspace.id,
            status,
          };
        }
        if (!hostSupportsAgy(host)) {
          throw new ExternalMcpDomainError("provider_unavailable", "AGY is not available on this host", 409);
        }
        const cid = crypto.randomUUID();
        const state = await openAgyConversation(userId, host, cid, { cwd, create: true });
        const sessionId = agySessionId(cid);
        const status = await dispatchInitialSessionPrompt({
          userId,
          host,
          target: { provider: "agy", nativeId: cid, threadId: sessionId },
          prompt: input.prompt,
          fallbackStatus: String(snapshotAgyState(state).session.status ?? "ready"),
        });
        return {
          provider: "agy",
          sessionId,
          hostId: host.id,
          workspaceId: workspace.id,
          status,
        };
      }

      const params: Record<string, unknown> = { cwd };
      if (input.model) params.model = input.model;
      if (permission === "readonly") {
        params.approvalPolicy = "on-request";
        params.sandbox = "read-only";
      } else if (permission === "workspace") {
        params.approvalPolicy = "on-request";
        params.sandbox = "workspace-write";
      }
      let thread: unknown;
      let sessionId: string;
      if (host.config.kind === "local") {
        const started = await startLocalEphemeralCodexThread({ userId, host, params });
        thread = started.thread;
        sessionId = started.sessionId;
      } else {
        const connection = connectionFor(userId, host);
        await preflightCodexCommandRunner({
          request: connection,
          host,
          permission,
          cwd,
        });
        const result = await connection.request<{ thread?: unknown }>("thread/start", params, 90_000);
        thread = result?.thread;
        sessionId = String((thread as Record<string, unknown> | undefined)?.id ?? "");
        if (!sessionId) throw new ExternalMcpDomainError("upstream_failed", "Codex did not return a thread ID", 502);
      }
      registerManagedCodexInput(host, sessionId, permission);
      rememberSummary(host.id, sessionId, mapThread(thread));
      const status = await dispatchInitialSessionPrompt({
        userId,
        host,
        target: { provider: "codex", nativeId: sessionId, threadId: sessionId },
        prompt: input.prompt,
        fallbackStatus: "ready",
      });
      return {
        provider: "codex",
        sessionId,
        hostId: host.id,
        workspaceId: workspace.id,
        status,
      };
    },

    async sendPrompt(userId, input: ExternalMcpSendPromptInput): Promise<ExternalMcpSendPromptResult> {
      const host = ownedEnabledHost(userId, input.hostId);
      const sid = input.sessionId;
      if (isPaseoSessionId(sid)) {
        throw new ExternalMcpDomainError("read_only_session", "Paseo sessions are read-only mirrors", 409);
      }
      const target = sid.startsWith("claude:")
        ? { provider: "claude-code" as const, nativeId: sid.slice("claude:".length), threadId: sid }
        : sid.startsWith("agy:")
          ? { provider: "agy" as const, nativeId: sid.slice("agy:".length), threadId: sid }
          : { provider: "codex" as const, nativeId: sid, threadId: sid };
      const body: Record<string, unknown> = { text: input.text };
      if (input.idempotencyKey) body.clientMessageId = input.idempotencyKey;
      const result = await executeSessionMessageInput({
        userId,
        host,
        target,
        body,
        signal: new AbortController().signal,
      });
      if (!result.ok) {
        throw new ExternalMcpDomainError(result.code, result.error, result.status);
      }
      return {
        ok: true,
        hostId: host.id,
        sessionId: sid,
        provider: target.provider,
        status: String(result.payload.status ?? "accepted"),
        turnId: typeof result.payload.turnId === "string" ? result.payload.turnId : null,
      };
    },

    listApprovals(userId, opts) {
      const hosts = opts.hostId
        ? (() => {
            const host = getHost(userId, opts.hostId);
            if (!host) throw new ExternalMcpDomainError("not_found", "host not found", 404);
            return [host];
          })()
        : listHosts(userId);
      const approvals: ExternalMcpApprovalRecord[] = [];
      for (const host of hosts) {
        const snapshot = pendingRequestsSnapshotFor(userId, host.id);
        for (const req of snapshot.requests) {
          const params = req.params as Record<string, unknown>;
          approvals.push({
            id: req.id,
            hostId: host.id,
            sessionId: typeof params.threadId === "string" ? params.threadId : null,
            method: req.method,
            reason: typeof params.reason === "string" ? params.reason : null,
            summary: typeof params.command === "string"
              ? params.command
              : typeof params.title === "string"
                ? params.title
                : null,
            options: approvalOptionsOf(params.options),
            createdAt: typeof req.at === "number" ? req.at : null,
          });
        }
        for (const pending of pendingAcpPermissionsFor(userId, host.id)) {
          approvals.push({
            id: pending.requestId,
            hostId: host.id,
            sessionId: pending.canonicalSessionId,
            method: "session/request_permission",
            reason: pending.title,
            summary: pending.title,
            options: approvalOptionsOf(pending.options),
            createdAt: pending.at,
          });
        }
      }
      return {
        approvals: approvals.slice(0, opts.limit),
        truncated: approvals.length > opts.limit,
      };
    },
  };
}
