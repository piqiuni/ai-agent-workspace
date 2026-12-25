import { redactSensitiveText } from "../sessions/redaction.js";
import type { RecapDocumentRecord, RecapExecutorDescriptor, RecapSettings } from "./store.js";
import type { RecapHostCoverage, RecapSourceBreakdown } from "./types.js";
import type { RollupChildPeriodKind, RollupPeriodKind } from "./rollupPeriods.js";

export interface RollupGapReport {
  periodKind: RollupPeriodKind;
  periodKey: string;
  childKind: RollupChildPeriodKind;
  timeZone: string;
  cutoverHour: number;
  todayDateKey: string;
  startDateKey: string;
  endDateKey: string;
  allChildren: string[];
  presentChildren: string[];
  missingChildren: string[];
  futureChildren: string[];
  elapsedMissingChildren: string[];
}

export function aggregateChildCoverage(
  children: readonly RecapDocumentRecord[],
  gaps: RollupGapReport,
): { hostCoverage: RecapHostCoverage[]; breakdown: RecapSourceBreakdown; warnings: string[] } {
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

  const hostMap = new Map<
    string,
    { entry: RecapHostCoverage; sawCollected: boolean; sawGap: boolean; gapReasons: Set<string> }
  >();
  const warnings: string[] = [];
  const seenWarnings = new Set<string>();
  const pushWarning = (raw: string): void => {
    const clean = redactSensitiveText(raw.trim(), 240);
    if (clean && !seenWarnings.has(clean)) {
      seenWarnings.add(clean);
      warnings.push(clean);
    }
  };

  for (const doc of children) {
    const b = doc.coverage.breakdown;
    breakdown.sovrelCli += b.sovrelCli;
    breakdown.directModels += b.directModels;
    breakdown.meetings += b.meetings;
    breakdown.externalSessions += b.externalSessions;
    breakdown.totalSessions += b.totalSessions;
    breakdown.totalItems += b.totalItems;
    breakdown.excludedRecapSelf += b.excludedRecapSelf;
    breakdown.excludedSideChats += b.excludedSideChats;
    breakdown.excludedByFilter += b.excludedByFilter;
    breakdown.approximateCount += b.approximateCount;

    for (const h of doc.coverage.hostCoverage) {
      let acc = hostMap.get(h.hostId);
      if (!acc) {
        acc = {
          entry: {
            hostId: h.hostId,
            hostName: h.hostName,
            status: h.status,
            sessionCount: 0,
            approximateCount: 0,
          },
          sawCollected: false,
          sawGap: false,
          gapReasons: new Set(),
        };
        hostMap.set(h.hostId, acc);
      }
      acc.entry.sessionCount += h.sessionCount;
      acc.entry.approximateCount += h.approximateCount;
      if (h.status === "collected") {
        acc.sawCollected = true;
      } else if (h.status === "offline" || h.status === "error") {
        acc.sawGap = true;
        acc.entry.status = h.status;
        if (h.reason) acc.gapReasons.add(h.reason);
      }
    }

    for (const warning of doc.coverage.warnings) {
      pushWarning(`[${doc.periodKey}] ${warning}`);
    }
  }

  const hostCoverage: RecapHostCoverage[] = [];
  for (const acc of hostMap.values()) {
    if (acc.sawCollected) {
      acc.entry.status = "collected";
      if (acc.sawGap) {
        acc.entry.reason = "partial_across_children";
        pushWarning(`${acc.entry.hostName}: missing in one or more child periods`);
      }
    } else if (acc.gapReasons.size > 0) {
      acc.entry.reason = [...acc.gapReasons].join(",");
    }
    hostCoverage.push(acc.entry);
  }
  hostCoverage.sort((a, b) => a.hostName.localeCompare(b.hostName));

  if (gaps.elapsedMissingChildren.length > 0) {
    pushWarning(`Missing ${gaps.childKind} recap(s): ${gaps.elapsedMissingChildren.join(", ")}`);
  }
  if (gaps.futureChildren.length > 0) {
    pushWarning(`Future ${gaps.childKind} period(s) not yet elapsed: ${gaps.futureChildren.join(", ")}`);
  }
  return { hostCoverage, breakdown, warnings };
}

export function buildDefaultExecutorDescriptor(settings: RecapSettings): RecapExecutorDescriptor {
  if (settings.executorKind === "direct-model") {
    return {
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
    };
  }
  return {
    kind: settings.executorKind,
    hostId: settings.cliHostId,
    provider: settings.cliProvider,
    model: settings.cliModel,
    effort: settings.cliEffort,
    readOnly: true,
    sessionId: null,
  };
}

export function appendGapDisclosureIfNeeded(body: string, gaps: RollupGapReport): string {
  const unmentionedMissing = gaps.missingChildren.filter((key) => !body.includes(key));
  if (gaps.missingChildren.length === 0 || unmentionedMissing.length === 0) return body;
  const lines = ["", "### Child Period Coverage & Gaps"];
  if (gaps.presentChildren.length > 0) {
    lines.push(`- Included ${gaps.childKind} recaps: ${gaps.presentChildren.join(", ")}`);
  }
  if (gaps.elapsedMissingChildren.length > 0) {
    lines.push(`- Missing elapsed ${gaps.childKind} recaps: ${gaps.elapsedMissingChildren.join(", ")}`);
  }
  if (gaps.futureChildren.length > 0) {
    lines.push(`- Future ${gaps.childKind} periods not yet elapsed: ${gaps.futureChildren.join(", ")}`);
  }
  return `${body}${lines.join("\n")}`;
}

export function buildEmptyRollupMarkdown(periodKey: string, gaps: RollupGapReport): string {
  const lines = [`## ${periodKey}`, ""];
  if (gaps.elapsedMissingChildren.length > 0) {
    lines.push(`No saved ${gaps.childKind} recaps were available for this period.`);
    lines.push("", "### Missing Child Periods");
    lines.push(`- Missing elapsed ${gaps.childKind} recaps: ${gaps.elapsedMissingChildren.join(", ")}`);
  } else {
    lines.push(`No matching ${gaps.childKind} recaps were recorded in this period.`);
  }
  if (gaps.futureChildren.length > 0) {
    lines.push(`- Future ${gaps.childKind} periods not yet elapsed: ${gaps.futureChildren.join(", ")}`);
  }
  return lines.join("\n");
}
