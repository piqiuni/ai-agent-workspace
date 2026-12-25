import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { redactSensitiveText } from "../sessions/redaction.js";
import { collectRecapWindow, type RecapCollectorDeps } from "./collector.js";
import {
  aggregateExecutorUsage,
  createDirectModelRecapExecutor,
  type ModelChatInvoker,
} from "./directModelExecutor.js";
import {
  createDefaultRecapExecutor,
  type RecapExecutor,
  type RecapMeetingDigest,
} from "./executor.js";
import { tryAutoMirrorDocument, type MirrorSyncResult } from "./mirror.js";
import {
  composeRecapMarkdown,
  computeLineDiff,
  stripRecapMarkers,
  type RecapLineDiff,
} from "./markdown.js";
import {
  createRecapRun,
  ensureRecapSchema,
  finishRecapRun,
  getMicroSummary,
  getRecapDocument,
  getRecapSettings,
  listRecapDocuments,
  listRecapRevisions,
  listRecapRuns,
  MAX_NOTES_MARKDOWN_CHARS,
  normalizeRecapSettings,
  saveRecapDocumentWithRevision,
  saveRecapSettings,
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
  type RecapRevisionRecord,
  type RecapRunRecord,
  type RecapSettings,
} from "./store.js";
import {
  RecapDomainError,
  type CollectedRecapMeeting,
  type CollectedRecapSession,
} from "./types.js";

export interface RecapServiceDeps {
  database?: DatabaseSync;
  collectorDeps?: RecapCollectorDeps;
  executor?: RecapExecutor;
  directModelExecutor?: RecapExecutor;
  modelChatInvoker?: ModelChatInvoker;
  now?: () => number;
  checkHostOnline?: (userId: string, hostId: string) => boolean;
}

export interface RecapRevisionView extends RecapRevisionRecord {
  diff: RecapLineDiff;
}

export interface GenerateDailyRecapResult {
  outcome: "succeeded" | "partial" | "unknown";
  run: RecapRunRecord;
  document: RecapDocumentRecord | null;
  mirrorStatus?: MirrorSyncResult | null;
}

export interface UpdateRecapNotesResult {
  document: RecapDocumentRecord;
  mirrorStatus: MirrorSyncResult | null;
}

export function computeLastTurnDigest(session: CollectedRecapSession): string {
  const payload = {
    identityKey: session.identityKey,
    turnCount: session.turnCount,
    totalTurnsInSession: session.totalTurnsInSession,
    updatedAt: session.updatedAt,
    turns: session.turns.map((turn) => ({
      id: turn.id,
      startedAt: turn.startedAt,
      completedAt: turn.completedAt,
      items: turn.items.map((item) => ({
        role: item.role ?? "",
        type: item.type,
        name: item.name ?? "",
        status: item.status ?? "",
        text: item.text ?? "",
      })),
    })),
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex").slice(0, 24);
}

export function computeMeetingDigest(meeting: CollectedRecapMeeting): RecapMeetingDigest {
  const summarySource = meeting.summaryText || meeting.transcriptExcerpt || meeting.title;
  return {
    id: meeting.id,
    title: redactSensitiveText(meeting.title, 160),
    segmentCount: meeting.segmentCount,
    summary: redactSensitiveText(summarySource, 320),
    durationMs: meeting.durationMs,
  };
}

export function sanitizeMicroSummary(raw: RecapMicroSummary, fallback: CollectedRecapSession, digest: string): RecapMicroSummary {
  return {
    identityKey: fallback.identityKey,
    sessionId: fallback.sessionId,
    hostId: fallback.hostId,
    hostName: redactSensitiveText(raw.hostName || fallback.hostName, 80),
    provider: fallback.provider,
    origin: fallback.origin,
    title: redactSensitiveText(raw.title || fallback.title, 160),
    turnCount: fallback.turnCount,
    lastTurnDigest: digest,
    summary: redactSensitiveText(raw.summary || "", 480),
    keyActions: (Array.isArray(raw.keyActions) ? raw.keyActions : []).slice(0, 8).map((a) => redactSensitiveText(a, 160)),
    topics: (Array.isArray(raw.topics) ? raw.topics : []).slice(0, 8).map((t) => redactSensitiveText(t, 80)),
    openLoops: (Array.isArray(raw.openLoops) ? raw.openLoops : []).slice(0, 6).map((l) => redactSensitiveText(l, 160)),
    cwdLabel: fallback.cwdLabel,
    timestampApproximate: fallback.timestampApproximate,
  };
}

export function executorLabel(desc: RecapExecutorDescriptor): string {
  const parts = [desc.kind, desc.provider, ...(desc.model ? [desc.model] : [])];
  return parts.join(":");
}

export function getRecapSettingsView(userId: string, deps: RecapServiceDeps = {}): RecapSettings {
  return getRecapSettings(userId, deps.database ?? coreDb);
}

export function saveRecapSettingsView(
  userId: string,
  raw: unknown,
  deps: RecapServiceDeps = {},
): RecapSettings {
  const now = deps.now?.() ?? Date.now();
  return saveRecapSettings(userId, raw, deps.database ?? coreDb, now);
}

export function listRecapDocumentViews(
  userId: string,
  options: { periodKind?: string; limit?: number } = {},
  deps: RecapServiceDeps = {},
): RecapDocumentRecord[] {
  const periodKind = options.periodKind ? validatePeriodKind(options.periodKind) : undefined;
  return listRecapDocuments(
    userId,
    { ...(periodKind ? { periodKind } : {}), ...(options.limit ? { limit: options.limit } : {}) },
    deps.database ?? coreDb,
  );
}

export function getRecapDocumentView(
  userId: string,
  periodKindRaw: unknown,
  periodKeyRaw: unknown,
  deps: RecapServiceDeps = {},
): RecapDocumentRecord {
  const periodKind = validatePeriodKind(periodKindRaw);
  const periodKey = validatePeriodKey(periodKind, periodKeyRaw);
  const doc = getRecapDocument(userId, periodKind, periodKey, deps.database ?? coreDb);
  if (!doc) throw new RecapDomainError("not_found", "Recap document not found", 404);
  return doc;
}

export function listRecapRevisionViews(
  userId: string,
  periodKindRaw: unknown,
  periodKeyRaw: unknown,
  limit = 30,
  deps: RecapServiceDeps = {},
): RecapRevisionView[] {
  const periodKind = validatePeriodKind(periodKindRaw);
  const periodKey = validatePeriodKey(periodKind, periodKeyRaw);
  const database = deps.database ?? coreDb;
  const doc = getRecapDocument(userId, periodKind, periodKey, database);
  if (!doc) throw new RecapDomainError("not_found", "Recap document not found", 404);
  return listRecapRevisions(userId, periodKind, periodKey, limit, database).map((rev) => ({
    ...rev,
    diff: computeLineDiff(rev.previousMarkdown, rev.nextMarkdown),
  }));
}

export function listRecapRunViews(
  userId: string,
  options: { periodKey?: string; limit?: number } = {},
  deps: RecapServiceDeps = {},
): RecapRunRecord[] {
  return listRecapRuns(userId, options, deps.database ?? coreDb);
}

export function resolveRecapExecutor(
  settings: RecapSettings,
  deps: Pick<RecapServiceDeps, "database" | "executor" | "directModelExecutor" | "modelChatInvoker" | "now"> = {},
): RecapExecutor {
  const database = deps.database ?? coreDb;
  const nowFn = deps.now ?? (() => Date.now());
  return settings.executorKind === "direct-model"
    ? (deps.directModelExecutor ?? createDirectModelRecapExecutor({
        database,
        invoker: deps.modelChatInvoker,
        now: nowFn,
      }))
    : (deps.executor ?? createDefaultRecapExecutor());
}

export async function generateDailyRecap(
  userId: string,
  dateKeyRaw: unknown,
  options: { overrides?: unknown } = {},
  deps: RecapServiceDeps = {},
): Promise<GenerateDailyRecapResult> {
  const database = deps.database ?? coreDb;
  const nowFn = deps.now ?? (() => Date.now());
  ensureRecapSchema(database);

  const periodKind: RecapPeriodKind = "daily";
  const periodKey = validatePeriodKey(periodKind, dateKeyRaw);
  const baseSettings = getRecapSettings(userId, database);
  const settings = options.overrides
    ? normalizeRecapSettings(options.overrides, baseSettings)
    : baseSettings;
  const executor = resolveRecapExecutor(settings, deps);

  const run = createRecapRun(userId, periodKind, periodKey, database, nowFn());
  let cacheHits = 0;
  let cacheMisses = 0;
  const runUsageEntries: RecapModelCallUsage[] = [];
  const onUsage = (entry: RecapModelCallUsage): void => {
    runUsageEntries.push(entry);
  };

  try {
    const collectorDeps: RecapCollectorDeps = {
      database,
      ...deps.collectorDeps,
    };
    const preview = await collectRecapWindow(
      userId,
      periodKey,
      settings.scope,
      settings.timeZone,
      settings.cutoverHour,
      collectorDeps,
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
    const hasCoverageGap =
      preview.hostCoverage.some((h) => h.status === "offline" || h.status === "error") ||
      preview.warnings.length > 0;
    const existing = getRecapDocument(userId, periodKind, periodKey, database);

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
      docStatus = "empty";
      generatedBody = [
        `## ${periodKey}`,
        "",
        "No matching sessions or meetings were found in this time window.",
      ].join("\n");
      usedExecutor = settings.executorKind === "direct-model"
        ? {
            kind: "direct-model",
            hostId: null,
            provider: "direct-model",
            endpointId: settings.directModel?.synthesisEndpointId ?? settings.directModel?.endpointId ?? null,
            model: settings.directModel?.synthesisModel ?? null,
            microModel: settings.directModel?.microModel ?? null,
            synthesisModel: settings.directModel?.synthesisModel ?? null,
            effort: null,
            readOnly: true,
            sessionId: null,
          }
        : {
            kind: settings.executorKind,
            hostId: settings.cliHostId,
            provider: settings.cliProvider,
            model: settings.cliModel,
            effort: settings.cliEffort,
            readOnly: true,
            sessionId: null,
          };
    } else {
      const synthesis = await executor.synthesizeRecap({
        userId,
        periodKind,
        periodKey,
        window: preview.window,
        scope: settings.scope,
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
        const partialUsage = runUsageEntries.length > 0
          ? aggregateExecutorUsage(runUsageEntries, {
              endpointId: usedExecutor.endpointId ?? null,
              model: usedExecutor.model,
              microModel: usedExecutor.microModel ?? null,
              synthesisModel: usedExecutor.synthesisModel ?? null,
            })
          : null;
        const finished = finishRecapRun(
          userId,
          run.id,
          {
            status: "unknown",
            error: synthesis.error ?? "Recap synthesis outcome is unknown",
            sessionId,
            cacheHits,
            cacheMisses,
            usage: partialUsage,
            finishedAt: nowFn(),
          },
          database,
        );
        return { outcome: "unknown", run: finished, document: existing };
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

    const generatedAt = new Date(nowFn()).toISOString();
    const revision = (existing?.revision ?? 0) + 1;
    const notesMarkdown = existing?.notesMarkdown ?? "";
    const fullMarkdown = composeRecapMarkdown({
      frontmatter: {
        period: periodKey,
        periodKind,
        timeZone: settings.timeZone,
        cutoverHour: settings.cutoverHour,
        scopeMode: settings.scope.mode,
        status: docStatus,
        revision,
        executor: executorLabel(usedExecutor),
        hosts: preview.hostCoverage
          .filter((h) => h.status === "collected")
          .map((h) => h.hostName),
        generatedAt,
      },
      generatedBody,
      notesBody: notesMarkdown,
    });

    const document = saveRecapDocumentWithRevision(
      {
        userId,
        periodKind,
        periodKey,
        timeZone: settings.timeZone,
        cutoverHour: settings.cutoverHour,
        scope: settings.scope,
        coverage,
        executor: usedExecutor,
        generatedMarkdown: generatedBody,
        notesMarkdown,
        fullMarkdown,
        status: docStatus,
        reason: existing ? "regenerate" : "generate",
        now: nowFn(),
      },
      database,
    );

    const mirrorStatus = tryAutoMirrorDocument(userId, document, database);

    const runStatus = hasCoverageGap ? "partial" : "succeeded";
    const finished = finishRecapRun(
      userId,
      run.id,
      {
        status: runStatus,
        sessionId,
        cacheHits,
        cacheMisses,
        usage: aggregatedUsage,
        finishedAt: nowFn(),
      },
      database,
    );
    return { outcome: runStatus, run: finished, document, mirrorStatus };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Recap generation failed";
    finishRecapRun(
      userId,
      run.id,
      { status: "failed", error: message, cacheHits, cacheMisses, finishedAt: nowFn() },
      database,
    );
    throw error;
  }
}

export function updateRecapNotesWithMirror(
  userId: string,
  periodKindRaw: unknown,
  periodKeyRaw: unknown,
  notesMarkdownRaw: unknown,
  deps: RecapServiceDeps = {},
): UpdateRecapNotesResult {
  const database = deps.database ?? coreDb;
  const document = saveUpdatedRecapNotes(userId, periodKindRaw, periodKeyRaw, notesMarkdownRaw, deps);
  const mirrorStatus = tryAutoMirrorDocument(userId, document, database);
  return { document, mirrorStatus };
}

export function updateRecapNotes(
  userId: string,
  periodKindRaw: unknown,
  periodKeyRaw: unknown,
  notesMarkdownRaw: unknown,
  deps: RecapServiceDeps = {},
): RecapDocumentRecord {
  return updateRecapNotesWithMirror(userId, periodKindRaw, periodKeyRaw, notesMarkdownRaw, deps).document;
}

function saveUpdatedRecapNotes(
  userId: string,
  periodKindRaw: unknown,
  periodKeyRaw: unknown,
  notesMarkdownRaw: unknown,
  deps: RecapServiceDeps = {},
): RecapDocumentRecord {
  const database = deps.database ?? coreDb;
  const now = deps.now?.() ?? Date.now();
  const periodKind = validatePeriodKind(periodKindRaw);
  const periodKey = validatePeriodKey(periodKind, periodKeyRaw);
  if (typeof notesMarkdownRaw !== "string") {
    throw new RecapDomainError("validation_failed", "notesMarkdown must be a string", 400);
  }
  if (notesMarkdownRaw.length > MAX_NOTES_MARKDOWN_CHARS) {
    throw new RecapDomainError(
      "validation_failed",
      `notesMarkdown exceeds maximum length (${MAX_NOTES_MARKDOWN_CHARS})`,
      400,
    );
  }
  const existing = getRecapDocument(userId, periodKind, periodKey, database);
  if (!existing) throw new RecapDomainError("not_found", "Recap document not found", 404);

  const safeNotes = stripRecapMarkers(notesMarkdownRaw.replace(/\r\n?/g, "\n")).trim();
  const nextRevision = existing.revision + 1;
  const fullMarkdown = composeRecapMarkdown({
    frontmatter: {
      period: existing.periodKey,
      periodKind: existing.periodKind,
      timeZone: existing.timeZone,
      cutoverHour: existing.cutoverHour,
      scopeMode: existing.scope.mode,
      status: existing.status,
      revision: nextRevision,
      executor: executorLabel(existing.executor),
      hosts: existing.coverage.hostCoverage
        .filter((h) => h.status === "collected")
        .map((h) => h.hostName),
      generatedAt: new Date(now).toISOString(),
    },
    generatedBody: existing.generatedMarkdown,
    notesBody: safeNotes,
  });

  return saveRecapDocumentWithRevision(
    {
      userId,
      periodKind: existing.periodKind,
      periodKey: existing.periodKey,
      timeZone: existing.timeZone,
      cutoverHour: existing.cutoverHour,
      scope: existing.scope,
      coverage: existing.coverage,
      executor: existing.executor,
      generatedMarkdown: existing.generatedMarkdown,
      notesMarkdown: safeNotes,
      fullMarkdown,
      status: existing.status,
      reason: "notes_updated",
      now,
    },
    database,
  );
}
