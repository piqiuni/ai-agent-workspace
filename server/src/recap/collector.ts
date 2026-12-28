import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { listHosts, listWorkspaces, type HostConfig, type HostRow, type WorkspaceRow } from "../db.js";
import { isHostDisabled } from "../hostDisabled.js";
import {
  backfillLegacyProvenance,
  classifySessionOrigin,
  DIRECT_MODEL_HOST_ID,
  listSessionProvenance,
  type SessionProvenanceRecord,
} from "../sessions/provenance.js";
import { redactSensitiveText, redactTranscriptTurns } from "../sessions/redaction.js";
import { createDefaultTranscriptReader, TranscriptReaderError } from "../sessions/transcriptReader.js";
import {
  listDirectModelChats,
  normalizeTurns,
  readDirectModelChat,
} from "../sessions/transcriptReaderAdapters.js";
import type {
  UnifiedSessionProvider,
  UnifiedTranscriptReader,
  UnifiedTranscriptReadResult,
} from "../sessions/transcriptReaderTypes.js";
import {
  buildCollectedSession,
  collectMeetingsInWindow,
  isOfflineMessage,
  matchWorkspaceId,
  sliceTurnsForWindow,
} from "./collectorHelpers.js";
import { computeDayWindow } from "./timeWindow.js";
import {
  normalizeRecapScope,
  type CollectedRecapSession,
  type RecapCollectionPreview,
  type RecapHostCoverage,
  type RecapScopeConfig,
  type RecapSourceBreakdown,
} from "./types.js";

const HOST_PROVIDERS: readonly UnifiedSessionProvider[] = ["codex", "claude-code", "agy", "paseo"];
const DEFAULT_MAX_SESSIONS_PER_HOST = 200;
const DEFAULT_MAX_TURNS_PER_SESSION = 200;
const DEFAULT_MAX_MEETINGS = 100;

export interface RecapCollectorDeps {
  database?: DatabaseSync;
  reader?: UnifiedTranscriptReader;
  listHosts?: (userId: string) => HostRow[];
  listWorkspaces?: (userId: string) => WorkspaceRow[];
  isHostDisabled?: (config: HostConfig) => boolean;
  autoBackfill?: boolean;
  maxSessionsPerHost?: number;
  maxTurnsPerSession?: number;
  maxMeetings?: number;
}

export async function collectRecapWindow(
  userId: string,
  dateKey: string,
  rawScope: Partial<RecapScopeConfig> | RecapScopeConfig | undefined,
  timeZone: string,
  cutoverHour = 0,
  deps: RecapCollectorDeps = {},
): Promise<RecapCollectionPreview> {
  const window = computeDayWindow(dateKey, timeZone, cutoverHour);
  const scope = normalizeRecapScope(rawScope);
  const database = deps.database ?? coreDb;
  const reader = deps.reader ?? createDefaultTranscriptReader({ database });
  const getHosts = deps.listHosts ?? listHosts;
  const getWorkspaces = deps.listWorkspaces ?? listWorkspaces;
  const checkDisabled = deps.isHostDisabled ?? isHostDisabled;
  const maxSessionsPerHost = Math.max(1, Math.min(deps.maxSessionsPerHost ?? DEFAULT_MAX_SESSIONS_PER_HOST, 200));
  const maxTurnsPerSession = Math.max(1, Math.min(deps.maxTurnsPerSession ?? DEFAULT_MAX_TURNS_PER_SESSION, 500));
  const maxMeetings = Math.max(1, Math.min(deps.maxMeetings ?? DEFAULT_MAX_MEETINGS, 200));

  if (deps.autoBackfill !== false) {
    backfillLegacyProvenance(userId, database);
  }
  const preloaded = new Map<string, SessionProvenanceRecord>();
  for (const record of listSessionProvenance(userId, { limit: 5000 }, database)) {
    preloaded.set(record.identityKey, record);
  }

  const workspacesByHost = new Map<string, WorkspaceRow[]>();
  for (const ws of getWorkspaces(userId)) {
    const bucket = workspacesByHost.get(ws.hostId) ?? [];
    bucket.push(ws);
    workspacesByHost.set(ws.hostId, bucket);
  }

  const hostCoverage: RecapHostCoverage[] = [];
  const sessions: CollectedRecapSession[] = [];
  const warnings: string[] = [];
  const breakdown: RecapSourceBreakdown = {
    sovrelCli: 0,
    directModels: 0,
    meetings: 0,
    externalSessions: 0,
    totalSessions: 0,
    totalItems: 0,
    excludedRecapSelf: 0,
    excludedSideChats: 0,
    excludedByFilter: 0,
    approximateCount: 0,
  };

  const allowedProviderSet = scope.providers.length > 0 ? new Set(scope.providers) : null;
  const excludeHostSet = new Set(scope.excludeHostIds);
  const excludeWorkspaceSet = new Set(scope.excludeWorkspaceIds);
  const selectedHostSet = scope.hostIds !== null ? new Set(scope.hostIds) : null;
  const wantHostSessions = scope.mode === "all_hosts" || scope.includeSovrelCli;
  const requestedHostProviders = HOST_PROVIDERS.filter(
    (p) => !allowedProviderSet || allowedProviderSet.has(p),
  );

  for (const host of getHosts(userId)) {
    const hostName = host.config.name || host.id;
    if (excludeHostSet.has(host.id)) {
      hostCoverage.push({ hostId: host.id, hostName, status: "excluded", sessionCount: 0, approximateCount: 0, reason: "host_excluded" });
      continue;
    }
    if (selectedHostSet && !selectedHostSet.has(host.id)) {
      hostCoverage.push({ hostId: host.id, hostName, status: "excluded", sessionCount: 0, approximateCount: 0, reason: "not_selected" });
      continue;
    }
    if (checkDisabled(host.config)) {
      hostCoverage.push({ hostId: host.id, hostName, status: "excluded", sessionCount: 0, approximateCount: 0, reason: "host_disabled" });
      continue;
    }
    if (!wantHostSessions || requestedHostProviders.length === 0) {
      hostCoverage.push({ hostId: host.id, hostName, status: "excluded", sessionCount: 0, approximateCount: 0, reason: "source_disabled" });
      continue;
    }

    const coverage: RecapHostCoverage = {
      hostId: host.id,
      hostName,
      status: "collected",
      sessionCount: 0,
      approximateCount: 0,
    };

    try {
      const listed = await reader.listSessions(userId, {
        hostId: host.id,
        limit: maxSessionsPerHost,
        providers: requestedHostProviders,
        includePaseo: requestedHostProviders.includes("paseo"),
        includeDirectModel: false,
      });

      for (const w of listed.warnings) {
        warnings.push(`${hostName}: ${redactSensitiveText(w, 240)}`);
      }
      if (listed.sessions.length === 0 && listed.warnings.length > 0) {
        const joined = listed.warnings.join("; ");
        coverage.status = isOfflineMessage(joined) ? "offline" : "error";
        coverage.reason = coverage.status === "offline" ? "host_offline" : "provider_error";
        coverage.error = redactSensitiveText(joined, 240);
        hostCoverage.push(coverage);
        continue;
      }

      for (const summary of listed.sessions) {
        if (allowedProviderSet && !allowedProviderSet.has(summary.provider)) {
          breakdown.excludedByFilter += 1;
          continue;
        }
        const workspaceId = matchWorkspaceId(workspacesByHost, host.id, summary.cwd);
        if (workspaceId && excludeWorkspaceSet.has(workspaceId)) {
          breakdown.excludedByFilter += 1;
          continue;
        }
        const classified = classifySessionOrigin(userId, {
          provider: summary.provider,
          hostId: host.id,
          nativeId: summary.nativeId,
          preloaded,
        }, database);
        if (classified.origin === "recap_self" && scope.excludeRecapSelf) {
          breakdown.excludedRecapSelf += 1;
          continue;
        }
        if (classified.sourceKind === "side_chat" && scope.excludeSideChats) {
          breakdown.excludedSideChats += 1;
          continue;
        }
        if (scope.mode === "sovrel_only" && classified.origin === "external") {
          continue;
        }
        // Only skip sessions whose last update strictly precedes windowStartMs;
        // multi-day sessions continuing later may still have turns in this window.
        if (summary.updatedAt !== null && summary.updatedAt < window.windowStartMs) {
          continue;
        }

        let readResult: UnifiedTranscriptReadResult;
        try {
          readResult = await reader.readSession(userId, {
            hostId: host.id,
            sessionId: summary.id,
            provider: summary.provider,
            turns: maxTurnsPerSession,
            redact: true,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "unavailable";
          warnings.push(`${hostName}/${summary.id}: ${redactSensitiveText(msg, 200)}`);
          continue;
        }

        const sliced = sliceTurnsForWindow(readResult.turns, readResult.updatedAt ?? summary.updatedAt, window);
        if (!sliced.includeSession) continue;

        sessions.push(
          buildCollectedSession(
            summary, readResult, hostName,
            classified.origin, classified.sourceKind, workspaceId, sliced,
          ),
        );
        coverage.sessionCount += 1;
        if (sliced.approximate) {
          coverage.approximateCount += 1;
          breakdown.approximateCount += 1;
        }
        if (classified.origin === "external") breakdown.externalSessions += 1;
        else breakdown.sovrelCli += 1;
      }
    } catch (error) {
      const msg = redactSensitiveText(error instanceof Error ? error.message : "unavailable", 240);
      if (error instanceof TranscriptReaderError && error.code === "host_disabled") {
        coverage.status = "excluded";
        coverage.reason = "host_disabled";
        coverage.error = msg;
      } else if (
        (error instanceof TranscriptReaderError && error.code === "host_offline") ||
        isOfflineMessage(msg)
      ) {
        coverage.status = "offline";
        coverage.reason = "host_offline";
        coverage.error = msg;
      } else {
        coverage.status = "error";
        coverage.reason = error instanceof TranscriptReaderError ? error.code : "upstream_failed";
        coverage.error = msg;
      }
    }
    hostCoverage.push(coverage);
  }

  if (scope.includeDirectModels && (!allowedProviderSet || allowedProviderSet.has("direct-model"))) {
    const dmSummaries = listDirectModelChats(database, userId, DIRECT_MODEL_HOST_ID, maxSessionsPerHost);
    for (const summary of dmSummaries) {
      const classified = classifySessionOrigin(userId, {
        provider: "direct-model",
        hostId: DIRECT_MODEL_HOST_ID,
        nativeId: summary.nativeId,
        preloaded,
      }, database);
      if (classified.origin === "recap_self" && scope.excludeRecapSelf) {
        breakdown.excludedRecapSelf += 1;
        continue;
      }
      if (classified.sourceKind === "side_chat" && scope.excludeSideChats) {
        breakdown.excludedSideChats += 1;
        continue;
      }
      if (summary.updatedAt !== null && summary.updatedAt < window.windowStartMs) continue;
      let raw;
      try {
        raw = readDirectModelChat(database, userId, summary.nativeId, maxTurnsPerSession);
      } catch {
        continue;
      }
      const normTurns = normalizeTurns(raw.turns, raw.summary.updatedAt ?? raw.summary.createdAt, {
        includeToolOutput: false,
        maxTextChars: 0,
        maxOutputChars: 0,
      });
      const redactedTurns = redactTranscriptTurns(normTurns, { maxTextChars: 0, maxOutputChars: 0 });
      const sliced = sliceTurnsForWindow(redactedTurns, raw.summary.updatedAt ?? summary.updatedAt, window);
      if (!sliced.includeSession) continue;

      const syntheticRead: UnifiedTranscriptReadResult = {
        hostId: DIRECT_MODEL_HOST_ID,
        sessionId: raw.sessionId,
        nativeId: raw.nativeId,
        provider: "direct-model",
        backend: "direct-model-sqlite",
        title: redactSensitiveText(raw.summary.title, 200),
        preview: raw.summary.preview ? redactSensitiveText(raw.summary.preview, 300) : null,
        status: raw.summary.status,
        cwd: null,
        updatedAt: raw.summary.updatedAt,
        createdAt: raw.summary.createdAt,
        readOnly: true,
        turns: redactedTurns,
        warnings: [],
        truncated: false,
        hasOlder: raw.hasOlder,
        redacted: true,
      };
      sessions.push(
        buildCollectedSession(
          summary, syntheticRead, "Direct Models",
          classified.origin, classified.sourceKind, null, sliced,
        ),
      );
      breakdown.directModels += 1;
      if (sliced.approximate) breakdown.approximateCount += 1;
    }
  }

  const meetings = scope.includeMeetings
    ? collectMeetingsInWindow(database, userId, window, maxMeetings)
    : [];
  breakdown.meetings = meetings.length;
  breakdown.totalSessions = sessions.length;
  breakdown.totalItems = sessions.length + meetings.length;
  sessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.identityKey.localeCompare(b.identityKey));

  return { window, scope, breakdown, hostCoverage, sessions, meetings, warnings };
}
