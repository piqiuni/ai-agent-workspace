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
import { discoverClaudeSessions, readClaudeTranscript } from "../claude.js";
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
  acpSessionFor,
  acpSessionSnapshot,
  createAcpSession,
  hostSupportsAcp,
  pendingAcpPermissionsFor,
} from "../providers/acp.js";
import {
  createLocalClaudeSession,
  mapGenericPermissionToClaudeMode,
} from "../providers/claude/localResume.js";
import { startLocalEphemeralCodexThread } from "../providers/codex/ephemeralTurn.js";
import { cachedSession, listSessions, mapThread, readSession } from "../sessions.js";
import { rememberSummary } from "../sessions/cache.js";
import {
  discoverLocalAgySessions,
  readLocalAgySessionTranscript,
} from "../sessions/localAgySessions.js";
import {
  isPaseoSessionId,
  readLocalPaseoSessionTranscript,
} from "../sessions/localPaseoSessions.js";
import {
  discoverRemoteAgySessions,
  readRemoteAgySessionTranscript,
} from "../sessions/remoteAgySessions.js";
import { peekHostTelemetry } from "../telemetry.js";
import { pathBasenameLabel } from "./sanitize.js";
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

function projectRawTranscript(
  hostId: string,
  sessionId: string,
  provider: string,
  raw: Record<string, unknown>,
  maxTurns: number,
): ExternalMcpSessionReadRecord {
  const session = (raw.session ?? {}) as Record<string, unknown>;
  const rawTurns = Array.isArray(raw.turns) ? (raw.turns as Record<string, unknown>[]) : [];
  const slice = rawTurns.slice(-maxTurns);
  const turns: ExternalMcpTranscriptTurnRecord[] = slice.map((turn, idx) => {
    const rawItems = Array.isArray(turn.items) ? (turn.items as Record<string, unknown>[]) : [];
    const items: ExternalMcpTranscriptItemRecord[] = rawItems.map((item) => ({
      ...(typeof item.id === "string" ? { id: item.id } : {}),
      ...(typeof item.role === "string" ? { role: item.role } : {}),
      type: typeof item.type === "string" ? item.type : "unknown",
      ...(typeof item.text === "string" ? { text: item.text } : {}),
      ...(typeof item.name === "string" ? { name: item.name } : {}),
      ...(typeof item.status === "string" ? { status: item.status } : {}),
      ...(typeof item.output === "string" ? { output: item.output } : {}),
    }));
    return {
      id: typeof turn.id === "string" ? turn.id : String(idx),
      status: typeof turn.status === "string" ? turn.status : "unknown",
      items,
    };
  });
  return {
    hostId,
    sessionId,
    provider,
    title: typeof session.title === "string" ? session.title : "",
    status: typeof session.status === "string" ? session.status : "unknown",
    cwd: typeof session.cwd === "string" ? session.cwd : null,
    updatedAt: typeof session.updatedAt === "number" ? session.updatedAt : null,
    turns,
    truncated: rawTurns.length > maxTurns,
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

export function createDefaultExternalMcpBackend(): ExternalMcpBackend {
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
      const sessions: ExternalMcpSessionSummaryRecord[] = [];
      const warnings: string[] = [];
      const needle = opts.search?.toLowerCase() ?? "";

      if (enabledProviders.includes("codex")) {
        try {
          const connection = connectionFor(userId, host);
          const result = await listSessions(connection, {
            limit: opts.limit,
            search: opts.search ?? null,
            requestTimeoutMs: 12_000,
          });
          for (const entry of result.sessions) {
            sessions.push({
              id: entry.id,
              provider: "codex",
              title: entry.title,
              cwd: entry.cwd,
              status: entry.status,
              updatedAt: entry.updatedAt,
            });
          }
        } catch (error) {
          warnings.push(`codex: ${error instanceof Error ? error.message : "unavailable"}`);
        }
      }
      if ((host.config.kind === "local" || host.config.kind === "ssh") && enabledProviders.includes("claude-code")) {
        try {
          const claude = await discoverClaudeSessions(host.config, opts.limit, 10_000);
          for (const entry of claude) {
            sessions.push({
              id: `claude:${entry.nativeId}`,
              provider: "claude-code",
              title: entry.title,
              cwd: entry.cwd,
              status: entry.status,
              updatedAt: entry.updatedAt,
            });
          }
        } catch (error) {
          warnings.push(`claude-code: ${error instanceof Error ? error.message : "unavailable"}`);
        }
      }
      if (enabledProviders.includes("agy")) {
        try {
          const agy =
            host.config.kind === "local"
              ? discoverLocalAgySessions({ limit: opts.limit })
              : host.config.kind === "ssh"
                ? await discoverRemoteAgySessions(host.config, { limit: opts.limit })
                : [];
          for (const entry of agy) {
            sessions.push({
              id: entry.id,
              provider: "agy",
              title: entry.title,
              cwd: entry.cwd,
              status: entry.status,
              updatedAt: entry.updatedAt,
            });
          }
        } catch (error) {
          warnings.push(`agy: ${error instanceof Error ? error.message : "unavailable"}`);
        }
      }

      const filtered = needle
        ? sessions.filter((s) => `${s.id} ${s.title} ${pathBasenameLabel(s.cwd) ?? ""}`.toLowerCase().includes(needle))
        : sessions;
      filtered.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      return {
        sessions: filtered.slice(0, opts.limit),
        warnings,
        truncated: filtered.length > opts.limit,
      };
    },

    async readSession(userId, opts) {
      const host = ownedEnabledHost(userId, opts.hostId);
      const sid = opts.sessionId;
      if (isPaseoSessionId(sid)) {
        if (host.config.kind !== "local") {
          throw new ExternalMcpDomainError("not_found", "Paseo session not found", 404);
        }
        const raw = readLocalPaseoSessionTranscript(sid, { turns: opts.turns });
        return projectRawTranscript(host.id, sid, "paseo", raw as unknown as Record<string, unknown>, opts.turns);
      }
      if (sid.startsWith("agy:")) {
        const cid = sid.slice("agy:".length);
        const acp = acpSessionFor(userId, host.id, cid);
        if (acp) {
          return projectRawTranscript(host.id, sid, "agy", acpSessionSnapshot(acp) as unknown as Record<string, unknown>, opts.turns);
        }
        if (host.config.kind === "local") {
          const raw = readLocalAgySessionTranscript(sid, { turns: opts.turns });
          return projectRawTranscript(host.id, sid, "agy", raw as unknown as Record<string, unknown>, opts.turns);
        }
        if (host.config.kind === "ssh") {
          const raw = await readRemoteAgySessionTranscript(host.config, cid, { turns: opts.turns });
          if (!raw) throw new ExternalMcpDomainError("not_found", "AGY session not found", 404);
          return projectRawTranscript(host.id, sid, "agy", raw as unknown as Record<string, unknown>, opts.turns);
        }
        throw new ExternalMcpDomainError("unsupported_host", "AGY transcript unavailable on this host", 409);
      }
      if (sid.startsWith("claude:")) {
        const raw = await readClaudeTranscript(host.config, sid.slice("claude:".length), { turns: opts.turns });
        return projectRawTranscript(host.id, sid, "claude-code", raw as unknown as Record<string, unknown>, opts.turns);
      }
      const connection = connectionFor(userId, host);
      try {
        const raw = await readSession(connection, host.id, sid, { turns: opts.turns });
        return projectRawTranscript(host.id, sid, "codex", raw as unknown as Record<string, unknown>, opts.turns);
      } catch (error) {
        const fallback = cachedSession(host.id, sid);
        if (fallback) {
          return projectRawTranscript(host.id, sid, "codex", fallback as unknown as Record<string, unknown>, opts.turns);
        }
        throw error;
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
        const result = await connection.request<{ thread?: unknown }>("thread/start", params, 90_000);
        thread = result?.thread;
        sessionId = String((thread as Record<string, unknown> | undefined)?.id ?? "");
        if (!sessionId) throw new ExternalMcpDomainError("upstream_failed", "Codex did not return a thread ID", 502);
      }
      registerManagedCodexInput(host, sessionId);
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
