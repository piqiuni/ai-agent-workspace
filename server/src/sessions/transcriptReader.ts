import type { DatabaseSync } from "node:sqlite";
import { agentAgy, agentSessionFor, type AgentSession } from "../agents.js";
import { hostSupportsAgy, listAgyConversations } from "../agy.js";
import { discoverClaudeSessions, readClaudeTranscript } from "../claude.js";
import type { ProviderId } from "../contracts.js";
import { db as coreDb } from "../db/core.js";
import { getHost, type HostConfig, type HostRow } from "../db.js";
import { isHostDisabled } from "../hostDisabled.js";
import { enabledHostProviders } from "../hostProviderEnablement.js";
import { connectionFor } from "../hub.js";
import { acpSessionFor, acpSessionSnapshot, listAcpSessionsForHost } from "../providers/acp.js";
import { activeLocalClaudeTurns, getPendingLocalClaudeSession } from "../providers/claude/localResume.js";
import type { HostConnection } from "../rpc/host-connection.js";
import { cachedSession, listSessions, normalizeEpoch, readSession } from "../sessions.js";
import { discoverLocalAgySessions, readLocalAgySessionTranscript } from "./localAgySessions.js";
import { isPaseoSessionId, listAllLocalPaseoSessions, readLocalPaseoSessionTranscript } from "./localPaseoSessions.js";
import { pathBasenameLabel, redactSensitiveText, redactTranscriptTurns } from "./redaction.js";
import { discoverRemoteAgySessions, readRemoteAgySessionTranscript } from "./remoteAgySessions.js";
import {
  DIRECT_MODEL_ID_PREFIX,
  listDirectModelChats,
  mapAgyHistoryTurns,
  normalizeTurns,
  readDirectModelChat,
  type RawReadPayload,
} from "./transcriptReaderAdapters.js";
import {
  TranscriptReaderError,
  type UnifiedListOptions,
  type UnifiedListResult,
  type UnifiedReadOptions,
  type UnifiedSessionProvider,
  type UnifiedSessionSummary,
  type UnifiedTranscriptReader,
  type UnifiedTranscriptReadResult,
} from "./transcriptReaderTypes.js";
import type { TranscriptTurn } from "./types.js";

export { DIRECT_MODEL_ID_PREFIX };
export {
  TranscriptReaderError,
  type TranscriptReaderErrorCode,
  type UnifiedListOptions,
  type UnifiedListResult,
  type UnifiedReadOptions,
  type UnifiedSessionBackend,
  type UnifiedSessionProvider,
  type UnifiedSessionSummary,
  type UnifiedTranscriptReader,
  type UnifiedTranscriptReadResult,
  type UnifiedTranscriptTurn,
  type UnifiedTurnItem,
} from "./transcriptReaderTypes.js";

const DEFAULT_LIST_LIMIT = 40;
const MAX_LIST_LIMIT = 200;
const DEFAULT_READ_TURNS = 80;
const MAX_READ_TURNS = 500;
const DEFAULT_TOOL_OUTPUT_CHARS = 2048;

export interface TranscriptReaderDeps {
  database?: DatabaseSync;
  getHost?: (userId: string, hostId: string) => HostRow | null;
  isHostDisabled?: (config: HostConfig) => boolean;
  enabledProviders?: (config: HostConfig) => ProviderId[];
  getConnection?: (userId: string, host: HostRow) => HostConnection;
  listCodexSessions?: typeof listSessions;
  readCodexSession?: typeof readSession;
  cachedCodexSession?: typeof cachedSession;
  discoverClaude?: typeof discoverClaudeSessions;
  readClaude?: typeof readClaudeTranscript;
  getPendingClaudeSession?: typeof getPendingLocalClaudeSession;
  getActiveClaudeTurn?: (nativeId: string) => { userId: string; hostId: string; turn: TranscriptTurn } | undefined;
  hostSupportsAgy?: typeof hostSupportsAgy;
  getAgentSession?: (userId: string, hostId: string) => AgentSession | null;
  callAgentAgy?: typeof agentAgy;
  listAgy?: typeof listAgyConversations;
  getAcpSession?: typeof acpSessionFor;
  snapshotAcp?: typeof acpSessionSnapshot;
  listAcpSessions?: typeof listAcpSessionsForHost;
  discoverLocalAgy?: typeof discoverLocalAgySessions;
  readLocalAgy?: typeof readLocalAgySessionTranscript;
  discoverRemoteAgy?: typeof discoverRemoteAgySessions;
  readRemoteAgy?: typeof readRemoteAgySessionTranscript;
  listLocalPaseo?: typeof listAllLocalPaseoSessions;
  readLocalPaseo?: typeof readLocalPaseoSessionTranscript;
}

export function inferSessionProvider(sessionId: string): UnifiedSessionProvider {
  if (isPaseoSessionId(sessionId)) return "paseo";
  if (sessionId.startsWith("agy:")) return "agy";
  if (sessionId.startsWith("claude:")) return "claude-code";
  if (sessionId.startsWith(DIRECT_MODEL_ID_PREFIX) || sessionId.startsWith("dm:")) return "direct-model";
  return "codex";
}

export function stripProviderPrefix(sessionId: string, provider: UnifiedSessionProvider): string {
  if (provider === "agy" && sessionId.startsWith("agy:")) return sessionId.slice(4);
  if (provider === "claude-code" && sessionId.startsWith("claude:")) return sessionId.slice(7);
  if (provider === "direct-model") {
    if (sessionId.startsWith(DIRECT_MODEL_ID_PREFIX)) return sessionId.slice(DIRECT_MODEL_ID_PREFIX.length);
    if (sessionId.startsWith("dm:")) return sessionId.slice(3);
  }
  return sessionId;
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : "unavailable";
}

function isOfflineError(error: unknown): boolean {
  return /not connected|offline|unreachable|closed before open|econnrefused/i.test(errMsg(error));
}

export function createDefaultTranscriptReader(deps: TranscriptReaderDeps = {}): UnifiedTranscriptReader {
  const database = deps.database ?? coreDb;
  const resolveHost = deps.getHost ?? getHost;
  const checkDisabled = deps.isHostDisabled ?? isHostDisabled;
  const resolveEnabledProviders = deps.enabledProviders ?? enabledHostProviders;
  const getConnection = deps.getConnection ?? connectionFor;
  const listCodex = deps.listCodexSessions ?? listSessions;
  const readCodex = deps.readCodexSession ?? readSession;
  const getCachedCodex = deps.cachedCodexSession ?? cachedSession;
  const discoverClaude = deps.discoverClaude ?? discoverClaudeSessions;
  const readClaude = deps.readClaude ?? readClaudeTranscript;
  const getPendingClaude = deps.getPendingClaudeSession ?? getPendingLocalClaudeSession;
  const getActiveClaude = deps.getActiveClaudeTurn ?? ((id: string) => activeLocalClaudeTurns.get(id));
  const supportsAgy = deps.hostSupportsAgy ?? hostSupportsAgy;
  const getAgent = deps.getAgentSession ?? agentSessionFor;
  const callAgy = deps.callAgentAgy ?? agentAgy;
  const listAgy = deps.listAgy ?? listAgyConversations;
  const getAcp = deps.getAcpSession ?? acpSessionFor;
  const snapshotAcp = deps.snapshotAcp ?? acpSessionSnapshot;
  const listAcp = deps.listAcpSessions ?? listAcpSessionsForHost;
  const discoverLocalAgy = deps.discoverLocalAgy ?? discoverLocalAgySessions;
  const readLocalAgy = deps.readLocalAgy ?? readLocalAgySessionTranscript;
  const discoverRemoteAgy = deps.discoverRemoteAgy ?? discoverRemoteAgySessions;
  const readRemoteAgy = deps.readRemoteAgy ?? readRemoteAgySessionTranscript;
  const listPaseo = deps.listLocalPaseo ?? listAllLocalPaseoSessions;
  const readPaseo = deps.readLocalPaseo ?? readLocalPaseoSessionTranscript;

  function ownedEnabledHost(userId: string, hostId: string): HostRow {
    const host = resolveHost(userId, hostId);
    if (!host) throw new TranscriptReaderError("not_found", "host not found", 404);
    if (checkDisabled(host.config)) throw new TranscriptReaderError("host_disabled", "host is disabled", 409);
    return host;
  }

  async function readRaw(userId: string, host: HostRow, options: UnifiedReadOptions, maxTurns: number): Promise<RawReadPayload> {
    const sid = options.sessionId;
    const provider = options.provider ?? inferSessionProvider(sid);
    const nativeId = stripProviderPrefix(sid, provider);

    if (provider === "direct-model") return readDirectModelChat(database, userId, nativeId, maxTurns);

    if (provider === "paseo") {
      if (host.config.kind !== "local") {
        throw new TranscriptReaderError("not_found", "Paseo session not found", 404);
      }
      const raw = readPaseo(sid, { turns: maxTurns });
      return {
        backend: "paseo-local", provider: "paseo", sessionId: sid, nativeId, readOnly: true,
        summary: raw.session, turns: raw.turns, warnings: raw.warning ? [raw.warning] : [],
        hasOlder: Boolean(raw.hasOlder),
      };
    }

    if (!resolveEnabledProviders(host.config).includes(provider)) {
      throw new TranscriptReaderError("provider_disabled", `${provider} is disabled for this host`, 409);
    }

    if (provider === "agy") {
      const canonicalId = sid.startsWith("agy:") ? sid : `agy:${nativeId}`;
      const acp = getAcp(userId, host.id, nativeId);
      if (acp) {
        const snap = snapshotAcp(acp);
        return {
          backend: "agy-acp", provider: "agy", sessionId: canonicalId, nativeId, readOnly: true,
          summary: snap.session, turns: snap.turns, warnings: [], hasOlder: false,
        };
      }
      if (host.config.kind === "local") {
        const raw = readLocalAgy(canonicalId, { turns: maxTurns, signal: options.signal });
        return {
          backend: "agy-local", provider: "agy", sessionId: canonicalId, nativeId, readOnly: true,
          summary: raw.session, turns: raw.turns, warnings: raw.warning ? [raw.warning] : [],
          hasOlder: Boolean(raw.hasOlder),
        };
      }
      if (host.config.kind === "ssh") {
        const raw = await readRemoteAgy(host.config, nativeId, { turns: maxTurns, signal: options.signal });
        if (!raw) throw new TranscriptReaderError("not_found", "AGY session not found", 404);
        return {
          backend: "agy-ssh", provider: "agy", sessionId: canonicalId, nativeId, readOnly: true,
          summary: raw.session, turns: raw.turns, warnings: raw.warning ? [raw.warning] : [],
          hasOlder: Boolean(raw.hasOlder),
        };
      }
      if (supportsAgy(host)) {
        const session = getAgent(userId, host.id);
        if (!session) throw new TranscriptReaderError("host_offline", "the agent is not connected", 409);
        try {
          const listed = await listAgy(userId, host, { force: true, includeInternal: true, includeEmpty: true, signal: options.signal });
          const conversation = listed.conversations.find((entry) => entry.conversationId === nativeId);
          if (!conversation) throw new TranscriptReaderError("not_found", "AGY conversation was not found", 404);
          const history = (await callAgy(session, host.id, "history", { conversationId: nativeId, limit: 400 }, 60_000)) as {
            turns?: unknown[]; warning?: string | null;
          };
          const cwd = conversation.workspace;
          return {
            backend: "agy-agent", provider: "agy", sessionId: canonicalId, nativeId, readOnly: true,
            summary: {
              id: conversation.id, title: conversation.title, cwd, nativeProjectId: conversation.nativeProjectId,
              projectId: conversation.projectId, source: "agy", updatedAt: conversation.updatedAt, createdAt: null,
              status: conversation.status, model: null, reasoningEffort: null, preview: conversation.preview,
              liveOwner: null, ownership: "unknown", rolloutPath: null,
            },
            turns: mapAgyHistoryTurns(history.turns, host.id, cwd),
            warnings: history.warning ? [history.warning] : listed.warning ? [listed.warning] : [],
            hasOlder: false,
          };
        } catch (error) {
          if (error instanceof TranscriptReaderError) throw error;
          if (options.signal?.aborted) throw options.signal.reason ?? error;
          const offline = isOfflineError(error);
          throw new TranscriptReaderError(offline ? "host_offline" : "upstream_failed", errMsg(error), offline ? 409 : 502);
        }
      }
      throw new TranscriptReaderError("unsupported_host", "AGY transcript unavailable on this host", 409);
    }

    if (provider === "claude-code") {
      const pending = getPendingClaude(sid);
      if (pending) {
        if (pending.userId !== userId || pending.hostId !== host.id) {
          throw new TranscriptReaderError("not_found", "Claude session not found", 404);
        }
        const active = getActiveClaude(pending.nativeId);
        const ownedActive = active && active.userId === userId && active.hostId === host.id ? active : undefined;
        return {
          backend: "claude-transcript", provider: "claude-code", sessionId: sid, nativeId: pending.nativeId, readOnly: true,
          summary: {
            id: sid, title: pending.title, cwd: pending.cwd, nativeProjectId: null, projectId: null,
            source: "claude-code", updatedAt: null, createdAt: null, status: ownedActive ? "running" : "idle",
            model: null, reasoningEffort: null, preview: null, liveOwner: null, ownership: "unknown", rolloutPath: null,
          },
          turns: ownedActive ? [ownedActive.turn] : [], warnings: [], hasOlder: false,
        };
      }
      if (host.config.kind !== "local" && host.config.kind !== "ssh") {
        throw new TranscriptReaderError("unsupported_host", "Claude Code transcripts are available only for local and SSH hosts", 409);
      }
      const raw = await readClaude(host.config, nativeId, { turns: maxTurns, signal: options.signal });
      return {
        backend: "claude-transcript", provider: "claude-code", sessionId: sid, nativeId, readOnly: true,
        summary: raw.session, turns: raw.turns, warnings: raw.warning ? [raw.warning] : [],
        hasOlder: Boolean(raw.hasOlder),
      };
    }

    const cached = getCachedCodex(host.id, sid);
    if (options.preferCache && !options.fresh && cached && cached.turns.length >= maxTurns) {
      return {
        backend: "codex-cache", provider: "codex", sessionId: sid, nativeId: sid, readOnly: true,
        summary: cached.session, turns: cached.turns, warnings: [], hasOlder: Boolean(cached.hasOlder),
      };
    }
    try {
      const connection = getConnection(userId, host);
      const raw = await readCodex(connection, host.id, sid, {
        turns: maxTurns, fresh: options.fresh ?? false, timelineLimit: options.timelineLimit, signal: options.signal,
      });
      return {
        backend: "codex-rpc", provider: "codex", sessionId: sid, nativeId: sid, readOnly: true,
        summary: raw.session, turns: raw.turns, warnings: raw.warning ? [raw.warning] : [],
        hasOlder: Boolean(raw.hasOlder),
      };
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason ?? error;
      if (cached) {
        return {
          backend: "codex-cache", provider: "codex", sessionId: sid, nativeId: sid, readOnly: true,
          summary: cached.session, turns: cached.turns,
          warnings: ["codex live read unavailable; served cached snapshot"], hasOlder: Boolean(cached.hasOlder),
        };
      }
      throw new TranscriptReaderError(isOfflineError(error) ? "host_offline" : "upstream_failed", errMsg(error), isOfflineError(error) ? 409 : 502);
    }
  }

  return {
    async listSessions(userId: string, options: UnifiedListOptions): Promise<UnifiedListResult> {
      options.signal?.throwIfAborted();
      const host = ownedEnabledHost(userId, options.hostId);
      const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIST_LIMIT), 1), MAX_LIST_LIMIT);
      const needle = options.search?.trim().toLowerCase() ?? "";
      const hostProviders = resolveEnabledProviders(host.config);
      const requested = options.providers
        ? [...new Set(options.providers)]
        : ([
            ...hostProviders,
            ...(host.config.kind === "local" && options.includePaseo !== false ? ["paseo" as const] : []),
            ...(options.includeDirectModel === true ? ["direct-model" as const] : []),
          ] as UnifiedSessionProvider[]);
      const sessions: UnifiedSessionSummary[] = [];
      const warnings: string[] = [];

      if (requested.includes("codex") && hostProviders.includes("codex")) {
        try {
          const result = await listCodex(getConnection(userId, host), {
            limit, search: options.search ?? null, requestTimeoutMs: 12_000, signal: options.signal,
          });
          for (const entry of result.sessions) {
            sessions.push({
              id: entry.id, nativeId: entry.id, provider: "codex", hostId: host.id, backend: "codex-rpc",
              title: entry.title, preview: entry.preview, cwd: entry.cwd, status: entry.status,
              updatedAt: entry.updatedAt, createdAt: entry.createdAt, model: entry.model, readOnly: true, rawSummary: entry,
            });
          }
        } catch (error) {
          warnings.push(`codex: ${errMsg(error)}`);
        }
      }

      if (requested.includes("claude-code") && hostProviders.includes("claude-code") && (host.config.kind === "local" || host.config.kind === "ssh")) {
        try {
          const claude = await discoverClaude(host.config, limit, 10_000);
          for (const entry of claude) {
            sessions.push({
              id: `claude:${entry.nativeId}`, nativeId: entry.nativeId, provider: "claude-code", hostId: host.id,
              backend: "claude-transcript", title: entry.title, preview: entry.preview, cwd: entry.cwd,
              status: entry.status, updatedAt: entry.updatedAt, createdAt: entry.createdAt, model: entry.model,
              readOnly: true, rawSummary: entry,
            });
          }
        } catch (error) {
          warnings.push(`claude-code: ${errMsg(error)}`);
        }
      }

      if (requested.includes("agy") && hostProviders.includes("agy")) {
        const seenAgy = new Set<string>();
        try {
          for (const acp of listAcp(userId, host.id)) {
            const snap = snapshotAcp(acp).session;
            seenAgy.add(snap.id);
            sessions.push({
              id: snap.id, nativeId: stripProviderPrefix(snap.id, "agy"), provider: "agy", hostId: host.id,
              backend: "agy-acp", title: snap.title, preview: snap.preview, cwd: snap.cwd, status: snap.status,
              updatedAt: snap.updatedAt, createdAt: snap.createdAt, model: snap.model, readOnly: true, rawSummary: snap,
            });
          }
          if (host.config.kind === "local") {
            for (const entry of discoverLocalAgy({ limit, includeInternal: options.includeInternal })) {
              if (seenAgy.has(entry.id)) continue;
              sessions.push({
                id: entry.id, nativeId: entry.conversationId, provider: "agy", hostId: host.id,
                backend: "agy-local", title: entry.title, preview: entry.preview, cwd: entry.cwd,
                status: entry.status, updatedAt: entry.updatedAt, createdAt: entry.createdAt, model: entry.model,
                readOnly: true, rawSummary: entry,
              });
            }
          } else if (host.config.kind === "ssh") {
            for (const entry of await discoverRemoteAgy(host.config, { limit, signal: options.signal })) {
              if (seenAgy.has(entry.id)) continue;
              sessions.push({
                id: entry.id, nativeId: entry.conversationId, provider: "agy", hostId: host.id,
                backend: "agy-ssh", title: entry.title, preview: entry.preview, cwd: entry.cwd,
                status: entry.status, updatedAt: entry.updatedAt, createdAt: entry.createdAt, model: entry.model,
                readOnly: true, rawSummary: entry,
              });
            }
          } else if (supportsAgy(host)) {
            if (!getAgent(userId, host.id)) {
              warnings.push("agy: the agent is not connected");
            } else {
              const listed = await listAgy(userId, host, {
                includeInternal: options.includeInternal, includeEmpty: options.includeEmpty, signal: options.signal,
              });
              if (listed.warning) warnings.push(`agy: ${listed.warning}`);
              for (const entry of listed.conversations) {
                if (seenAgy.has(entry.id)) continue;
                sessions.push({
                  id: entry.id, nativeId: entry.conversationId, provider: "agy", hostId: host.id,
                  backend: "agy-agent", title: entry.title, preview: entry.preview || null, cwd: entry.workspace,
                  status: entry.status, updatedAt: entry.updatedAt, createdAt: null, model: null, readOnly: true,
                });
              }
            }
          }
        } catch (error) {
          warnings.push(`agy: ${errMsg(error)}`);
        }
      }

      if (requested.includes("paseo")) {
        if (host.config.kind === "local") {
          try {
            for (const entry of listPaseo({ includeArchived: false })) {
              sessions.push({
                id: entry.id, nativeId: entry.agentId, provider: "paseo", hostId: host.id,
                backend: "paseo-local", title: entry.title, preview: entry.preview, cwd: entry.cwd,
                status: entry.status, updatedAt: entry.updatedAt, createdAt: entry.createdAt, model: entry.model,
                readOnly: true, rawSummary: entry,
              });
            }
          } catch (error) {
            warnings.push(`paseo: ${errMsg(error)}`);
          }
        } else if (options.providers?.includes("paseo")) {
          warnings.push("paseo: only available on local hosts");
        }
      }

      if (requested.includes("direct-model")) {
        try {
          sessions.push(...listDirectModelChats(database, userId, host.id, limit));
        } catch (error) {
          warnings.push(`direct-model: ${errMsg(error)}`);
        }
      }

      const filtered = needle
        ? sessions.filter((s) => `${s.id} ${s.title} ${pathBasenameLabel(s.cwd) ?? ""}`.toLowerCase().includes(needle))
        : sessions;
      filtered.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      return {
        sessions: filtered.slice(0, limit),
        warnings,
        truncated: filtered.length > limit,
      };
    },

    async readSession(userId: string, options: UnifiedReadOptions): Promise<UnifiedTranscriptReadResult> {
      options.signal?.throwIfAborted();
      const host = ownedEnabledHost(userId, options.hostId);
      const maxTurns = Math.min(Math.max(Math.trunc(options.turns ?? DEFAULT_READ_TURNS), 1), MAX_READ_TURNS);
      const raw = await readRaw(userId, host, options, maxTurns);
      const slicedRaw = raw.turns.slice(-maxTurns);
      const fallbackTs = normalizeEpoch(raw.summary.updatedAt ?? raw.summary.createdAt);
      const normTurns = normalizeTurns(slicedRaw, fallbackTs, {
        includeToolOutput: options.includeToolOutput === true,
        maxTextChars: options.maxTextChars ?? 0,
        maxOutputChars: options.maxOutputChars ?? DEFAULT_TOOL_OUTPUT_CHARS,
      });
      const redact = options.redact === true;
      const turns = redact
        ? redactTranscriptTurns(normTurns, {
            maxTextChars: options.maxTextChars ?? 0,
            maxOutputChars: options.maxOutputChars ?? DEFAULT_TOOL_OUTPUT_CHARS,
          })
        : normTurns;
      return {
        hostId: host.id,
        sessionId: raw.sessionId,
        nativeId: raw.nativeId,
        provider: raw.provider,
        backend: raw.backend,
        title: redact ? redactSensitiveText(raw.summary.title, 200) : raw.summary.title,
        preview: raw.summary.preview ? (redact ? redactSensitiveText(raw.summary.preview, 500) : raw.summary.preview) : null,
        status: raw.summary.status,
        cwd: redact ? pathBasenameLabel(raw.summary.cwd) : raw.summary.cwd,
        updatedAt: normalizeEpoch(raw.summary.updatedAt),
        createdAt: normalizeEpoch(raw.summary.createdAt),
        readOnly: raw.readOnly,
        turns,
        ...(redact ? {} : { rawTurns: slicedRaw, rawSummary: raw.summary }),
        warnings: redact ? raw.warnings.map((w) => redactSensitiveText(w, 240)) : raw.warnings,
        truncated: raw.turns.length > maxTurns,
        hasOlder: raw.hasOlder || raw.turns.length > maxTurns,
        redacted: redact,
      };
    },
  };
}
