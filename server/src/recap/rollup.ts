import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { redactSensitiveText } from "../sessions/redaction.js";
import { aggregateExecutorUsage } from "./directModelExecutor.js";
import type { RecapChildDigest } from "./executor.js";
import { composeRecapMarkdown, stripRecapMarkers } from "./markdown.js";
import { tryAutoMirrorDocument, type MirrorSyncResult } from "./mirror.js";
import {
  aggregateChildCoverage,
  appendGapDisclosureIfNeeded,
  buildDefaultExecutorDescriptor,
  buildEmptyRollupMarkdown,
  type RollupGapReport,
} from "./rollupCoverage.js";
import {
  computeRollupWindow,
  getRollupPeriodBounds,
  isChildPeriodFuture,
  validateRollupPeriodKey,
  type RollupChildPeriodKind,
  type RollupPeriodKind,
} from "./rollupPeriods.js";
import {
  executorLabel,
  generateDailyRecap,
  resolveRecapExecutor,
  type RecapServiceDeps,
} from "./service.js";
import {
  createRecapRun,
  ensureRecapSchema,
  finishRecapRun,
  getRecapDocument,
  getRecapSettings,
  normalizeRecapSettings,
  saveRecapDocumentWithRevision,
  type RecapCoverageSnapshot,
  type RecapDocumentRecord,
  type RecapDocumentStatus,
  type RecapExecutorDescriptor,
  type RecapExecutorUsage,
  type RecapModelCallUsage,
  type RecapRunRecord,
} from "./store.js";
import { formatLocalDateKey } from "./timeWindow.js";
import { RecapDomainError } from "./types.js";

export type { RollupChildPeriodKind, RollupGapReport, RollupPeriodKind };
export type RollupMissingStrategy = "disclose_gaps" | "backfill_first";

export interface GenerateRollupOptions {
  missingStrategy?: RollupMissingStrategy;
  overrides?: unknown;
}

export interface GenerateRollupResult {
  outcome: "succeeded" | "partial" | "unknown";
  run: RecapRunRecord;
  document: RecapDocumentRecord | null;
  mirrorStatus?: MirrorSyncResult | null;
  gaps: RollupGapReport;
  backfilledChildren: string[];
}

export function validateRollupPeriodKind(raw: unknown): RollupPeriodKind {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "weekly" || value === "monthly" || value === "yearly") return value;
  throw new RecapDomainError(
    "validation_failed",
    "Rollup periodKind must be 'weekly', 'monthly', or 'yearly'",
    400,
  );
}

export function validateMissingStrategy(raw: unknown): RollupMissingStrategy {
  if (raw === undefined || raw === null || raw === "") return "disclose_gaps";
  if (raw === "disclose_gaps" || raw === "backfill_first") return raw;
  throw new RecapDomainError(
    "validation_failed",
    "missingStrategy must be 'disclose_gaps' or 'backfill_first'",
    400,
  );
}

export function inspectMissingChildPeriods(
  userId: string,
  periodKindRaw: unknown,
  periodKeyRaw: unknown,
  deps: Pick<RecapServiceDeps, "database" | "now"> = {},
): RollupGapReport {
  const database = deps.database ?? coreDb;
  const nowMs = deps.now?.() ?? Date.now();
  ensureRecapSchema(database);

  const periodKind = validateRollupPeriodKind(periodKindRaw);
  const periodKey = validateRollupPeriodKey(periodKind, periodKeyRaw);
  const settings = getRecapSettings(userId, database);
  const bounds = getRollupPeriodBounds(periodKind, periodKey);
  const todayDateKey = formatLocalDateKey(nowMs, settings.timeZone, settings.cutoverHour);

  const presentChildren: string[] = [];
  const missingChildren: string[] = [];
  const futureChildren: string[] = [];
  const elapsedMissingChildren: string[] = [];

  for (const childKey of bounds.allChildren) {
    const existing = getRecapDocument(userId, bounds.childKind, childKey, database);
    const isFuture = isChildPeriodFuture(bounds.childKind, childKey, todayDateKey);
    if (isFuture) futureChildren.push(childKey);
    if (existing) {
      presentChildren.push(childKey);
    } else {
      missingChildren.push(childKey);
      if (!isFuture) elapsedMissingChildren.push(childKey);
    }
  }

  return {
    periodKind,
    periodKey,
    childKind: bounds.childKind,
    timeZone: settings.timeZone,
    cutoverHour: settings.cutoverHour,
    todayDateKey,
    startDateKey: bounds.startDateKey,
    endDateKey: bounds.endDateKey,
    allChildren: bounds.allChildren,
    presentChildren,
    missingChildren,
    futureChildren,
    elapsedMissingChildren,
  };
}

/**
 * Synthesize a weekly/monthly/yearly rollup strictly from saved child recaps (never re-reading
 * raw session transcripts for existing children). Optionally backfills missing elapsed children
 * bottom-up before synthesis when missingStrategy === 'backfill_first'.
 */
export async function generateRollupRecap(
  userId: string,
  periodKindRaw: unknown,
  periodKeyRaw: unknown,
  options: GenerateRollupOptions = {},
  deps: RecapServiceDeps = {},
): Promise<GenerateRollupResult> {
  const database: DatabaseSync = deps.database ?? coreDb;
  const nowFn = deps.now ?? (() => Date.now());
  ensureRecapSchema(database);

  const periodKind = validateRollupPeriodKind(periodKindRaw);
  const periodKey = validateRollupPeriodKey(periodKind, periodKeyRaw);
  const missingStrategy = validateMissingStrategy(options.missingStrategy);

  const baseSettings = getRecapSettings(userId, database);
  const settings = options.overrides
    ? normalizeRecapSettings(options.overrides, baseSettings)
    : baseSettings;
  const executor = resolveRecapExecutor(settings, deps);

  const run = createRecapRun(userId, periodKind, periodKey, database, nowFn());
  const backfilledChildren: string[] = [];
  const runUsageEntries: RecapModelCallUsage[] = [];
  const onUsage = (entry: RecapModelCallUsage): void => {
    runUsageEntries.push(entry);
  };

  try {
    const initialGaps = inspectMissingChildPeriods(userId, periodKind, periodKey, {
      database,
      now: nowFn,
    });
    const backfillWarnings: string[] = [];

    if (missingStrategy === "backfill_first" && initialGaps.elapsedMissingChildren.length > 0) {
      for (const childKey of initialGaps.elapsedMissingChildren) {
        if (initialGaps.childKind === "daily") {
          const childRes = await generateDailyRecap(
            userId,
            childKey,
            { overrides: options.overrides },
            deps,
          );
          if (childRes.outcome === "unknown") {
            backfillWarnings.push(`Backfill outcome unknown for daily ${childKey} (not replayed)`);
          } else {
            backfilledChildren.push(childKey);
          }
        } else {
          const childRes = await generateRollupRecap(
            userId,
            initialGaps.childKind,
            childKey,
            { missingStrategy: "backfill_first", overrides: options.overrides },
            deps,
          );
          if (childRes.outcome === "unknown") {
            backfillWarnings.push(`Backfill outcome unknown for ${initialGaps.childKind} ${childKey} (not replayed)`);
          } else {
            backfilledChildren.push(childKey);
          }
        }
      }
    }

    const gaps = inspectMissingChildPeriods(userId, periodKind, periodKey, {
      database,
      now: nowFn,
    });
    const presentDocs: RecapDocumentRecord[] = [];
    for (const childKey of gaps.presentChildren) {
      const doc = getRecapDocument(userId, gaps.childKind, childKey, database);
      if (doc) presentDocs.push(doc);
    }

    const aggregated = aggregateChildCoverage(presentDocs, gaps);
    const warnings = [...aggregated.warnings, ...backfillWarnings];
    const window = computeRollupWindow(periodKind, periodKey, settings.timeZone, settings.cutoverHour);
    const existing = getRecapDocument(userId, periodKind, periodKey, database);

    const hasGap =
      gaps.elapsedMissingChildren.length > 0 ||
      presentDocs.some((doc) => doc.status === "partial") ||
      aggregated.hostCoverage.some((h) => h.status === "offline" || h.status === "error") ||
      backfillWarnings.length > 0;

    const coverage: RecapCoverageSnapshot = {
      windowStartIso: window.windowStartIso,
      windowEndIso: window.windowEndIso,
      durationHours: window.durationHours,
      hostCoverage: aggregated.hostCoverage,
      breakdown: aggregated.breakdown,
      warnings,
      childPeriods: gaps.presentChildren,
      missingChildPeriods: gaps.missingChildren,
    };

    let generatedBody: string;
    let docStatus: RecapDocumentStatus;
    let usedExecutor: RecapExecutorDescriptor;
    let sessionId: string | null = null;

    if (presentDocs.length === 0) {
      docStatus = gaps.elapsedMissingChildren.length > 0 ? "partial" : "empty";
      generatedBody = buildEmptyRollupMarkdown(periodKey, gaps);
      usedExecutor = buildDefaultExecutorDescriptor(settings);
    } else {
      const childRecaps: RecapChildDigest[] = presentDocs.map((doc) => ({
        periodKind: doc.periodKind,
        periodKey: doc.periodKey,
        status: doc.status,
        revision: doc.revision,
        totalItems: doc.coverage.breakdown.totalItems,
        markdown: doc.generatedMarkdown,
      }));
      const synthesis = await executor.synthesizeRecap({
        userId,
        periodKind,
        periodKey,
        window,
        scope: settings.scope,
        hostCoverage: aggregated.hostCoverage,
        breakdown: aggregated.breakdown,
        microSummaries: [],
        meetings: [],
        childRecaps,
        missingChildPeriods: gaps.missingChildren,
        promptTemplate: settings.promptTemplate,
        settings,
        warnings,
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
            error: synthesis.error ?? "Rollup synthesis outcome is unknown",
            sessionId,
            cacheHits: presentDocs.length,
            cacheMisses: backfilledChildren.length,
            usage: partialUsage,
            finishedAt: nowFn(),
          },
          database,
        );
        return {
          outcome: "unknown",
          run: finished,
          document: existing,
          gaps,
          backfilledChildren,
        };
      }

      const rawBody = stripRecapMarkers(redactSensitiveText(synthesis.markdown.trim()));
      if (!rawBody) {
        throw new RecapDomainError("empty_recap_output", "Recap executor returned empty Markdown", 502);
      }
      generatedBody = appendGapDisclosureIfNeeded(rawBody, gaps);
      docStatus = hasGap ? "partial" : "ready";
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
        hosts: aggregated.hostCoverage
          .filter((h) => h.status === "collected")
          .map((h) => h.hostName),
        childPeriods: gaps.presentChildren,
        missingChildPeriods: gaps.missingChildren,
        generatedAt: new Date(finishedAt).toISOString(),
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
        now: finishedAt,
      },
      database,
    );

    const mirrorStatus = tryAutoMirrorDocument(userId, document, database);
    const runStatus = hasGap ? "partial" : "succeeded";
    const finished = finishRecapRun(
      userId,
      run.id,
      {
        status: runStatus,
        sessionId,
        cacheHits: presentDocs.length,
        cacheMisses: backfilledChildren.length,
        usage: aggregatedUsage,
        finishedAt,
      },
      database,
    );

    return {
      outcome: runStatus,
      run: finished,
      document,
      mirrorStatus,
      gaps,
      backfilledChildren,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Rollup recap generation failed";
    finishRecapRun(
      userId,
      run.id,
      {
        status: "failed",
        error: message,
        cacheHits: 0,
        cacheMisses: backfilledChildren.length,
        finishedAt: nowFn(),
      },
      database,
    );
    throw error;
  }
}
