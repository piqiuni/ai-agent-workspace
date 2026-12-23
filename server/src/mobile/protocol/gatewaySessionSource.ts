import {
  listHosts,
  listProjects,
  listWorkspaces,
  type HostRow,
  type WorkspaceRow,
} from "../../db.js";
import { PROVIDER_IDS, type ProviderId } from "../../contracts.js";
import { connectionFor, pendingRequestsFor, pendingRequestsSnapshotFor } from "../../hub.js";
import { readClaudeTranscript } from "../../claude.js";
import { acpSessionFor, acpSessionSnapshot } from "../../providers/acp.js";
import { discoverIndexedSessions } from "../../sessionIndex.js";
import { readSession } from "../../sessions.js";
import { readLocalAgySessionTranscript } from "../../sessions/localAgySessions.js";
import { readRemoteAgySessionTranscript } from "../../sessions/remoteAgySessions.js";
import type { TranscriptTurn } from "../../sessions/types.js";
import {
  gatewayAttentionId,
  gatewaySessionId,
  type GatewayWorkAttentionRecord,
  type GatewayWorkHostRecord,
  type GatewayWorkSessionRecord,
  type GatewayWorkSourceData,
  type GatewayWorkWorkspaceRecord,
} from "./sessionProjection.js";

const MAX_DISCOVERY_LIMIT = 1_000;
const MAX_TRANSCRIPT_TURNS = 500;

export class GatewaySessionSourceError extends Error {
  readonly code: "not_found" | "invalid" | "unavailable";

  constructor(code: GatewaySessionSourceError["code"]) {
    super(code);
    this.name = "GatewaySessionSourceError";
    this.code = code;
  }
}

export interface GatewayTranscriptSourceResult {
  readonly turns: readonly TranscriptTurn[];
  readonly hasOlder: boolean;
}

export interface GatewayMobileSessionSource {
  listWork(
    userId: string,
    signal: AbortSignal,
    options?: { readonly fresh?: boolean },
  ): Promise<GatewayWorkSourceData>;
  readTranscript(
    userId: string,
    sessionId: string,
    options: { readonly turns: number; readonly signal: AbortSignal },
  ): Promise<GatewayTranscriptSourceResult>;
}

export interface GatewayMobileSessionSourceOptions {
  readonly listHosts?: typeof listHosts;
  readonly listWorkspaces?: typeof listWorkspaces;
  readonly listProjects?: typeof listProjects;
  readonly discoverIndexedSessions?: typeof discoverIndexedSessions;
}

export function assertDiscoveryAuthoritative(result: {
  readonly sessions: readonly unknown[];
  readonly warnings: readonly unknown[];
}): void {
  if (result.sessions.length === 0 && result.warnings.length > 0) {
    throw new GatewaySessionSourceError("unavailable");
  }
}

export function createGatewayMobileSessionSource(
  options: GatewayMobileSessionSourceOptions = {},
): GatewayMobileSessionSource {
  const readHosts = options.listHosts ?? listHosts;
  const readWorkspaces = options.listWorkspaces ?? listWorkspaces;
  const readProjects = options.listProjects ?? listProjects;
  const discover = options.discoverIndexedSessions ?? discoverIndexedSessions;
  const locatorTtlMs = 60_000;
  const locators = new Map<
    string,
    { readonly expiresAt: number; readonly session: GatewayWorkSessionRecord }
  >();
  const locatorKey = (userId: string, sessionId: string): string =>
    `${userId}\u0000${sessionId}`;

  const listWork = async (
    userId: string,
    signal: AbortSignal,
    options: { readonly fresh?: boolean } = {},
  ): Promise<GatewayWorkSourceData> => {
    signal.throwIfAborted();
    const hosts = readHosts(userId).filter((host) => host.config.enabled !== false);
    const workspaces = readWorkspaces(userId).filter((workspace) =>
      hosts.some((host) => host.id === workspace.hostId),
    );
    const projects = new Map(readProjects(userId).map((project) => [project.id, project.name]));
    const workspaceIds = new Set(workspaces.map((workspace) => workspace.id));
    const discovery = await abortableDiscovery(
      discover(userId, {
        providers: [...PROVIDER_IDS],
        hosts,
        workspaces,
        query: "",
        archiveFilter: "0",
        statusFilter: "",
        projectFilter: "",
        ephemeralFilter: "exclude",
        limit: MAX_DISCOVERY_LIMIT,
        fresh: options.fresh === true,
        signal,
      }),
      signal,
    );
    const { sessions } = discovery;
    signal.throwIfAborted();

    const projectedSessions: GatewayWorkSessionRecord[] = [];
    for (const session of sessions) {
      if (
        session.workspaceId === null ||
        !workspaceIds.has(session.workspaceId) ||
        session.sideChat ||
        session.archived ||
        !isMobileProvider(session.provider)
      ) {
        continue;
      }
      projectedSessions.push({
        hostId: session.hostId,
        workspaceId: session.workspaceId,
        provider: session.provider,
        nativeId: session.nativeId,
        title:
          (typeof session.customTitle === "string" && session.customTitle.trim()) ||
          session.title,
        model: typeof session.model === "string" ? session.model : null,
        status: session.status,
        updatedAt: session.updatedAt,
        unread: session.unread === true,
      });
    }
    assertDiscoveryAuthoritative({
      sessions: projectedSessions,
      warnings: discovery.warnings,
    });
    const now = Date.now();
    for (const [key, value] of locators) {
      if (value.expiresAt <= now) locators.delete(key);
    }
    while (locators.size + projectedSessions.length > 8_192) {
      const oldest = locators.keys().next().value;
      if (oldest === undefined) break;
      locators.delete(oldest);
    }
    const expiresAt = now + locatorTtlMs;
    for (const session of projectedSessions) {
      const sessionId = gatewaySessionId(session.hostId, session.provider, session.nativeId);
      locators.set(locatorKey(userId, sessionId), { expiresAt, session });
    }

    const hostRecords: GatewayWorkHostRecord[] = hosts.map((host) => ({
      id: host.id,
      name: host.config.name,
      enabled: host.config.enabled !== false,
      status: hostHealth(userId, host.id),
    }));
    const workspaceRecords: GatewayWorkWorkspaceRecord[] = workspaces.map((workspace) => ({
      id: workspace.id,
      hostId: workspace.hostId,
      name: workspaceLabel(workspace, projects.get(workspace.projectId ?? "")),
      kind: workspace.kind,
      branch: workspace.branch,
    }));
    const attention = collectAttention(userId, hosts, sessions);
    return {
      hosts: hostRecords,
      workspaces: workspaceRecords,
      sessions: projectedSessions,
      attention,
    };
  };

  return {
    listWork,

    async readTranscript(userId, sessionId, options) {
      options.signal.throwIfAborted();
      const key = locatorKey(userId, sessionId);
      let locator = locators.get(key);
      if (!locator || locator.expiresAt <= Date.now()) {
        await listWork(userId, options.signal);
        locator = locators.get(key);
      }
      const session = locator?.session;
      if (!session) throw new GatewaySessionSourceError("not_found");
      const host = readHosts(userId).find((candidate) => candidate.id === session.hostId);
      if (!host || host.config.enabled === false) {
        throw new GatewaySessionSourceError("not_found");
      }
      const turns = clampTurns(options.turns);
      const result = await readProviderTranscript(
        userId,
        host,
        session,
        turns,
        options.signal,
      );
      options.signal.throwIfAborted();
      return result;
    },
  };
}

async function readProviderTranscript(
  userId: string,
  host: HostRow,
  session: GatewayWorkSessionRecord,
  turns: number,
  signal: AbortSignal,
): Promise<GatewayTranscriptSourceResult> {
  signal.throwIfAborted();
  if (session.provider === "codex") {
    const result = await readSession(
      connectionFor(userId, host),
      host.id,
      session.nativeId,
      { turns, fresh: true, live: false, signal },
    );
    signal.throwIfAborted();
    return { turns: result.turns, hasOlder: result.hasOlder === true };
  }
  if (session.provider === "claude-code") {
    const result = await readClaudeTranscript(host.config, session.nativeId, { turns, signal });
    signal.throwIfAborted();
    return { turns: result.turns, hasOlder: result.hasOlder === true };
  }
  const acp = acpSessionFor(userId, host.id, session.nativeId);
  if (acp) {
    signal.throwIfAborted();
    return { turns: acpSessionSnapshot(acp).turns, hasOlder: false };
  }
  if (host.config.kind === "local") {
    const result = readLocalAgySessionTranscript(
      session.nativeId.startsWith("agy:") ? session.nativeId : `agy:${session.nativeId}`,
      { turns, signal },
    );
    signal.throwIfAborted();
    return { turns: result.turns, hasOlder: result.hasOlder === true };
  }
  if (host.config.kind === "ssh") {
    const result = await readRemoteAgySessionTranscript(host.config, session.nativeId, {
      turns,
      signal,
    });
    signal.throwIfAborted();
    if (!result) throw new GatewaySessionSourceError("not_found");
    return { turns: result.turns, hasOlder: result.hasOlder === true };
  }
  throw new GatewaySessionSourceError("unavailable");
}

function collectAttention(
  userId: string,
  hosts: readonly HostRow[],
  sessions: readonly {
    readonly hostId: string;
    readonly workspaceId: string | null;
    readonly provider: ProviderId;
    readonly nativeId: string;
  }[],
): GatewayWorkAttentionRecord[] {
  const projected: GatewayWorkAttentionRecord[] = [];
  for (const host of hosts) {
    for (const request of pendingRequestsFor(userId, host.id)) {
      const threadId = requestThreadId(request.params);
      const session = threadId
        ? sessions.find(
            (candidate) =>
              candidate.hostId === host.id &&
              matchesThread(candidate.provider, candidate.nativeId, threadId),
          )
        : undefined;
      const approval = /approval|permission|request_user_input|requestInput/i.test(
        request.method,
      );
      projected.push({
        id: gatewayAttentionId(host.id, request.id),
        hostId: host.id,
        workspaceId: session?.workspaceId ?? null,
        sessionId: session
          ? gatewaySessionId(session.hostId, session.provider, session.nativeId)
          : null,
        kind: approval ? "approval" : "user-input",
        createdAt: request.at,
      });
      if (projected.length >= 200) return projected;
    }
  }
  return projected;
}

function requestThreadId(params: unknown): string | null {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const record = params as Record<string, unknown>;
  const thread = record.thread;
  const candidate =
    record.threadId ??
    (thread && typeof thread === "object" && !Array.isArray(thread)
      ? (thread as Record<string, unknown>).id
      : undefined) ??
    record.sessionId ??
    record.conversationId;
  return typeof candidate === "string" && candidate.length > 0 && candidate.length <= 512
    ? candidate
    : null;
}

function matchesThread(provider: ProviderId, nativeId: string, threadId: string): boolean {
  if (threadId === nativeId) return true;
  if (provider === "claude-code") return threadId === `claude:${nativeId}`;
  if (provider === "agy") return threadId === `agy:${nativeId}`;
  return false;
}

function hostHealth(userId: string, hostId: string): GatewayWorkHostRecord["status"] {
  const snapshot = pendingRequestsSnapshotFor(userId, hostId);
  if (snapshot.hostStatus === "online") return "online";
  if (snapshot.hostStatus === "auth-required") return "degraded";
  return "offline";
}

function workspaceLabel(workspace: WorkspaceRow, projectName: string | undefined): string {
  if (projectName?.trim()) return projectName;
  const branch = workspace.branch?.replace(/^refs\/heads\//, "").trim();
  if (branch) return branch;
  const segments = workspace.cwd.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? "Workspace";
}

function clampTurns(value: number): number {
  if (!Number.isFinite(value)) return 80;
  return Math.min(MAX_TRANSCRIPT_TURNS, Math.max(1, Math.trunc(value)));
}

function isMobileProvider(value: string): value is "codex" | "claude-code" | "agy" {
  return value === "codex" || value === "claude-code" || value === "agy";
}

async function abortableDiscovery<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
