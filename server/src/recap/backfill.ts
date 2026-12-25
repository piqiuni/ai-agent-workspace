import type { DatabaseSync } from "node:sqlite";
import { agentHostState } from "../agents.js";
import { db as coreDb } from "../db/core.js";
import { getHost } from "../db.js";
import { isHostDisabled } from "../hostDisabled.js";
import { enabledHostProviders } from "../hostProviderEnablement.js";
import { latestProviderProbe } from "../provider-probe.js";
import { projectHostConnectivity } from "../hostReachability.js";
import { observedConnectionFor } from "../hub.js";
import { redactSensitiveText } from "../sessions/redaction.js";
import { peekHostTelemetry } from "../telemetry.js";
import { collectRecapWindow, type RecapCollectorDeps } from "./collector.js";
import { aggregateExecutorUsage, type ModelChatInvoker } from "./directModelExecutor.js";
import type { RecapExecutor } from "./executor.js";
import { composeRecapMarkdown, stripRecapMarkers } from "./markdown.js";
import { tryAutoMirrorDocument, type MirrorSyncResult } from "./mirror.js";
import { recordClaimStatusIfPresent } from "./scheduler.js";
import {
  computeLastTurnDigest,
  computeMeetingDigest,
  executorLabel,
  resolveRecapExecutor,
  sanitizeMicroSummary,
} from "./service.js";
import {
  createRecapRun,
  ensureRecapSchema,
  finishRecapRun,
  getMicroSummary,
  getRecapDocument,
  getRecapSettings,
  listRecapDocuments,
  saveRecapDocumentWithRevision,
  upsertMicroSummary,
  validatePeriodKey,
  validatePeriodKind,
  type RecapCoverageSnapshot,
  type RecapDocumentRecord,
  type RecapDocumentStatus,
  type RecapExecutorDescriptor,
  type RecapExecutorUsage,
  type RecapMicroSummary,
  type RecapModelCallUsage,
  type RecapPeriodKind,
  type RecapRunRecord,
} from "./store.js";
import { RecapDomainError } from "./types.js";

export interface BackfillHostRef {
  hostId: string;
  hostName: string;
  previousStatus: "offline" | "error";
  reason?: string;
}

export interface BackfillCandidate {
  periodKind: RecapPeriodKind;
  periodKey: string;
  documentRevision: number;
  documentStatus: RecapDocumentStatus;
  missingHosts: BackfillHostRef[];
  recoveredHosts: BackfillHostRef[];
  updatedAt: number;
}

export interface BackfillRecapDeps {
  database?: DatabaseSync;
  collectorDeps?: RecapCollectorDeps;
  executor?: RecapExecutor;
  directModelExecutor?: RecapExecutor;
  modelChatInvoker?: ModelChatInvoker;
  now?: () => number;
  checkHostOnline?: (userId: string, hostId: string) => boolean;
}

export interface BackfillRecapResult {
  outcome: "succeeded" | "partial" | "unknown";
  run: RecapRunRecord;
  document: RecapDocumentRecord | null;
  mirrorStatus?: MirrorSyncResult | null;
  recoveredHostIds: string[];
  stillMissingHostIds: string[];
  cacheHits: number;
  cacheMisses: number;
}

/** Passive check: never lazily opens SSH connections; ignores stale telemetry when offline. */
export function defaultCheckHostOnline(userId: string, hostId: string): boolean {
  const host = getHost(userId, hostId);
  if (!host || isHostDisabled(host.config)) return false;
  if (host.config.kind === "local") return true;
  if (host.config.kind === "agent") {
    return agentHostState(userId, host.id).state === "online";
  }
  const live = observedConnectionFor(userId, host.id);
  const providers = enabledHostProviders(host.config);
  const probes = providers.map((provider) => latestProviderProbe(userId, host.id, provider));
  const telemetry = peekHostTelemetry(userId, host.id);
  const connectivity = projectHostConnectivity({
    kind: host.config.kind,
    enabled: host.config.enabled,
    providers,
    connectionStatus: live?.state.status ?? "offline",
    errorKind: live?.state.errorKind ?? null,
    telemetry,
    providerProbes: probes,
  });
  if (live?.state.status === "online") return true;
  return connectivity.hostReachable && telemetry?.status === "fresh" && live?.state.status !== "auth-required";
}

export function getBackfillableRecaps(
  userId: string,
  options: {
    database?: DatabaseSync;
    limit?: number;
    checkHostOnline?: (userId: string, hostId: string) => boolean;
  } = {},
): BackfillCandidate[] {
  const database = options.database ?? coreDb;
  const checkOnline = options.checkHostOnline ?? defaultCheckHostOnline;
  ensureRecapSchema(database);

  const docs = listRecapDocuments(userId, { limit: options.limit ?? 30 }, database);
  const onlineCache = new Map<string, boolean>();
  const isOnline = (hostId: string): boolean => {
    let cached = onlineCache.get(hostId);
    if (cached === undefined) {
      cached = checkOnline(userId, hostId);
      onlineCache.set(hostId, cached);
    }
    return cached;
  };

  const candidates: BackfillCandidate[] = [];
  for (const doc of docs) {
    if (doc.status !== "partial") continue;
    const missingHosts: BackfillHostRef[] = doc.coverage.hostCoverage
      .filter((h) => h.status === "offline" || h.status === "error")
      .map((h) => ({
        hostId: h.hostId,
        hostName: h.hostName,
        previousStatus: h.status as "offline" | "error",
        ...(h.reason ? { reason: h.reason } : {}),
      }));
    if (missingHosts.length === 0) continue;
    const recoveredHosts = missingHosts.filter((h) => isOnline(h.hostId));
    if (recoveredHosts.length === 0) continue;
    candidates.push({
      periodKind: doc.periodKind,
      periodKey: doc.periodKey,
      documentRevision: doc.revision,
      documentStatus: doc.status,
      missingHosts,
      recoveredHosts,
      updatedAt: doc.updatedAt,
    });
  }
  return candidates;
}

/**
 * Incrementally backfill a partial recap: reuses cached micro-summaries for unchanged sessions,
 * collects newly recovered hosts, merges coverage, preserves personal notes, and records a revision diff.
 */
export async function backfillRecap(
  userId: string,
  periodKindRaw: unknown,
  periodKeyRaw: unknown,
  deps: BackfillRecapDeps = {},
): Promise<BackfillRecapResult> {
  const database = deps.database ?? coreDb;
  const nowFn = deps.now ?? (() => Date.now());
  ensureRecapSchema(database);

  const periodKind = validatePeriodKind(periodKindRaw);
  if (periodKind !== "daily") {
    throw new RecapDomainError("validation_failed", "Only periodKind 'daily' supports backfill currently", 400);
  }
  const periodKey = validatePeriodKey(periodKind, periodKeyRaw);
  const existing = getRecapDocument(userId, periodKind, periodKey, database);
  if (!existing) {
    throw new RecapDomainError("not_found", "Recap document not found", 404);
  }

  const prevMissingIds = new Set(
    existing.coverage.hostCoverage
      .filter((h) => h.status === "offline" || h.status === "error")
      .map((h) => h.hostId),
  );
  const settings = getRecapSettings(userId, database);
  const executor = resolveRecapExecutor(settings, deps);
  const run = createRecapRun(userId, periodKind, periodKey, database, nowFn());
  let cacheHits = 0;
  let cacheMisses = 0;
  const runUsageEntries: RecapModelCallUsage[] = [];
  const onUsage = (entry: RecapModelCallUsage): void => {
    runUsageEntries.push(entry);
  };

  try {
    const preview = await collectRecapWindow(
      userId,
      periodKey,
      existing.scope,
      existing.timeZone,
      existing.cutoverHour,
      { database, ...deps.collectorDeps },
    );

    const microSummaries: RecapMicroSummary[] = [];
    for (const session of preview.sessions) {
      const digest = computeLastTurnDigest(session);
      const cached = getMicroSummary(userId, session.identityKey, periodKey, database);
      if (cached && cached.lastTurnDigest === digest) {
        cacheHits += 1;
        microSummaries.push(cached.summary);
        continue;
      }
      cacheMisses += 1;
      const produced = await executor.summarizeSessionMicro({
        userId,
        periodKey,
        session,
        lastTurnDigest: digest,
        settings,
        onUsage,
      });
      const clean = sanitizeMicroSummary(produced, session, digest);
      upsertMicroSummary(userId, periodKey, digest, clean, database, nowFn());
      microSummaries.push(clean);
    }

    const meetingDigests = preview.meetings.map(computeMeetingDigest);
    const recoveredHostIds = preview.hostCoverage
      .filter((h) => prevMissingIds.has(h.hostId) && h.status === "collected")
      .map((h) => h.hostId);
    const stillMissingHostIds = preview.hostCoverage
      .filter((h) => h.status === "offline" || h.status === "error")
      .map((h) => h.hostId);
    const hasCoverageGap = stillMissingHostIds.length > 0 || preview.warnings.length > 0;

    const coverage: RecapCoverageSnapshot = {
      windowStartIso: preview.window.windowStartIso,
      windowEndIso: preview.window.windowEndIso,
      durationHours: preview.window.durationHours,
      hostCoverage: preview.hostCoverage,
      breakdown: preview.breakdown,
      warnings: preview.warnings,
    };

    let generatedBody: string;
    let docStatus: RecapDocumentStatus;
    let usedExecutor: RecapExecutorDescriptor;
    let sessionId: string | null = null;

    if (preview.breakdown.totalItems === 0) {
      docStatus = hasCoverageGap ? "partial" : "empty";
      generatedBody = [
        `## ${periodKey}`,
        "",
        "No matching sessions or meetings were found in this time window.",
      ].join("\n");
      usedExecutor = { ...existing.executor, readOnly: true, sessionId: null };
    } else {
      const synthesis = await executor.synthesizeRecap({
        userId,
        periodKind,
        periodKey,
        window: preview.window,
        scope: existing.scope,
        hostCoverage: preview.hostCoverage,
        breakdown: preview.breakdown,
        microSummaries,
        meetings: meetingDigests,
        promptTemplate: settings.promptTemplate,
        settings,
        warnings: preview.warnings,
        onUsage,
      });
      sessionId = synthesis.sessionId ?? synthesis.executor.sessionId ?? null;
      usedExecutor = { ...synthesis.executor, readOnly: true, sessionId };

      if (synthesis.outcome === "unknown") {
        const finished = finishRecapRun(
          userId,
          run.id,
          {
            status: "unknown",
            error: synthesis.error ?? "Backfill synthesis outcome is unknown",
            sessionId,
            cacheHits,
            cacheMisses,
            finishedAt: nowFn(),
          },
          database,
        );
        return {
          outcome: "unknown",
          run: finished,
          document: existing,
          recoveredHostIds,
          stillMissingHostIds,
          cacheHits,
          cacheMisses,
        };
      }

      docStatus = hasCoverageGap ? "partial" : "ready";
      generatedBody = stripRecapMarkers(redactSensitiveText(synthesis.markdown.trim()));
      if (!generatedBody) {
        throw new RecapDomainError("empty_recap_output", "Recap executor returned empty Markdown", 502);
      }
    }

    let aggregatedUsage: RecapExecutorUsage | null = usedExecutor.usage ?? null;
    if (runUsageEntries.length > 0) {
      aggregatedUsage = aggregateExecutorUsage(runUsageEntries, {
        endpointId: usedExecutor.endpointId ?? settings.directModel?.synthesisEndpointId ?? settings.directModel?.endpointId ?? null,
        model: usedExecutor.model ?? settings.directModel?.synthesisModel ?? null,
        microModel: usedExecutor.microModel ?? settings.directModel?.microModel ?? null,
        synthesisModel: usedExecutor.synthesisModel ?? settings.directModel?.synthesisModel ?? null,
      });
      usedExecutor = { ...usedExecutor, usage: aggregatedUsage };
    }

    const finishedAt = nowFn();
    const revision = existing.revision + 1;
    const fullMarkdown = composeRecapMarkdown({
      frontmatter: {
        period: periodKey,
        periodKind,
        timeZone: existing.timeZone,
        cutoverHour: existing.cutoverHour,
        scopeMode: existing.scope.mode,
        status: docStatus,
        revision,
        executor: executorLabel(usedExecutor),
        hosts: preview.hostCoverage.filter((h) => h.status === "collected").map((h) => h.hostName),
        generatedAt: new Date(finishedAt).toISOString(),
      },
      generatedBody,
      notesBody: existing.notesMarkdown,
    });

    const document = saveRecapDocumentWithRevision(
      {
        userId,
        periodKind,
        periodKey,
        timeZone: existing.timeZone,
        cutoverHour: existing.cutoverHour,
        scope: existing.scope,
        coverage,
        executor: usedExecutor,
        generatedMarkdown: generatedBody,
        notesMarkdown: existing.notesMarkdown,
        fullMarkdown,
        status: docStatus,
        reason: "backfill",
        now: finishedAt,
      },
      database,
    );

    const mirrorStatus = tryAutoMirrorDocument(userId, document, database);

    const runStatus = hasCoverageGap ? "partial" : "succeeded";
    const finished = finishRecapRun(
      userId,
      run.id,
      { status: runStatus, sessionId, cacheHits, cacheMisses, usage: aggregatedUsage, finishedAt },
      database,
    );
    recordClaimStatusIfPresent(userId, periodKind, periodKey, runStatus, finished.id, database, finishedAt);

    return {
      outcome: runStatus,
      run: finished,
      document,
      mirrorStatus,
      recoveredHostIds,
      stillMissingHostIds,
      cacheHits,
      cacheMisses,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Recap backfill failed";
    finishRecapRun(
      userId,
      run.id,
      { status: "failed", error: message, cacheHits, cacheMisses, finishedAt: nowFn() },
      database,
    );
    throw error;
  }
}
